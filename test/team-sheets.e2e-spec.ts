import { Types } from 'mongoose';
import { LOCATION_TIER, PLAYER_POSITION } from '@app/common';
import { lagosDateKey, lagosMidnight } from '@app/common/utils/lagos-time';
import { authCookie, createE2eTestApp, E2eTestApp } from './helpers/e2e-app';
import { TournamentLineupsService } from '../src/tournaments/lineups/tournament-lineups.service';
import { TournamentAwardsService } from '../src/tournaments/awards/tournament-awards.service';

// Team sheets: before each match a captain picks exactly playersPerSide
// starters and any subs from the squad, until 30 minutes before kick-off;
// then the sheet locks (a missing one is filled from the last sheet, or squad
// order). Stats and scorers follow the locked sheet; team awards still go to
// the whole squad. Free 4-team knockout, 2 a side, squads of 3.
jest.setTimeout(300_000);

const DAY = 24 * 60 * 60 * 1000;
const MIN = 60_000;
const at = (date: string, hhmm: string) => {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  return new Date(lagosMidnight(y, m, d).getTime() + (h * 60 + mi) * 60_000).toISOString();
};

type Player = { id: string; cookie: string[] };
type Side = { captain: Player; players: Player[]; entryId: string };
type Fixture = { _id: string; label: string; teamOne: { _id: string; name: string } | null; teamTwo: { _id: string; name: string } | null; slotStart: string; lineupDueAt: string; lineupStatus: { teamOne: string; teamTwo: string } };

describe('team sheets (e2e)', () => {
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
      email: `${name.toLowerCase()}_${suffix}@example.com`, password: 'Password123!',
      phoneNumber: `080${String(10_000_000 + phoneSeq++)}`, address: '1 Test Street', position: PLAYER_POSITION.MIDFIELDER,
      location: { type: 'Point', coordinates: [3.3792, 6.5244] }, height: 180, dateOfBirth: '1995-01-01T00:00:00.000Z', isOwner,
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

  // SCHEDULED: 4 teams (captain + 2 players each, all in the squad), fixtures
  // published, one pitch with an own-account referee.
  const scheduled = async () => {
    const owner = await register('Owner', true);
    const organiser = await register('Emeka');
    const loc = await ctx.agent.post('/i-one/location/register').set('Cookie', owner.cookie).send({
      openingHour: '06:00', closingHour: '23:00', name: `Turf ${phoneSeq}`, address: 'Turf Road', tier: LOCATION_TIER.FREE,
      pitchPhoto: 'https://example.test/p.jpg', location: { type: 'Point', coordinates: [3.6 + Math.random() / 10, 6.45] },
    }).expect(201);
    await ctx.connection.collection('locations').updateOne({ _id: new Types.ObjectId(loc.body._id) }, { $set: { status: 'active', city: 'Lagos' } });
    const date = lagosDateKey(new Date(Date.now() + (10 + Math.floor(Math.random() * 60)) * DAY));
    const created = (await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie).send({
      name: 'Island Christmas Cup', city: 'Lagos', format: 'KNOCKOUT', teamCount: 4, playersPerSide: 2, matchLengthMin: 20, changeoverMin: 5,
      days: [{ date, startTime: '09:00', mustFinishBy: '21:00' }], pitchIds: [loc.body._id],
      entry: { mode: 'FREE', amount: 0, closesAt: at(date, '06:00') }, prize: { type: 'OTHER', description: 'Trophy' },
    }).expect(201)).body;
    const t = created._id as string;
    const submitted = (await ctx.agent.post(`/i-one/tournaments/${t}/submit`).set('Cookie', organiser.cookie).expect(201)).body;
    const bookingId = submitted.pitches[0].bookingId as string;
    await ctx.agent.post(`/i-one/pitch-owner/tournament-bookings/${bookingId}/approve`).set('Cookie', owner.cookie).expect(201);

    const teams = new Map<string, Side>();
    for (const name of ['Lekki Lions', 'Ajah Juniors', 'Yaba Stars', 'Ikeja United']) {
      const [captain, p1, p2] = await Promise.all([`${name.split(' ')[0]}Cap`, `${name.split(' ')[0]}One`, `${name.split(' ')[0]}Two`].map((n) => register(n)));
      const club = (await ctx.agent.post('/i-one/teams').set('Cookie', captain.cookie).send({ name, city: 'Lagos' }).expect(201)).body;
      for (const p of [p1, p2]) await ctx.agent.post('/i-one/teams/join').set('Cookie', p.cookie).send({ code: club.inviteCode }).expect(201);
      const entry = (await ctx.agent.post(`/i-one/tournaments/${t}/entries`).set('Cookie', captain.cookie).send({ teamId: club._id, playerIds: [captain.id, p1.id, p2.id] }).expect(201)).body;
      teams.set(name, { captain, players: [captain, p1, p2], entryId: entry._id });
    }
    await ctx.agent.post(`/i-one/tournaments/${t}/close-entries`).set('Cookie', organiser.cookie).expect(201);
    await ctx.agent.post(`/i-one/tournaments/${t}/teams/confirm`).set('Cookie', organiser.cookie).expect(201);
    await ctx.agent.post(`/i-one/tournaments/${t}/fixtures/generate`).set('Cookie', organiser.cookie).expect(201);
    const referee = await register('Ref');
    const inv = (await ctx.agent.post(`/i-one/tournaments/${t}/referees/invite`).set('Cookie', organiser.cookie).send({ bookingId, userId: referee.id }).expect(201)).body;
    await ctx.agent.post(`/i-one/tournament-referees/${inv._id}/accept`).set('Cookie', referee.cookie).expect(201);
    await ctx.agent.post(`/i-one/tournaments/${t}/schedule/publish`).set('Cookie', organiser.cookie).expect(201);
    return { id: t, organiser, referee, teams };
  };

  const fixtures = async (id: string): Promise<Fixture[]> => (await ctx.agent.get(`/i-one/tournaments/${id}/fixtures`).expect(200)).body.fixtures;
  const byLabel = async (id: string, prefix: string) => (await fixtures(id)).find((f) => f.label.startsWith(prefix))!;
  const lineups = () => ctx.app.get(TournamentLineupsService);
  const put = (t: string, m: string, p: Player, starters: Player[], subs: Player[] = []) =>
    ctx.agent.put(`/i-one/tournaments/${t}/matches/${m}/lineup`).set('Cookie', p.cookie).send({ starters: starters.map((x) => x.id), subs: subs.map((x) => x.id) });
  const outbox = (type: string, to: Player) => ctx.connection.collection('notificationoutbox').find({ type, targetUserId: new Types.ObjectId(to.id) }).toArray();
  const matchDoc = (m: string) => ctx.connection.collection('tournamentmatches').findOne({ _id: new Types.ObjectId(m) });
  const setTimes = (m: string, start: number, lengthMin = 20) =>
    ctx.connection.collection('tournamentmatches').updateOne({ _id: new Types.ObjectId(m) }, { $set: { slotStart: new Date(start), slotEnd: new Date(start + lengthMin * MIN) } });
  const ids = (list: unknown[]) => list.map(String);

  it('captains pick, everyone sees, sheets lock and fill in, stats and scorers follow the sheet, awards stay with the squad', async () => {
    const t = await scheduled();
    const sf1 = await byLabel(t.id, 'Semi-final 1');
    const sf2 = await byLabel(t.id, 'Semi-final 2');
    const one = t.teams.get(sf1.teamOne!.name)!;
    const two = t.teams.get(sf1.teamTwo!.name)!;
    const [capA, a1, a2] = one.players;
    const [capB, b1, b2] = two.players;

    // Schedule out: each captain is reminded once (deduped).
    const now = new Date();
    await lineups().remind(now);
    await lineups().remind(now);
    const reminded = await outbox('TOURNAMENT_LINEUP_REMINDER', capA);
    expect(reminded).toHaveLength(1);
    expect(reminded[0]).toMatchObject({ dedupeKey: `lineup-reminder:${sf1._id}:teamOne:published` });
    expect(reminded[0].title).toBe(`Pick your team for ${sf1.teamOne!.name} v ${sf1.teamTwo!.name}`);
    expect(await outbox('TOURNAMENT_LINEUP_REMINDER', a1)).toHaveLength(0);

    // The captain's view: squad (captain first), nothing in yet.
    const mine = (await ctx.agent.get(`/i-one/tournaments/${t.id}/matches/${sf1._id}/lineup`).set('Cookie', capA.cookie).expect(200)).body;
    expect(mine).toMatchObject({ side: 'teamOne', status: 'MISSING', playersPerSide: 2, lineup: null, dueAt: new Date(Date.parse(sf1.slotStart) - 30 * MIN).toISOString() });
    expect(mine.squad.map((p: { _id: string }) => p._id)).toEqual([capA.id, a1.id, a2.id]);

    // Only the side's captain; the sheet must be valid.
    expect((await put(t.id, sf1._id, a1, [a1, a2]).expect(403)).body.details.code).toBe('CAPTAIN_ONLY');
    expect((await put(t.id, sf1._id, t.teams.get(sf2.teamOne!.name)!.captain, [a1, a2]).expect(403)).body.details.code).toBe('CAPTAIN_ONLY');
    expect((await put(t.id, sf1._id, capA, [capA]).expect(400)).body.details.code).toBe('WRONG_STARTER_COUNT');
    expect((await put(t.id, sf1._id, capA, [capA, b1]).expect(400)).body.details.code).toBe('NOT_IN_SQUAD');
    expect((await put(t.id, sf1._id, capA, [capA, a1], [a1]).expect(400)).body.details.code).toBe('DUPLICATE_PLAYER');

    // In, then changed: both squads hear once (10-minute throttle), not the captain.
    const sent = (await put(t.id, sf1._id, capA, [capA, a1], [a2]).expect(200)).body;
    expect(sent).toMatchObject({ status: 'IN', lineup: { source: 'CAPTAIN', locked: false } });
    expect(sent.lineup.subs.map((p: { _id: string }) => p._id)).toEqual([a2.id]);
    const changed = (await put(t.id, sf1._id, capA, [capA, a1]).expect(200)).body;
    expect(changed.lineup.subs).toEqual([]);
    for (const p of [a1, a2, capB, b1, b2]) {
      const heard = await outbox('TOURNAMENT_LINEUP', p);
      expect(heard).toHaveLength(1);
      expect(heard[0].title).toBe(`${sf1.teamOne!.name}'s team sheet is in`);
    }
    expect(await outbox('TOURNAMENT_LINEUP', capA)).toHaveLength(0);

    // Everyone signed in sees both; fixtures carry the status; the organiser sees who's missing.
    const both = (await ctx.agent.get(`/i-one/tournaments/${t.id}/matches/${sf1._id}/lineups`).set('Cookie', b2.cookie).expect(200)).body;
    expect(both.teamOne).toMatchObject({ name: sf1.teamOne!.name, status: 'IN', source: 'CAPTAIN' });
    expect(both.teamOne.starters.map((p: { _id: string }) => p._id)).toEqual([capA.id, a1.id]);
    expect(both.teamTwo).toEqual({ entryId: two.entryId, name: sf1.teamTwo!.name, status: 'MISSING' });
    await ctx.agent.get(`/i-one/tournaments/${t.id}/matches/${sf1._id}/lineups`).expect(401);
    expect((await byLabel(t.id, 'Semi-final 1')).lineupStatus).toEqual({ teamOne: 'IN', teamTwo: 'MISSING' });
    const pending = (await ctx.agent.get(`/i-one/tournaments/${t.id}/lineups/pending`).set('Cookie', t.organiser.cookie).expect(200)).body;
    expect(pending.find((m: { matchId: string }) => m.matchId === sf1._id).missing).toEqual([{ entryId: two.entryId, name: sf1.teamTwo!.name }]);
    expect(pending.find((m: { matchId: string }) => m.matchId === sf2._id).missing).toHaveLength(2);
    await ctx.agent.get(`/i-one/tournaments/${t.id}/lineups/pending`).set('Cookie', capA.cookie).expect(403);

    // Bring the day to now: SF1 in 20 minutes (past its deadline), SF2 in 2 hours, the final in 3.
    const t0 = Date.now();
    await ctx.connection.collection('tournaments').updateOne({ _id: new Types.ObjectId(t.id) }, {
      $set: { 'days.0.startsAt': new Date(t0 - 60 * MIN), 'days.0.endsAt': new Date(t0 + 6 * 60 * MIN), 'pitches.0.days.0.startsAt': new Date(t0 - 60 * MIN), 'pitches.0.days.0.endsAt': new Date(t0 + 6 * 60 * MIN) },
    });
    await setTimes(sf1._id, t0 + 20 * MIN);
    await setTimes(sf2._id, t0 + 120 * MIN);
    const finalMatch = await byLabel(t.id, 'Final');
    await setTimes(finalMatch._id, t0 + 180 * MIN);
    expect((await put(t.id, sf1._id, capA, [capA, a2]).expect(409)).body.details.code).toBe('LINEUP_LOCKED');

    // The lock job: Team A's sheet as picked, Team B's filled in from squad order.
    expect(await lineups().lockDue(new Date(t0))).toBe(2);
    expect(await lineups().lockDue(new Date(t0))).toBe(0);
    const locked = (await matchDoc(sf1._id))!;
    expect(locked.lineups.teamOne).toMatchObject({ source: 'CAPTAIN', lockedAt: expect.any(Date) });
    expect(locked.lineups.teamTwo).toMatchObject({ source: 'AUTO_SQUAD', lockedAt: expect.any(Date) });
    expect(ids(locked.lineups.teamTwo.starters)).toEqual([capB.id, b1.id]);
    expect(ids(locked.lineups.teamTwo.subs)).toEqual([b2.id]);
    expect((await byLabel(t.id, 'Semi-final 1')).lineupStatus).toEqual({ teamOne: 'FINAL', teamTwo: 'FINAL' });
    expect((await outbox('TOURNAMENT_LINEUP', a1)).map((n) => n.title)).toContain(`You're starting vs ${sf1.teamTwo!.name}`);
    expect((await outbox('TOURNAMENT_LINEUP', b2)).map((n) => n.title)).toContain(`You're on the bench vs ${sf1.teamOne!.name}`);
    expect((await outbox('TOURNAMENT_LINEUP', a2)).map((n) => n.title)).not.toContain(expect.stringMatching(/^You're (starting|on the bench)/));
    for (const p of [capB, t.organiser]) {
      expect((await outbox('TOURNAMENT_LINEUP', p)).map((n) => n.title)).toContain(`${sf1.teamTwo!.name}'s team sheet was filled in`);
    }
    expect((await outbox('TOURNAMENT_LINEUP', capA)).map((n) => n.title)).not.toContain(`${sf1.teamOne!.name}'s team sheet was filled in`);

    // On a locked sheet of an unfinished match: stays in the squad. Off it: can go.
    expect((await ctx.agent.delete(`/i-one/tournaments/${t.id}/entries/${two.entryId}/players/${b2.id}`).set('Cookie', b2.cookie).expect(409)).body.details.code).toBe('ON_A_TEAM_SHEET');
    expect((await ctx.agent.patch(`/i-one/tournaments/${t.id}/entries/${one.entryId}/squad`).set('Cookie', capA.cookie).send({ remove: [a1.id] }).expect(409)).body.details.code)
      .toBe('ON_A_TEAM_SHEET');

    // Only sheet players can score: a2 isn't on it.
    await ctx.agent.post(`/i-one/tournament-matches/start/${sf1._id}`).set('Cookie', t.referee.cookie).expect(201);
    await ctx.agent.post(`/i-one/tournament-matches/goal-scorer/${sf1._id}`).set('Cookie', t.referee.cookie)
      .send({ eventId: eventId(), expectedScoreVersion: 0, playerId: a2.id, team: 'teamOne' }).expect(400);
    await ctx.agent.post(`/i-one/tournament-matches/goal-scorer/${sf1._id}`).set('Cookie', t.referee.cookie)
      .send({ eventId: eventId(), expectedScoreVersion: 0, playerId: a1.id, team: 'teamOne', assistedBy: capA.id }).expect(201);
    await ctx.agent.post(`/i-one/tournament-matches/end/${sf1._id}`).set('Cookie', t.referee.cookie).send({ expectedScoreVersion: 1 }).expect(201);

    // Stats rows only for players who appeared: the starters (b2 sat on the bench, a2 wasn't on the sheet).
    const rows = await ctx.connection.collection('tournamentplayerstats').find({ match: new Types.ObjectId(sf1._id) }).toArray();
    expect(rows.map((r) => r.user.toString()).sort()).toEqual([capA.id, a1.id, capB.id, b1.id].sort());
    // SF1 is over: a2 (never on a sheet) can leave and come back; b2 is free too.
    await ctx.agent.patch(`/i-one/tournaments/${t.id}/entries/${one.entryId}/squad`).set('Cookie', capA.cookie).send({ remove: [a2.id] }).expect(200);
    await ctx.agent.patch(`/i-one/tournaments/${t.id}/entries/${one.entryId}/squad`).set('Cookie', capA.cookie).send({ add: [a2.id] }).expect(200);

    // Kicking off early locks the sheets (SF2 is 2 hours away; nothing in → squad order).
    await ctx.agent.post(`/i-one/tournament-matches/start/${sf2._id}`).set('Cookie', t.referee.cookie).expect(201);
    const sf2Doc = (await matchDoc(sf2._id))!;
    expect(sf2Doc.lineups.teamOne).toMatchObject({ source: 'AUTO_SQUAD', lockedAt: expect.any(Date) });
    expect(sf2Doc.lineups.teamTwo).toMatchObject({ source: 'AUTO_SQUAD', lockedAt: expect.any(Date) });
    await ctx.agent.put(`/i-one/tournament-matches/increment-score/${sf2._id}?team=teamOne`).set('Cookie', t.referee.cookie).send({ eventId: eventId(), expectedScoreVersion: 0 }).expect(200);
    await ctx.agent.post(`/i-one/tournament-matches/end/${sf2._id}`).set('Cookie', t.referee.cookie).send({ expectedScoreVersion: 1 }).expect(201);

    // The final: Team A missed the deadline → its last sheet (capA, a1; no subs).
    expect(await lineups().lockDue(new Date(t0 + 151 * MIN))).toBe(2);
    let fin = (await matchDoc(finalMatch._id))!;
    expect(fin.teamOne.toString()).toBe(one.entryId);
    expect(fin.lineups.teamOne).toMatchObject({ source: 'AUTO_LAST', subs: [] });
    expect(ids(fin.lineups.teamOne.starters)).toEqual([capA.id, a1.id]);

    // Moved back an hour: the new deadline is ahead, so the sheets open again.
    await ctx.agent.post(`/i-one/tournaments/${t.id}/reschedule-from/${finalMatch._id}`).set('Cookie', t.organiser.cookie).send({ delayMin: 60 }).expect(201);
    fin = (await matchDoc(finalMatch._id))!;
    expect(fin.lineups.teamOne.lockedAt).toBeUndefined();
    expect(fin.lineups.teamTwo.lockedAt).toBeUndefined();
    expect((await byLabel(t.id, 'Final')).lineupStatus).toEqual({ teamOne: 'IN', teamTwo: 'IN' });
    await put(t.id, finalMatch._id, capA, [capA, a2], [a1]).expect(200);

    // Played: team awards go to the whole squad, a2's bench time included.
    await ctx.agent.post(`/i-one/tournament-matches/start/${finalMatch._id}`).set('Cookie', t.referee.cookie).expect(201);
    await ctx.agent.put(`/i-one/tournament-matches/increment-score/${finalMatch._id}?team=teamOne`).set('Cookie', t.referee.cookie).send({ eventId: eventId(), expectedScoreVersion: 0 }).expect(200);
    await ctx.agent.post(`/i-one/tournament-matches/end/${finalMatch._id}`).set('Cookie', t.referee.cookie).send({ expectedScoreVersion: 1 }).expect(201);
    expect((await ctx.connection.collection('tournaments').findOne({ _id: new Types.ObjectId(t.id) }))?.status).toBe('COMPLETED');
    await ctx.connection.collection('tournamentmatches').updateMany({ tournament: new Types.ObjectId(t.id) }, { $set: { reviewUntil: new Date(Date.now() - 1000) } });
    await ctx.app.get(TournamentAwardsService).runMaintenance(new Date());
    for (const p of [capA, a1, a2]) {
      const stats = (await ctx.agent.get(`/i-one/stats/${p.id}`).set('Cookie', p.cookie).expect(200)).body;
      expect(stats.tournamentAccolades).toMatchObject({ TOURNAMENT_WINNER: 1 });
    }
  });
});
