import { Types } from 'mongoose';
import { LOCATION_TIER, PLAYER_POSITION } from '@app/common';
import { lagosDateKey, lagosMidnight } from '@app/common/utils/lagos-time';
import { authCookie, createE2eTestApp, E2eTestApp } from './helpers/e2e-app';
import { TournamentLineupsService } from '../src/tournaments/lineups/tournament-lineups.service';
import { TournamentAwardsService } from '../src/tournaments/awards/tournament-awards.service';

// Referee substitutions on a locked team sheet: a no-show swap before
// kick-off (bench player in), rolling subs while live (off, on, back on),
// undo. A player appears if they started or came on: only they can score and
// only they get stats rows. Team awards still go to the whole squad.
// Free 2-team final, 2 a side, squads of 4.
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

describe('referee substitutions (e2e)', () => {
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

  // SCHEDULED: 2 teams (captain + 3 players each, all in the squad), fixtures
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
      name: 'Island Christmas Cup', city: 'Lagos', format: 'KNOCKOUT', teamCount: 2, playersPerSide: 2, matchLengthMin: 20, changeoverMin: 5,
      days: [{ date, startTime: '09:00', mustFinishBy: '21:00' }], pitchIds: [loc.body._id],
      entry: { mode: 'FREE', amount: 0, closesAt: at(date, '06:00') }, prize: { type: 'OTHER', description: 'Trophy' },
    }).expect(201)).body;
    const t = created._id as string;
    const submitted = (await ctx.agent.post(`/i-one/tournaments/${t}/submit`).set('Cookie', organiser.cookie).expect(201)).body;
    const bookingId = submitted.pitches[0].bookingId as string;
    await ctx.agent.post(`/i-one/pitch-owner/tournament-bookings/${bookingId}/approve`).set('Cookie', owner.cookie).expect(201);

    const teams = new Map<string, Side>();
    for (const name of ['Lekki Lions', 'Ajah Juniors']) {
      const squad: Player[] = [];
      for (const n of ['Cap', 'One', 'Two', 'Three']) squad.push(await register(`${name.split(' ')[0]}${n}`));
      const [captain, p1, p2, p3] = squad;
      const club = (await ctx.agent.post('/i-one/teams').set('Cookie', captain.cookie).send({ name, city: 'Lagos' }).expect(201)).body;
      for (const p of [p1, p2, p3]) await ctx.agent.post('/i-one/teams/join').set('Cookie', p.cookie).send({ code: club.inviteCode }).expect(201);
      const entry = (await ctx.agent.post(`/i-one/tournaments/${t}/entries`).set('Cookie', captain.cookie).send({ teamId: club._id, playerIds: [captain.id, p1.id, p2.id, p3.id] }).expect(201)).body;
      teams.set(name, { captain, players: [captain, p1, p2, p3], entryId: entry._id });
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
  const matchDoc = (m: string) => ctx.connection.collection('tournamentmatches').findOne({ _id: new Types.ObjectId(m) });
  const setTimes = (m: string, start: number, lengthMin = 20) =>
    ctx.connection.collection('tournamentmatches').updateOne({ _id: new Types.ObjectId(m) }, { $set: { slotStart: new Date(start), slotEnd: new Date(start + lengthMin * MIN) } });
  const ids = (list: unknown[]) => list.map(String);

  const sub = (p: Player, m: string, path: 'substitutions' | 'swaps', team: string, off: Player, on: Player, id = eventId()) =>
    ctx.agent.post(`/i-one/tournament-matches/${m}/${path}`).set('Cookie', p.cookie).send({ eventId: id, team, off: off.id, on: on.id });
  const undo = (p: Player, m: string, team: string, id = eventId()) =>
    ctx.agent.put(`/i-one/tournament-matches/${m}/substitutions/undo`).set('Cookie', p.cookie).send({ eventId: id, team });
  const goal = (p: Player, m: string, scorer: Player, v: number) =>
    ctx.agent.post(`/i-one/tournament-matches/goal-scorer/${m}`).set('Cookie', p.cookie).send({ eventId: eventId(), expectedScoreVersion: v, playerId: scorer.id, team: 'teamOne' });

  it('no-show swap before kick-off, rolling subs and undo while live; scorers and stats follow appearances; awards stay with the squad', async () => {
    const t = await scheduled();
    const finalMatch = await byLabel(t.id, 'Final');
    const one = t.teams.get(finalMatch.teamOne!.name)!;
    const two = t.teams.get(finalMatch.teamTwo!.name)!;
    const [capA, a1, a2, a3] = one.players;
    const [capB, b1] = two.players;
    const ref = t.referee;
    const m = finalMatch._id;

    // Team A picks capA + a1 to start, a2 + a3 on the bench; Team B misses the deadline.
    await put(t.id, m, capA, [capA, a1], [a2, a3]).expect(200);
    expect((await sub(ref, m, 'swaps', 'teamOne', a1, a2).expect(409)).body.details.code).toBe('LINEUP_NOT_LOCKED');
    const t0 = Date.now();
    await setTimes(m, t0 + 20 * MIN);
    expect(await lineups().lockDue(new Date(t0))).toBe(2);

    // a1 hasn't turned up: only the referee swaps, from the bench, before kick-off.
    await sub(capA, m, 'swaps', 'teamOne', a1, a2).expect(403);
    expect((await sub(ref, m, 'swaps', 'teamOne', a1, capB).expect(400)).body.details.code).toBe('NOT_ON_BENCH');
    expect((await sub(ref, m, 'swaps', 'teamOne', a2, a3).expect(400)).body.details.code).toBe('NOT_ON_PITCH');
    const swapId = eventId();
    const swapped = (await sub(ref, m, 'swaps', 'teamOne', a1, a2, swapId).expect(201)).body;
    expect(swapped.onPitch.teamOne).toEqual([capA.id, a2.id]);
    await sub(ref, m, 'swaps', 'teamOne', a1, a2, swapId).expect(201); // retry: once
    let doc = (await matchDoc(m))!;
    expect(ids(doc.lineups.teamOne.starters)).toEqual([capA.id, a2.id]);
    expect(ids(doc.lineups.teamOne.subs)).toEqual([a1.id, a3.id]);
    expect(doc.substitutions).toHaveLength(1);
    expect((await byLabel(t.id, 'Final')).lineupStatus.teamOne).toBe('FINAL');
    expect((await sub(ref, m, 'substitutions', 'teamOne', a2, a3).expect(400)).body.details.code).toBe('MATCH_NOT_LIVE');

    // Kick-off: no more swaps; rolling subs instead.
    await ctx.agent.post(`/i-one/tournament-matches/start/${m}`).set('Cookie', ref.cookie).expect(201);
    expect((await sub(ref, m, 'swaps', 'teamOne', capA, a1).expect(400)).body.details.code).toBe('MATCH_STARTED');
    expect((await sub(ref, m, 'substitutions', 'teamOne', a2, a3).expect(201)).body.onPitch.teamOne).toEqual([capA.id, a3.id]);
    expect((await sub(ref, m, 'substitutions', 'teamOne', a3, a2).expect(201)).body.onPitch.teamOne).toEqual([capA.id, a2.id]); // a2 back on
    expect((await sub(ref, m, 'substitutions', 'teamOne', a3, a1).expect(400)).body.details.code).toBe('NOT_ON_PITCH');
    expect((await sub(ref, m, 'substitutions', 'teamOne', capA, a2).expect(400)).body.details.code).toBe('NOT_ON_BENCH');
    await sub(capA, m, 'substitutions', 'teamOne', capA, a1).expect(403);

    // A mis-tap (capA off, a1 on) undone: a1 never appeared.
    expect((await sub(ref, m, 'substitutions', 'teamOne', capA, a1).expect(201)).body.onPitch.teamOne).toEqual([a1.id, a2.id]);
    const undoId = eventId();
    expect((await undo(ref, m, 'teamOne', undoId).expect(200)).body.onPitch.teamOne).toEqual([capA.id, a2.id]);
    await undo(ref, m, 'teamOne', undoId).expect(200); // retry: once
    expect((await undo(ref, m, 'teamTwo').expect(400)).body.details.code).toBe('NOTHING_TO_UNDO');
    doc = (await matchDoc(m))!;
    expect(doc.substitutions.filter((c: { undoneBy?: string }) => c.undoneBy)).toHaveLength(1);

    // Scorers: a1 (bench, never on) can't; a3 (came on, since gone off) can.
    await goal(ref, m, a1, 0).expect(400);
    await goal(ref, m, a3, 0).expect(201);
    await ctx.agent.post(`/i-one/tournament-matches/end/${m}`).set('Cookie', ref.cookie).send({ expectedScoreVersion: 1 }).expect(201);

    // Stats rows: started or came on. Not the no-show a1, not B's unused subs.
    const rows = await ctx.connection.collection('tournamentplayerstats').find({ match: new Types.ObjectId(m) }).toArray();
    expect(rows.map((r) => r.user.toString()).sort()).toEqual([capA.id, a2.id, a3.id, capB.id, b1.id].sort());
    expect(rows.find((r) => r.user.toString() === a3.id)).toMatchObject({ goals: 1 });
    await undo(ref, m, 'teamOne').expect(400);

    // Champions: the whole squad, a1 included.
    expect((await ctx.connection.collection('tournaments').findOne({ _id: new Types.ObjectId(t.id) }))?.status).toBe('COMPLETED');
    await ctx.connection.collection('tournamentmatches').updateMany({ tournament: new Types.ObjectId(t.id) }, { $set: { reviewUntil: new Date(Date.now() - 1000) } });
    await ctx.app.get(TournamentAwardsService).runMaintenance(new Date());
    for (const p of one.players) {
      const stats = (await ctx.agent.get(`/i-one/stats/${p.id}`).set('Cookie', p.cookie).expect(200)).body;
      expect(stats.tournamentAccolades).toMatchObject({ TOURNAMENT_WINNER: 1 });
    }
  });
});
