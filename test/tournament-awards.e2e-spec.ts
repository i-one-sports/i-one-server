import { Types } from 'mongoose';
import { LOCATION_TIER, PLAYER_POSITION } from '@app/common';
import { lagosDateKey, lagosMidnight } from '@app/common/utils/lagos-time';
import { authCookie, createE2eTestApp, E2eTestApp } from './helpers/e2e-app';
import { TournamentAwardsService } from '../src/tournaments/awards/tournament-awards.service';

// Tournament awards over real HTTP on the test Mongo (replica set): opening
// once no result can be disputed, accolades on profiles, voting by players
// and referees, closing (votes, the 40% rule), the rating's votes part.
jest.setTimeout(300_000);

const DAY = 24 * 60 * 60 * 1000;
const at = (date: string, hhmm: string) => {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  return new Date(lagosMidnight(y, m, d).getTime() + (h * 60 + mi) * 60_000).toISOString();
};

type Player = { id: string; cookie: string[] };
type Fixture = { _id: string; stage: string; label: string; groupKey: string | null; teamOne: { _id: string; name: string } | null; teamTwo: { _id: string; name: string } | null; slotStart: string; status: string; score: { teamOne: number; teamTwo: number } };

describe('tournament awards (e2e)', () => {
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
    ctx.agent.post(`/i-one/tournament-matches/${m}/substitutions`).set('Cookie', p.cookie).send({ eventId: eventId(), team: 'teamOne', off: off.id, on: on.id }).expect(201);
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

  const awardsOf = (id: string, p: Player) => ctx.agent.get(`/i-one/tournaments/${id}/awards`).set('Cookie', p.cookie);
  const voteFor = (id: string, p: Player, award: string, nominee: Player) =>
    ctx.agent.post(`/i-one/tournaments/${id}/awards/vote`).set('Cookie', p.cookie).send({ award, nomineeId: nominee.id });
  const accolades = async (p: Player) => (await ctx.agent.get(`/i-one/stats/${p.id}`).set('Cookie', p.cookie).expect(200)).body.tournamentAccolades;
  const setPosition = (p: Player, position: string) => ctx.connection.collection('users').updateOne({ _id: new Types.ObjectId(p.id) }, { $set: { position } });
  const job = (now = new Date()) => ctx.app.get(TournamentAwardsService).runMaintenance(now);

  it('a 2-team final: awards wait for the dispute window, then open; votes decide; under 40% → by stats; profiles and rating', async () => {
    const t = await scheduled({ format: 'KNOCKOUT', teamCount: 2, teammateFor: 0 });
    const [cap0, mate, cap1] = [t.captains[0], t.teammate!, t.captains[1]];
    await setPosition(cap1, 'GK');
    const finalMatch = (await fixtures(t.id))[0];

    // Final: Team 1 win 1–0, cap0 scoring from mate's assist.
    await start(t.referee, finalMatch._id).expect(201);
    // One a side: mate starts on the bench, so the referee brings them on (and cap0 back) — both have played.
    await sub(t.referee, finalMatch._id, cap0, mate);
    await sub(t.referee, finalMatch._id, mate, cap0);
    await ctx.agent.post(`/i-one/tournament-matches/goal-scorer/${finalMatch._id}`).set('Cookie', t.referee.cookie)
      .send({ eventId: eventId(), expectedScoreVersion: 0, playerId: cap0.id, team: 'teamOne', assistedBy: mate.id }).expect(201);
    await end(t.referee, finalMatch._id, 1).expect(201);
    expect((await tournament(t.id))?.status).toBe('COMPLETED');

    // The final can still be disputed for 10 minutes: no awards yet.
    await awardsOf(t.id, cap0).expect(404);
    expect((await ctx.agent.get(`/i-one/tournaments/${t.id}`).expect(200)).body.awards).toBeNull();
    await job();
    await awardsOf(t.id, cap0).expect(404);

    // Window over → the job opens it.
    await ctx.connection.collection('tournamentmatches').updateOne({ _id: new Types.ObjectId(finalMatch._id) }, { $set: { reviewUntil: new Date(Date.now() - 1000) } });
    expect((await job()).opened).toBe(1);
    expect((await job()).opened).toBe(0); // once

    const open = (await awardsOf(t.id, cap0).expect(200)).body;
    expect(open).toMatchObject({ status: 'OPEN', eligibleCount: 4, isVoter: true, champion: { name: 'Team 1' }, runnerUp: { name: 'Team 2' }, goldenBoot: { user: { _id: cap0.id } } });
    const award = (body: { awards: Array<{ award: string }> }, a: string) => body.awards.find((x) => x.award === a) as unknown as Record<string, unknown> & { shortlist: Array<{ user: { _id: string } }> };
    expect(award(open, 'PLAYER_OF_TOURNAMENT').shortlist.map((n) => n.user._id)).toEqual([cap0.id, mate.id, cap1.id]);
    expect(award(open, 'BEST_GK').shortlist.map((n) => n.user._id)).toEqual([cap1.id]);
    expect(award(open, 'BEST_DF').shortlist).toEqual([]);
    // Decided without a vote: on profiles straight away.
    expect(await accolades(cap0)).toMatchObject({ TOURNAMENT_WINNER: 1, GOLDEN_BOOT: 1, PLAYER_OF_TOURNAMENT: 0 });
    expect(await accolades(mate)).toMatchObject({ TOURNAMENT_WINNER: 1, GOLDEN_BOOT: 0 });
    expect(await accolades(cap1)).toMatchObject({ TOURNAMENT_RUNNER_UP: 1 });
    // The live snapshot carries the summary.
    expect((await ctx.agent.get(`/i-one/tournaments/${t.id}`).expect(200)).body.awards).toMatchObject({ status: 'OPEN', goldenBoot: cap0.id });

    // Votes: players and the referee. 3 of 4 for Player of the Tournament → mate wins on votes.
    await voteFor(t.id, cap0, 'PLAYER_OF_TOURNAMENT', mate).expect(201);
    await voteFor(t.id, cap1, 'PLAYER_OF_TOURNAMENT', mate).expect(201);
    await voteFor(t.id, t.referee, 'PLAYER_OF_TOURNAMENT', cap0).expect(201);
    await voteFor(t.id, t.referee, 'PLAYER_OF_TOURNAMENT', cap0).expect(201); // retry: same answer
    await voteFor(t.id, t.referee, 'PLAYER_OF_TOURNAMENT', mate).expect(409); // change: refused
    await voteFor(t.id, mate, 'PLAYER_OF_TOURNAMENT', mate).expect(400); // self
    await voteFor(t.id, cap0, 'BEST_GK', cap0).expect(400); // not shortlisted
    const outsider = await register('Fan');
    await voteFor(t.id, outsider, 'PLAYER_OF_TOURNAMENT', mate).expect(403);
    // Only one Best GK vote: 1 of 4 is under 40% → the stats leader (the only keeper) "by stats".
    await voteFor(t.id, mate, 'BEST_GK', cap1).expect(201);

    const mid = (await awardsOf(t.id, t.referee).expect(200)).body;
    expect(award(mid, 'PLAYER_OF_TOURNAMENT')).toMatchObject({ votesCast: 3, myVote: cap0.id, canVote: false, result: null });

    // Past 24 h (+30 s) → closed.
    await ctx.connection.collection('tournamentawardpolls').updateOne({ tournament: new Types.ObjectId(t.id) }, { $set: { closesAt: new Date(Date.now() - 60_000) } });
    expect((await job()).closed).toBe(1);
    expect((await job()).closed).toBe(0);
    const done = (await awardsOf(t.id, cap0).expect(200)).body;
    expect(done.status).toBe('CLOSED');
    expect(award(done, 'PLAYER_OF_TOURNAMENT').result).toMatchObject({ method: 'VOTE', winner: { _id: mate.id }, votesCast: 3 });
    expect(award(done, 'BEST_GK').result).toMatchObject({ method: 'STATS', winner: { _id: cap1.id } });
    expect(award(done, 'BEST_DF').result).toMatchObject({ method: 'NOT_AWARDED', winner: null });
    await voteFor(t.id, mate, 'BEST_MF', cap0).expect(400); // closed
    expect(await accolades(mate)).toMatchObject({ PLAYER_OF_TOURNAMENT: 1 });
    expect(await accolades(cap1)).toMatchObject({ BEST_GK: 1, TOURNAMENT_RUNNER_UP: 1 });

    // Rating: mate got 2 of 3 Player of the Tournament votes → 66.7% vote share.
    const r = (await ctx.agent.get(`/i-one/stats/${mate.id}/rating`).set('Cookie', mate.cookie).expect(200)).body;
    expect(r.totals).toMatchObject({ votesCounted: 1, voteSharePct: 66.7 });
    expect((await ctx.agent.get(`/i-one/tournaments/${t.id}`).expect(200)).body.awards.voted).toEqual(expect.arrayContaining([
      { award: 'PLAYER_OF_TOURNAMENT', winner: mate.id, method: 'VOTE' },
    ]));
  });

  // The Discovery Park final (report, 22 Dec): a goal recorded for the wrong
  // team, and the corrected score still announced the old champions.
  it('a corrected final re-does the champions, runners-up and Golden Boot', async () => {
    const t = await scheduled({ format: 'KNOCKOUT', teamCount: 2 });
    const [cap0, cap1] = t.captains;
    const finalMatch = (await fixtures(t.id))[0];
    const goalId = eventId();
    await start(t.referee, finalMatch._id).expect(201);
    await ctx.agent.post(`/i-one/tournament-matches/goal-scorer/${finalMatch._id}`).set('Cookie', t.referee.cookie)
      .send({ eventId: goalId, expectedScoreVersion: 0, playerId: cap0.id, team: 'teamOne' }).expect(201);
    await end(t.referee, finalMatch._id, 1).expect(201);
    await ctx.connection.collection('tournamentmatches').updateOne({ _id: new Types.ObjectId(finalMatch._id) }, { $set: { reviewUntil: new Date(Date.now() - 1000) } });
    expect((await job()).opened).toBe(1);
    expect((await awardsOf(t.id, cap0).expect(200)).body).toMatchObject({ champion: { name: 'Team 1' }, goldenBoot: { user: { _id: cap0.id } } });
    const version = (await ctx.connection.collection('tournamentmatches').findOne({ _id: new Types.ObjectId(finalMatch._id) }))!.scoreVersion as number;

    const move = (p: Player, v: number) =>
      ctx.agent.put(`/i-one/tournaments/${t.id}/matches/${finalMatch._id}/goals/${goalId}`).set('Cookie', p.cookie).send({ team: 'teamTwo', playerId: cap1.id, expectedScoreVersion: v });
    await move(cap1, version).expect(403);
    // It was Team 2's goal, by their captain.
    expect((await move(t.organiser, version).expect(200)).body).toMatchObject({ teamOneScore: 0, teamTwoScore: 1, scoreVersion: version + 1 });
    await move(t.organiser, version).expect(409); // a stale screen

    expect((await awardsOf(t.id, cap0).expect(200)).body).toMatchObject({ champion: { name: 'Team 2' }, runnerUp: { name: 'Team 1' }, goldenBoot: { user: { _id: cap1.id } } });
    expect(await accolades(cap1)).toMatchObject({ TOURNAMENT_WINNER: 1, TOURNAMENT_RUNNER_UP: 0, GOLDEN_BOOT: 1 });
    expect(await accolades(cap0)).toMatchObject({ TOURNAMENT_WINNER: 0, TOURNAMENT_RUNNER_UP: 1, GOLDEN_BOOT: 0 });
    const doc = await ctx.connection.collection('tournamentmatches').findOne({ _id: new Types.ObjectId(finalMatch._id) });
    expect(doc?.corrections).toEqual([expect.objectContaining({ kind: 'GOAL_CHANGED', eventId: goalId })]);

    // The goal didn't count after all: 0–0 needs the shoot-out winner.
    const remove = (q: string) => ctx.agent.delete(`/i-one/tournaments/${t.id}/matches/${finalMatch._id}/goals/${goalId}?expectedScoreVersion=${version + 1}${q}`).set('Cookie', t.organiser.cookie);
    await remove('').expect(400);
    expect((await remove('&penaltyWinner=teamOne').expect(200)).body).toMatchObject({ teamOneScore: 0, teamTwoScore: 0, decidedBy: 'PENALTIES' });
    expect((await awardsOf(t.id, cap0).expect(200)).body).toMatchObject({ champion: { name: 'Team 1' }, goldenBoot: null });
  });
});
