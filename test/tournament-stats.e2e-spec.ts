import { Types } from 'mongoose';
import { LOCATION_TIER, PLAYER_POSITION } from '@app/common';
import { lagosDateKey, lagosMidnight } from '@app/common/utils/lagos-time';
import { authCookie, createE2eTestApp, E2eTestApp } from './helpers/e2e-app';

// Tournament matches into player stats and rating, over real HTTP on the test
// Mongo (replica set): a counted result adds to the profile, a dispute voids
// it until the organiser settles it, a walkover adds nothing.
jest.setTimeout(300_000);

const DAY = 24 * 60 * 60 * 1000;
const at = (date: string, hhmm: string) => {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  return new Date(lagosMidnight(y, m, d).getTime() + (h * 60 + mi) * 60_000).toISOString();
};

type Player = { id: string; cookie: string[] };
type Fixture = { _id: string; stage: string; label: string; groupKey: string | null; teamOne: { _id: string; name: string } | null; teamTwo: { _id: string; name: string } | null; slotStart: string; status: string; score: { teamOne: number; teamTwo: number } };

describe('tournament stats (e2e)', () => {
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

  const totals = async (p: Player) => (await ctx.agent.get(`/i-one/stats/${p.id}`).set('Cookie', p.cookie).expect(200)).body;
  const rating = async (p: Player) => (await ctx.agent.get(`/i-one/stats/${p.id}/rating`).set('Cookie', p.cookie).expect(200)).body;
  const leaderboard = async (id: string, p: Player) => (await ctx.agent.get(`/i-one/tournaments/${id}/stats`).set('Cookie', p.cookie).expect(200)).body.players;
  const rowsOf = (matchId: string) => ctx.connection.collection('tournamentplayerstats').find({ match: new Types.ObjectId(matchId) }).toArray();

  it('results reach totals, rating and the leaderboard; dispute voids until resolved; walkover adds nothing', async () => {
    const t = await scheduled({ format: 'KNOCKOUT', teamCount: 4, thirdPlaceMatch: true, teammateFor: 0 });
    const [cap0, mate] = [t.captains[0], t.teammate!];

    // SF1: Team 1 beat Team 4 1–0, cap0 scoring from mate's assist.
    const sf1 = await byLabel(t.id, 'Semi-final 1');
    await start(t.referee, sf1._id).expect(201);
    // One a side: mate starts on the bench, so the referee brings them on (and cap0 back) — both have played.
    await sub(t.referee, sf1._id, cap0, mate);
    await sub(t.referee, sf1._id, mate, cap0);
    await ctx.agent.post(`/i-one/tournament-matches/goal-scorer/${sf1._id}`).set('Cookie', t.referee.cookie)
      .send({ eventId: eventId(), expectedScoreVersion: 0, playerId: cap0.id, team: 'teamOne', assistedBy: mate.id }).expect(201);
    await end(t.referee, sf1._id, 1).expect(201);

    const mine = await totals(cap0);
    expect(mine).toMatchObject({ totalMatches: 1, goals: 1, assists: 0, wins: 1, tournaments: { totalMatches: 1, goals: 1, wins: 1 } });
    expect(await totals(mate)).toMatchObject({ assists: 1, wins: 1, tournaments: { assists: 1 } });
    const loser = t.captains[3];
    expect(await totals(loser)).toMatchObject({ totalMatches: 1, losses: 1, goals: 0 });
    const r = await rating(cap0);
    expect(r.window).toMatchObject({ sessions: 1, tournamentMatches: 1 });
    expect(r.totals).toMatchObject({ goals: 1, gamesPlayed: 1, gamesWon: 1, sessionsWon: 1 });
    expect(r.rating).not.toBeNull();
    expect((await leaderboard(t.id, loser))[0]).toMatchObject({ position: 1, goals: 1, matches: 1, user: { _id: cap0.id } });
    await ctx.agent.get(`/i-one/tournaments/${t.id}/stats`).expect(401);

    // SF2: 2–0 to teamOne, disputed → voided; resolved to 0–1 → counted the other way.
    const sf2 = await byLabel(t.id, 'Semi-final 2');
    await play(t.referee, sf2._id, 2, 0);
    const [one, two] = [sf2.teamOne!.name, sf2.teamTwo!.name].map((n) => t.captains[Number(n.split(' ')[1]) - 1]);
    expect(await totals(one)).toMatchObject({ wins: 1, tournaments: { wins: 1 } });
    await ctx.agent.post(`/i-one/tournament-matches/${sf2._id}/dispute`).set('Cookie', two.cookie).expect(201);
    expect((await rowsOf(sf2._id)).every((row) => row.void === true)).toBe(true);
    expect(await totals(one)).toMatchObject({ totalMatches: 0, wins: 0 });
    await ctx.agent.post(`/i-one/tournaments/${t.id}/matches/${sf2._id}/resolve`).set('Cookie', t.organiser.cookie)
      .send({ teamOneScore: 0, teamTwoScore: 1 }).expect(201);
    expect(await totals(one)).toMatchObject({ totalMatches: 1, wins: 0, losses: 1 });
    expect(await totals(two)).toMatchObject({ totalMatches: 1, wins: 1 });
    expect(await rowsOf(sf2._id)).toHaveLength(2);

    // Third place by walkover: nobody played, no rows.
    const third = await byLabel(t.id, 'Third place');
    await ctx.connection.collection('tournamentmatches').updateOne({ _id: new Types.ObjectId(third._id) }, { $set: { slotStart: new Date(Date.now() - 11 * 60_000) } });
    await ctx.agent.post(`/i-one/tournaments/${t.id}/matches/${third._id}/walkover`).set('Cookie', t.organiser.cookie).send({ winner: 'teamOne' }).expect(201);
    expect(await rowsOf(third._id)).toHaveLength(0);

    // Every finished match is marked synced, so the repair job leaves them alone.
    const synced = await ctx.connection.collection('tournamentmatches').find({ tournament: new Types.ObjectId(t.id), status: 'FINISHED' }).toArray();
    expect(synced.every((m) => m.statsSyncedAt && m.statsSyncedAt >= m.updatedAt)).toBe(true);
  });

  it("a result on a captain's phone counts straight away and stays counted when confirmed", async () => {
    const t = await scheduled({ format: 'KNOCKOUT', teamCount: 2, captainDeviceRef: true });
    const finalMatch = (await fixtures(t.id))[0];
    await play(t.captains[0], finalMatch._id, 1, 0);
    expect(await totals(t.captains[0])).toMatchObject({ wins: 1, tournaments: { totalMatches: 1 } });
    await ctx.agent.post(`/i-one/tournament-matches/${finalMatch._id}/confirm`).set('Cookie', t.captains[1].cookie).expect(201);
    expect(await totals(t.captains[0])).toMatchObject({ wins: 1, tournaments: { totalMatches: 1 } });
    expect(await totals(t.captains[1])).toMatchObject({ losses: 1 });
  });
});
