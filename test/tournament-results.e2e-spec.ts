import { Types } from 'mongoose';
import { LOCATION_TIER, PLAYER_POSITION } from '@app/common';
import { lagosDateKey, lagosMidnight } from '@app/common/utils/lagos-time';
import { authCookie, createE2eTestApp, E2eTestApp } from './helpers/e2e-app';

// Live results over real HTTP on the test Mongo (replica set): the same
// recording requests as session matches, advancing, standings, review and
// disputes, walkovers, reschedule, completion. Free tournaments (1-a-side
// squads, so a captain makes a team ready).
jest.setTimeout(300_000);

const DAY = 24 * 60 * 60 * 1000;
const at = (date: string, hhmm: string) => {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  return new Date(lagosMidnight(y, m, d).getTime() + (h * 60 + mi) * 60_000).toISOString();
};

type Player = { id: string; cookie: string[] };
type Fixture = { _id: string; stage: string; label: string; groupKey: string | null; teamOne: { _id: string; name: string } | null; teamTwo: { _id: string; name: string } | null; slotStart: string; status: string; score: { teamOne: number; teamTwo: number } };

describe('tournament results (e2e)', () => {
  let ctx: E2eTestApp;
  let phoneSeq = Math.floor(Math.random() * 80_000_000);
  let eventSeq = 0;
  const eventId = () => `evt-${Date.now()}-${eventSeq++}`;

  beforeAll(async () => {
    ctx = await createE2eTestApp();
  });
  afterAll(async () => {
    await ctx?.close();
  });

  const register = async (name: string, isOwner = false): Promise<Player> => {
    const suffix = new Types.ObjectId().toString();
    const body = {
      firstName: name, lastName: 'Test', nickname: `${name.toLowerCase()}_${suffix.slice(-6)}`,
      email: `${name.toLowerCase()}_${suffix}@example.com`, password: 'Password123!', phoneNumber: `080${String(10_000_000 + phoneSeq++)}`,
      address: '1 Test Street', position: PLAYER_POSITION.MIDFIELDER, location: { type: 'Point', coordinates: [3.3792, 6.5244] },
      height: 180, dateOfBirth: '1995-01-01T00:00:00.000Z', isOwner,
    };
    const reg = await ctx.agent.post('/i-one/user/register').send(body);
    if (reg.status !== 201) throw new Error(`register ${name}: ${reg.status} ${JSON.stringify(reg.body)}`);
    await ctx.connection.collection('users').updateOne({ _id: new Types.ObjectId(reg.body._id) }, { $set: { emailVerified: true, isOwner, ...(isOwner && { ownerOnboardingStatus: 'APPROVED' }) } });
    if (isOwner) {
      await ctx.connection.collection('verifications').insertOne({
        userId: new Types.ObjectId(reg.body._id), status: 'APPROVED', idType: 'NIN', idNumber: '1', address: 'x', frontUrl: 'x', backUrl: 'x', locationPictures: [], createdAt: new Date(), updatedAt: new Date(),
      });
    }
    const login = await ctx.agent.post('/i-one/auth/user/login').send({ email: body.email, password: body.password }).expect(201);
    return { id: reg.body._id as string, cookie: authCookie(login) };
  };

  // A SCHEDULED free tournament: teams ready, fixtures published, one pitch,
  // `referee` refereeing it on their own phone (or the organiser's phone guest).
  const scheduled = async (opts: { format: string; teamCount: number; groups?: object; thirdPlaceMatch?: boolean; teammateFor?: number; captainDeviceRef?: boolean }) => {
    const owner = await register('Owner', true);
    const organiser = await register('Emeka');
    const loc = await ctx.agent.post('/i-one/location/register').set('Cookie', owner.cookie).send({
      openingHour: '06:00', closingHour: '23:00', name: `Turf ${phoneSeq}`, address: 'Turf Road', tier: LOCATION_TIER.FREE,
      pitchPhoto: 'https://example.test/p.jpg', location: { type: 'Point', coordinates: [3.6 + Math.random() / 10, 6.45] },
    }).expect(201);
    await ctx.connection.collection('locations').updateOne({ _id: new Types.ObjectId(loc.body._id) }, { $set: { status: 'active', city: 'Lagos' } });
    const date = lagosDateKey(new Date(Date.now() + (10 + Math.floor(Math.random() * 60)) * DAY));
    const created = (await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie).send({
      name: 'Lekki Cup', city: 'Lagos', format: opts.format, teamCount: opts.teamCount, squadSize: 2, playersPerSide: 1,
      matchLengthMin: 20, changeoverMin: 5, thirdPlaceMatch: opts.thirdPlaceMatch === true, ...(opts.groups && { groups: opts.groups }),
      days: [{ date, startTime: '09:00', mustFinishBy: '21:00' }], pitchIds: [loc.body._id],
      entry: { mode: 'FREE', amount: 0, closesAt: at(date, '06:00') }, prize: { type: 'OTHER', description: 'Trophy' },
    }).expect(201)).body;
    const submitted = (await ctx.agent.post(`/i-one/tournaments/${created._id}/submit`).set('Cookie', organiser.cookie).expect(201)).body;
    const bookingId = submitted.pitches[0].bookingId as string;
    await ctx.agent.post(`/i-one/pitch-owner/tournament-bookings/${bookingId}/approve`).set('Cookie', owner.cookie).expect(201);
    const captains: Player[] = [];
    let teammate: Player | null = null;
    for (let i = 0; i < opts.teamCount; i++) {
      const c = await register(`Cap${i}`);
      const team = (await ctx.agent.post(`/i-one/tournaments/${created._id}/teams`).set('Cookie', c.cookie).send({ name: `Team ${i + 1}` }).expect(201)).body;
      if (opts.teammateFor === i) {
        teammate = await register('Mate');
        await ctx.agent.post(`/i-one/tournaments/${created._id}/teams/join`).set('Cookie', teammate.cookie).send({ code: team.code }).expect(201);
      }
      captains.push(c);
    }
    await ctx.agent.post(`/i-one/tournaments/${created._id}/close-entries`).set('Cookie', organiser.cookie).expect(201);
    await ctx.agent.post(`/i-one/tournaments/${created._id}/teams/confirm`).set('Cookie', organiser.cookie).expect(201);
    await ctx.agent.post(`/i-one/tournaments/${created._id}/fixtures/generate`).set('Cookie', organiser.cookie).expect(201);
    const referee = await register('Ref');
    if (opts.captainDeviceRef) {
      await ctx.agent.post(`/i-one/tournaments/${created._id}/referees/device`).set('Cookie', captains[0].cookie)
        .send({ bookingId, guestName: 'Musa', guestPhone: '08035551111' }).expect(201);
    } else {
      const inv = (await ctx.agent.post(`/i-one/tournaments/${created._id}/referees/invite`).set('Cookie', organiser.cookie).send({ bookingId, userId: referee.id }).expect(201)).body;
      await ctx.agent.post(`/i-one/tournament-referees/${inv._id}/accept`).set('Cookie', referee.cookie).expect(201);
    }
    await ctx.agent.post(`/i-one/tournaments/${created._id}/schedule/publish`).set('Cookie', organiser.cookie).expect(201);
    return { id: created._id as string, organiser, captains, referee, teammate };
  };

  const fixtures = async (id: string): Promise<Fixture[]> => (await ctx.agent.get(`/i-one/tournaments/${id}/fixtures`).expect(200)).body.fixtures;
  const byLabel = async (id: string, prefix: string) => (await fixtures(id)).find((f) => f.label.startsWith(prefix))!;
  const tournament = (id: string) => ctx.connection.collection('tournaments').findOne({ _id: new Types.ObjectId(id) });
  const sub = (p: Player, m: string, off: Player, on: Player) =>
    ctx.agent.post(`/i-one/tournament-matches/${m}/substitutions`).set('Cookie', p.cookie).send({ eventId: `sub-${Date.now()}-${off.id.slice(-6)}`, team: 'teamOne', off: off.id, on: on.id }).expect(201);
  const start = (p: Player, m: string) => ctx.agent.post(`/i-one/tournament-matches/start/${m}`).set('Cookie', p.cookie);
  const inc = (p: Player, m: string, team: string, v: number, id = eventId()) =>
    ctx.agent.put(`/i-one/tournament-matches/increment-score/${m}?team=${team}`).set('Cookie', p.cookie).send({ eventId: id, expectedScoreVersion: v });
  const end = (p: Player, m: string, v: number, penaltyWinner?: string) =>
    ctx.agent.post(`/i-one/tournament-matches/end/${m}`).set('Cookie', p.cookie).send({ expectedScoreVersion: v, ...(penaltyWinner && { penaltyWinner }) });
  // Plays a match to `a`–`b` (and penalties if given) as `p`.
  const play = async (p: Player, m: string, a: number, b: number, penaltyWinner?: string) => {
    await start(p, m).expect(201);
    let v = 0;
    for (let i = 0; i < a; i++) await inc(p, m, 'teamOne', v++).expect(200);
    for (let i = 0; i < b; i++) await inc(p, m, 'teamTwo', v++).expect(200);
    return end(p, m, v, penaltyWinner).expect(201);
  };

  it('4-team knockout with third place: recording like sessions, penalties, advancing, dispute held then corrected, walkover, reschedule, completed', async () => {
    const t = await scheduled({ format: 'KNOCKOUT', teamCount: 4, thirdPlaceMatch: true, teammateFor: 0 });
    const sf1 = await byLabel(t.id, 'Semi-final 1');
    expect([sf1.teamOne!.name, sf1.teamTwo!.name]).toEqual(['Team 1', 'Team 4']);

    // Only the referee (or the organiser) records; a captain can't.
    await start(t.captains[0], sf1._id).expect(403);
    const started = (await start(t.referee, sf1._id).expect(201)).body;
    expect(started.status).toBe('LIVE');
    expect((await tournament(t.id))?.status).toBe('LIVE'); // first match started
    expect(started.teamOne.players.map((p: { _id: string }) => String(p._id))).toEqual(expect.arrayContaining([t.captains[0].id, t.teammate!.id]));

    // One a side: the teammate starts on the bench; the referee brings them on (and the captain back).
    await sub(t.referee, sf1._id, t.captains[0], t.teammate!);
    await sub(t.referee, sf1._id, t.teammate!, t.captains[0]);

    // Goal with scorer + assist, as the session goal-scorer request.
    const goal = await ctx.agent.post(`/i-one/tournament-matches/goal-scorer/${sf1._id}`).set('Cookie', t.referee.cookie)
      .send({ eventId: 'goal-1-abcdef', expectedScoreVersion: 0, playerId: t.captains[0].id, team: 'teamOne', assistedBy: t.teammate!.id }).expect(201);
    expect(goal.body).toMatchObject({ teamOneScore: 1, scoreVersion: 1 });
    expect(goal.body.goalScorers[0].player).toMatchObject({ _id: t.captains[0].id });
    // Same tap retried → nothing doubled.
    await ctx.agent.post(`/i-one/tournament-matches/goal-scorer/${sf1._id}`).set('Cookie', t.referee.cookie)
      .send({ eventId: 'goal-1-abcdef', expectedScoreVersion: 0, playerId: t.captains[0].id, team: 'teamOne' }).expect(201)
      .expect((r) => expect(r.body.teamOneScore).toBe(1));
    // A phone that missed it → 409 with the current score.
    const stale = await inc(t.referee, sf1._id, 'teamTwo', 0).expect(409);
    expect(stale.body.details).toEqual({ scoreVersion: 1, teamOneScore: 1, teamTwoScore: 0 });
    // Assist from the other team / a player not in the team → refused.
    await ctx.agent.post(`/i-one/tournament-matches/goal-scorer/${sf1._id}`).set('Cookie', t.referee.cookie)
      .send({ eventId: eventId(), expectedScoreVersion: 1, playerId: t.captains[3].id, team: 'teamOne' }).expect(400);
    await inc(t.referee, sf1._id, 'teamTwo', 1).expect(200); // 1–1
    // Undo takes it back.
    const undone = await ctx.agent.put(`/i-one/tournament-matches/decrement-score/${sf1._id}?team=teamTwo`).set('Cookie', t.referee.cookie)
      .send({ eventId: eventId(), expectedScoreVersion: 2 }).expect(200);
    expect(undone.body).toMatchObject({ teamOneScore: 1, teamTwoScore: 0, scoreVersion: 3 });
    // Penalties only on a draw.
    await end(t.referee, sf1._id, 3, 'teamTwo').expect(400);
    const finished = (await end(t.referee, sf1._id, 3).expect(201)).body;
    expect(finished).toMatchObject({ status: 'FINISHED', resultStatus: 'CONFIRMED', decidedBy: 'NORMAL_TIME' });
    await end(t.referee, sf1._id, 3).expect(201); // retry → same answer

    // Winner into the final, loser into third place.
    let final = await byLabel(t.id, 'Final');
    let third = await byLabel(t.id, 'Third place');
    expect(final.teamOne!.name).toBe('Team 1');
    expect(third.teamOne!.name).toBe('Team 4');

    // SF2: the organiser takes over; a knockout draw needs the penalty winner.
    const sf2 = await byLabel(t.id, 'Semi-final 2');
    await start(t.organiser, sf2._id).expect(201);
    await end(t.organiser, sf2._id, 0).expect(400).expect((r) => expect(r.body.details.code).toBe('PENALTY_WINNER_REQUIRED'));
    const pens = (await end(t.organiser, sf2._id, 0, 'teamTwo').expect(201)).body;
    expect(pens).toMatchObject({ decidedBy: 'PENALTIES', penaltyWinner: 'teamTwo', teamOneScore: 0, teamTwoScore: 0 });
    final = await byLabel(t.id, 'Final');
    expect(final.teamTwo!.name).toBe(sf2.teamTwo!.name);

    // A captain disputes SF2 within 10 min → the final is held.
    const disputer = t.captains.find((c, i) => `Team ${i + 1}` === sf2.teamOne!.name)!;
    await ctx.agent.post(`/i-one/tournament-matches/${sf2._id}/dispute`).set('Cookie', t.referee.cookie).expect(403);
    await ctx.agent.post(`/i-one/tournament-matches/${sf2._id}/dispute`).set('Cookie', disputer.cookie).expect(201);
    const held = await start(t.referee, final._id).expect(409);
    expect(held.body.details.code).toBe('FEEDER_DISPUTED');
    // The organiser corrects it to 2–1 for teamOne → the final's team changes.
    await ctx.agent.post(`/i-one/tournaments/${t.id}/matches/${sf2._id}/resolve`).set('Cookie', disputer.cookie).send({ confirm: true }).expect(403);
    await ctx.agent.post(`/i-one/tournaments/${t.id}/matches/${sf2._id}/resolve`).set('Cookie', t.organiser.cookie)
      .send({ teamOneScore: 2, teamTwoScore: 1 }).expect(201);
    final = await byLabel(t.id, 'Final');
    third = await byLabel(t.id, 'Third place');
    expect(final.teamTwo!.name).toBe(sf2.teamOne!.name);
    expect(third.teamTwo!.name).toBe(sf2.teamTwo!.name);

    // Overrun: push the rest of the pitch back; too far → refused.
    // The day's finish time is soon after third place: 4 hours later is more than an hour past it.
    await ctx.connection.collection('tournaments').updateOne(
      { _id: new Types.ObjectId(t.id) },
      // The pitch's own day is what reschedule checks against.
      { $set: { 'days.0.endsAt': new Date(Date.parse(third.slotStart) + 3 * 60 * 60_000), 'pitches.0.days.0.endsAt': new Date(Date.parse(third.slotStart) + 3 * 60 * 60_000) } },
    );
    await ctx.agent.post(`/i-one/tournaments/${t.id}/reschedule-from/${third._id}`).set('Cookie', t.organiser.cookie).send({ delayMin: 240 }).expect(409)
      .expect((r) => expect(r.body.details.code).toBe('RESCHEDULE_TOO_LATE'));
    const shifted = (await ctx.agent.post(`/i-one/tournaments/${t.id}/reschedule-from/${third._id}`).set('Cookie', t.organiser.cookie).send({ delayMin: 15 }).expect(201)).body;
    expect(shifted.moved.map((m: { label: string }) => m.label)).toEqual(expect.arrayContaining(['Third place']));
    expect(Date.parse((await byLabel(t.id, 'Third place')).slotStart) - Date.parse(third.slotStart)).toBe(15 * 60_000);

    // Walkover: not before 10 min after kick-off; then 3–0.
    await ctx.agent.post(`/i-one/tournaments/${t.id}/matches/${third._id}/walkover`).set('Cookie', t.organiser.cookie).send({ winner: 'teamOne' }).expect(400);
    await ctx.connection.collection('tournamentmatches').updateOne({ _id: new Types.ObjectId(third._id) }, { $set: { slotStart: new Date(Date.now() - 11 * 60_000) } });
    await ctx.agent.post(`/i-one/tournaments/${t.id}/matches/${third._id}/walkover`).set('Cookie', t.organiser.cookie).send({ winner: 'teamOne' }).expect(201);
    expect((await byLabel(t.id, 'Third place')).score).toEqual({ teamOne: 3, teamTwo: 0 });

    // The final → the tournament is COMPLETED.
    await play(t.referee, final._id, 2, 0);
    expect((await tournament(t.id))?.status).toBe('COMPLETED');
    const detail = (await ctx.agent.get(`/i-one/tournaments/${t.id}`).expect(200)).body;
    expect(detail.status).toBe('COMPLETED');
    expect(detail.fixtures.every((f: Fixture) => f.status === 'FINISHED')).toBe(true);
  });

  it('groups → knockout: standings decide who goes through; the final is filled when both groups finish', async () => {
    const t = await scheduled({ format: 'GROUPS_KNOCKOUT', teamCount: 6, groups: { count: 2, advancePerGroup: 1 } });
    const all = await fixtures(t.id);
    const group = (key: string) => all.filter((f) => f.groupKey === key);
    expect(group('A')).toHaveLength(3);
    // Group A: the first-named team in each match wins 1–0 except the last, a draw.
    const [a1, a2, a3] = group('A');
    await play(t.referee, a1._id, 2, 0);
    await play(t.referee, a2._id, 1, 0);
    let finalMatch = (await fixtures(t.id)).find((f) => f.stage === 'FINAL')!;
    expect(finalMatch.teamOne).toBeNull(); // group not finished yet
    await play(t.referee, a3._id, 1, 1);

    const table = (await ctx.agent.get(`/i-one/tournaments/${t.id}/standings`).expect(200)).body.tables.find((x: { groupKey: string }) => x.groupKey === 'A');
    expect(table.rows.map((r: { played: number }) => r.played)).toEqual([2, 2, 2]);
    expect(table.rows[0].points).toBeGreaterThanOrEqual(table.rows[1].points);
    finalMatch = (await fixtures(t.id)).find((f) => f.stage === 'FINAL')!;
    expect(finalMatch.teamOne!._id).toBe(table.rows[0].teamId); // group A winner

    for (const m of group('B')) await play(t.referee, m._id, 0, 1);
    finalMatch = (await fixtures(t.id)).find((f) => f.stage === 'FINAL')!;
    expect(finalMatch.teamTwo).not.toBeNull();
    const detail = (await ctx.agent.get(`/i-one/tournaments/${t.id}`).expect(200)).body;
    expect(detail.standings.map((s: { groupKey: string }) => s.groupKey)).toEqual(['A', 'B']);
  });

  it("a result recorded on a captain's phone waits for the other captain to confirm", async () => {
    const t = await scheduled({ format: 'KNOCKOUT', teamCount: 2, captainDeviceRef: true });
    const finalMatch = (await fixtures(t.id))[0];
    // Recorded with the phone owner's (captain 1's) login.
    const done = (await play(t.captains[0], finalMatch._id, 1, 0)).body;
    expect(done.resultStatus).toBe('PENDING_CONFIRMATION');
    await ctx.agent.post(`/i-one/tournament-matches/${finalMatch._id}/confirm`).set('Cookie', t.captains[0].cookie).expect(403);
    await ctx.agent.post(`/i-one/tournament-matches/${finalMatch._id}/confirm`).set('Cookie', t.captains[1].cookie).expect(201);
    const stored = await ctx.connection.collection('tournamentmatches').findOne({ _id: new Types.ObjectId(finalMatch._id) });
    expect(stored).toMatchObject({ resultStatus: 'CONFIRMED' });
    expect((await tournament(t.id))?.status).toBe('COMPLETED');
  });
});
