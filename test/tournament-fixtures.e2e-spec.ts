import { Types } from 'mongoose';
import { LOCATION_TIER, PLAYER_POSITION } from '@app/common';
import { lagosDateKey, lagosMidnight } from '@app/common/utils/lagos-time';
import { authCookie, createE2eTestApp, E2eTestApp } from './helpers/e2e-app';

// Fixtures, scheduling and referees over real HTTP on the test Mongo (replica
// set). Free tournaments, so a team is ready as soon as its captain registers
// (1-a-side squads) — the money side is covered by tournament-entries.
jest.setTimeout(300_000);

const DAY = 24 * 60 * 60 * 1000;
const at = (date: string, hhmm: string) => {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  return new Date(lagosMidnight(y, m, d).getTime() + (h * 60 + mi) * 60_000).toISOString();
};

type Player = { id: string; cookie: string[] };

describe('tournament fixtures (e2e)', () => {
  let ctx: E2eTestApp;
  let phoneSeq = Math.floor(Math.random() * 80_000_000);

  beforeAll(async () => {
    ctx = await createE2eTestApp();
  });
  afterAll(async () => {
    await ctx?.close();
  });

  const phoneOf = new Map<string, string>();
  const register = async (name: string, isOwner = false): Promise<Player> => {
    const suffix = new Types.ObjectId().toString();
    const phoneNumber = `080${String(10_000_000 + phoneSeq++)}`;
    const body = {
      firstName: name, lastName: 'Test', nickname: `${name.toLowerCase()}_${suffix.slice(-6)}`,
      email: `${name.toLowerCase()}_${suffix}@example.com`, password: 'Password123!', phoneNumber,
      address: '1 Test Street', position: PLAYER_POSITION.MIDFIELDER, location: { type: 'Point', coordinates: [3.3792, 6.5244] },
      height: 180, dateOfBirth: '1995-01-01T00:00:00.000Z', isOwner,
    };
    const reg = await ctx.agent.post('/i-one/user/register').send(body);
    if (reg.status !== 201) throw new Error(`register ${name}: ${reg.status} ${JSON.stringify(reg.body)}`);
    await ctx.connection.collection('users').updateOne(
      { _id: new Types.ObjectId(reg.body._id) },
      { $set: { emailVerified: true, isOwner, ...(isOwner && { ownerOnboardingStatus: 'APPROVED' }) } },
    );
    if (isOwner) {
      await ctx.connection.collection('verifications').insertOne({
        userId: new Types.ObjectId(reg.body._id), status: 'APPROVED', idType: 'NIN', idNumber: '1', address: 'x',
        frontUrl: 'x', backUrl: 'x', locationPictures: [], createdAt: new Date(), updatedAt: new Date(),
      });
    }
    const login = await ctx.agent.post('/i-one/auth/user/login').send({ email: body.email, password: body.password }).expect(201);
    const stored = await ctx.connection.collection('users').findOne({ _id: new Types.ObjectId(reg.body._id) });
    phoneOf.set(reg.body._id, String(stored?.phoneNumber ?? phoneNumber));
    return { id: reg.body._id as string, cookie: authCookie(login) };
  };

  const pitch = async (owner: Player, name: string) => {
    const res = await ctx.agent.post('/i-one/location/register').set('Cookie', owner.cookie).send({
      openingHour: '06:00', closingHour: '23:00', name: `${name} ${phoneSeq}`, address: `${name} Road`, tier: LOCATION_TIER.FREE,
      pitchPhoto: 'https://example.test/p.jpg', location: { type: 'Point', coordinates: [3.6 + Math.random() / 10, 6.45] },
    }).expect(201);
    await ctx.connection.collection('locations').updateOne({ _id: new Types.ObjectId(res.body._id) }, { $set: { status: 'active', city: 'Lagos' } });
    return res.body._id as string;
  };

  // A free tournament with `teamCount` ready teams, entries closed and teams
  // confirmed (TEAMS_LOCKED, ready for fixtures).
  const lockedTournament = async (opts: { format: string; teamCount: number; groups?: object; pitches: number; start?: string; finish?: string }) => {
    const owner = await register('Owner', true);
    const organiser = await register('Emeka');
    const pitchIds = [];
    for (let i = 0; i < opts.pitches; i++) pitchIds.push(await pitch(owner, `Turf${i}`));
    const date = lagosDateKey(new Date(Date.now() + (10 + Math.floor(Math.random() * 60)) * DAY));
    const created = (await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie).send({
      name: 'Lekki Cup', city: 'Lagos', format: opts.format, teamCount: opts.teamCount, squadSize: 2, playersPerSide: 1,
      matchLengthMin: 30, changeoverMin: 10, ...(opts.groups && { groups: opts.groups }),
      days: [{ date, startTime: opts.start ?? '14:00', mustFinishBy: opts.finish ?? '17:00' }], pitchIds,
      entry: { mode: 'FREE', amount: 0, closesAt: at(date, '06:00') },
      prize: { type: 'OTHER', description: 'Trophy' },
    }).expect(201)).body;
    const submitted = (await ctx.agent.post(`/i-one/tournaments/${created._id}/submit`).set('Cookie', organiser.cookie).expect(201)).body;
    for (const p of submitted.pitches) {
      await ctx.agent.post(`/i-one/pitch-owner/tournament-bookings/${p.bookingId}/approve`).set('Cookie', owner.cookie).expect(201);
    }
    const captains: Player[] = [];
    for (let i = 0; i < opts.teamCount; i++) {
      const c = await register(`Cap${i}`);
      await ctx.agent.post(`/i-one/tournaments/${created._id}/teams`).set('Cookie', c.cookie).send({ name: `Team ${i + 1}` }).expect(201);
      captains.push(c);
    }
    await ctx.agent.post(`/i-one/tournaments/${created._id}/close-entries`).set('Cookie', organiser.cookie).expect(201);
    await ctx.agent.post(`/i-one/tournaments/${created._id}/teams/confirm`).set('Cookie', organiser.cookie).expect(201);
    return { id: created._id as string, organiser, captains, date, bookings: submitted.pitches.map((p: { bookingId: string }) => p.bookingId) as string[] };
  };

  it('8-team knockout on 2 pitches: seeded quarter-finals, times, draft until published, referees required, published to everyone', async () => {
    const t = await lockedTournament({ format: 'KNOCKOUT', teamCount: 8, pitches: 2 });
    const guestList = () => ctx.agent.get(`/i-one/tournaments/${t.id}/fixtures`).expect(200);

    // Not before teams are confirmed / only the organiser.
    await ctx.agent.post(`/i-one/tournaments/${t.id}/fixtures/generate`).set('Cookie', t.captains[0].cookie).expect(403);

    const first = (await ctx.agent.post(`/i-one/tournaments/${t.id}/fixtures/generate`).set('Cookie', t.organiser.cookie).expect(201)).body;
    // All new players → 5.0 each → seeded by registration order.
    expect(first.seeds.map((s: { name: string; avgRating: number }) => [s.name, s.avgRating])).toEqual(
      Array.from({ length: 8 }, (_, i) => [`Team ${i + 1}`, 5]),
    );
    const fx = first.fixtures as Array<{ _id: string; stage: string; label: string; slotStart: string; teamOne: { name: string } | null; teamTwo: { name: string } | null; pitch: { bookingId: string }; teamOneFrom: unknown }>;
    expect(fx).toHaveLength(7);
    const qf = fx.filter((f) => f.stage === 'QF');
    expect(qf.map((f) => [f.teamOne!.name, f.teamTwo!.name])).toEqual([
      ['Team 1', 'Team 8'], ['Team 4', 'Team 5'], ['Team 2', 'Team 7'], ['Team 3', 'Team 6'],
    ]);
    expect(qf.map((f) => f.slotStart).sort()).toEqual([at(t.date, '14:00'), at(t.date, '14:00'), at(t.date, '14:40'), at(t.date, '14:40')]);
    expect(fx.filter((f) => f.stage === 'SF').map((f) => f.slotStart)).toEqual([at(t.date, '15:20'), at(t.date, '15:20')]);
    const final = fx.find((f) => f.stage === 'FINAL')!;
    expect(final.slotStart).toBe(at(t.date, '16:00'));
    expect(final.teamOne).toBeNull();
    expect(final.teamOneFrom).toMatchObject({ result: 'WINNER' });

    // A draft: guests see nothing yet, the organiser sees it; regenerating replaces it whole.
    expect((await guestList()).body).toEqual({ published: false, fixtures: [] });
    const again = (await ctx.agent.post(`/i-one/tournaments/${t.id}/fixtures/generate`).set('Cookie', t.organiser.cookie).expect(201)).body;
    expect(again.fixtures).toHaveLength(7);
    expect(await ctx.connection.collection('tournamentmatches').countDocuments({ tournament: new Types.ObjectId(t.id) })).toBe(7);

    // Referees: a player can't; a user accepts; publish needs every pitch covered.
    const ref = await register('Ref');
    await ctx.agent.post(`/i-one/tournaments/${t.id}/referees/invite`).set('Cookie', t.organiser.cookie)
      .send({ bookingId: t.bookings[0], userId: t.captains[0].id }).expect(400);
    const invite = (await ctx.agent.post(`/i-one/tournaments/${t.id}/referees/invite`).set('Cookie', t.organiser.cookie)
      .send({ bookingId: t.bookings[0], userId: ref.id }).expect(201)).body;
    expect(invite).toMatchObject({ mode: 'OWN_PHONE', status: 'INVITED', bookingId: t.bookings[0] });
    await ctx.agent.post(`/i-one/tournament-referees/${invite._id}/accept`).set('Cookie', t.captains[1].cookie).expect(404);
    await ctx.agent.post(`/i-one/tournament-referees/${invite._id}/accept`).set('Cookie', ref.cookie).expect(201);
    await ctx.agent.post(`/i-one/tournament-referees/${invite._id}/accept`).set('Cookie', ref.cookie).expect(409);

    const short = await ctx.agent.post(`/i-one/tournaments/${t.id}/schedule/publish`).set('Cookie', t.organiser.cookie).expect(400);
    expect(short.body.details).toMatchObject({ code: 'REFEREES_MISSING', pitches: [t.bookings[1]] });

    // A guest on a captain's phone (accepted at once); phone never returned. A random user can't.
    await ctx.agent.post(`/i-one/tournaments/${t.id}/referees/device`).set('Cookie', ref.cookie)
      .send({ bookingId: t.bookings[1], guestName: 'Musa', guestPhone: '+234 803 999 1234' }).expect(403);
    const onPhone = (await ctx.agent.post(`/i-one/tournaments/${t.id}/referees/device`).set('Cookie', t.captains[2].cookie)
      .send({ bookingId: t.bookings[1], guestName: 'Musa', guestPhone: '+234 803 999 1234' }).expect(201)).body;
    expect(onPhone).toMatchObject({ mode: 'CAPTAIN_DEVICE', status: 'ACCEPTED', deviceOwner: t.captains[2].id, guestName: 'Musa' });
    expect(JSON.stringify(onPhone)).not.toMatch(/8039991234|\+234|guestPhone/);
    // …and one on the organiser's phone (a backup on pitch 1).
    await ctx.agent.post(`/i-one/tournaments/${t.id}/referees/device`).set('Cookie', t.organiser.cookie)
      .send({ bookingId: t.bookings[0], guestName: 'Bayo', guestPhone: '08035550000' }).expect(201);
    // A player of the tournament can't referee, even as a guest on a phone.
    await ctx.agent.post(`/i-one/tournaments/${t.id}/referees/device`).set('Cookie', t.organiser.cookie)
      .send({ bookingId: t.bookings[0], guestName: 'Cap', guestPhone: phoneOf.get(t.captains[3].id) }).expect(400);

    const roster = (await ctx.agent.get(`/i-one/tournaments/${t.id}/referees`).set('Cookie', t.captains[5].cookie).expect(200)).body;
    expect(roster).toHaveLength(3);
    expect(JSON.stringify(roster)).not.toMatch(/guestPhone|\+234/);
    await ctx.agent.get(`/i-one/tournaments/${t.id}/referees`).set('Cookie', (await register('Nobody')).cookie).expect(403);

    // Publish: SCHEDULED, every match has its pitch's first referee, players told their first match.
    const published = (await ctx.agent.post(`/i-one/tournaments/${t.id}/schedule/publish`).set('Cookie', t.organiser.cookie).expect(201)).body;
    expect(published.status).toBe('SCHEDULED');
    const matches = await ctx.connection.collection('tournamentmatches').find({ tournament: new Types.ObjectId(t.id) }).toArray();
    expect(matches.every((m) => m.referee)).toBe(true);
    expect(matches.filter((m) => String(m.bookingId) === t.bookings[0]).every((m) => String(m.referee) === invite._id)).toBe(true);
    const told = await ctx.connection.collection('notificationoutbox').countDocuments({ type: 'TOURNAMENT_SCHEDULE' });
    expect(told).toBeGreaterThanOrEqual(8);
    await ctx.agent.post(`/i-one/tournaments/${t.id}/schedule/publish`).set('Cookie', t.organiser.cookie).expect(400); // once
    await ctx.agent.post(`/i-one/tournaments/${t.id}/fixtures/generate`).set('Cookie', t.organiser.cookie).expect(400); // locked now

    // Everyone (guests too) sees the fixtures and the bracket — no people.
    const pub = (await guestList()).body;
    expect(pub.published).toBe(true);
    expect(pub.fixtures).toHaveLength(7);
    expect(JSON.stringify(pub)).not.toMatch(/captain|players|firstName|guestName/);
    const bracket = (await ctx.agent.get(`/i-one/tournaments/${t.id}/bracket`).expect(200)).body;
    expect(bracket.rounds.map((r: { stage: string; matches: unknown[] }) => [r.stage, r.matches.length])).toEqual([['QF', 4], ['SF', 2], ['FINAL', 1]]);
    const detail = (await ctx.agent.get(`/i-one/tournaments/${t.id}`).expect(200)).body;
    expect(detail).toMatchObject({ status: 'SCHEDULED', fixturesPublished: true });
    expect(detail.fixtures).toHaveLength(7);

    // One match: guests see it without the referee; signed in, with the referee.
    const qf1 = pub.fixtures.find((f: { label: string }) => f.label.startsWith('Quarter-final 1'));
    expect((await ctx.agent.get(`/i-one/tournament-matches/${qf1._id}`).expect(200)).body).not.toHaveProperty('referee');
    const signedIn = (await ctx.agent.get(`/i-one/tournament-matches/${qf1._id}`).set('Cookie', t.captains[0].cookie).expect(200)).body;
    expect(signedIn.referee).toMatchObject({ mode: expect.any(String) });

    // Swap a match's referee to the backup on the same pitch (organiser).
    const backup = roster.find((r: { guestName: string | null }) => r.guestName === 'Bayo');
    const onPitchOne = matches.find((m) => String(m.bookingId) === t.bookings[0])!;
    await ctx.agent.put(`/i-one/tournament-matches/${onPitchOne._id}/referee`).set('Cookie', t.captains[0].cookie).send({ refereeId: backup._id }).expect(403);
    await ctx.agent.put(`/i-one/tournament-matches/${onPitchOne._id}/referee`).set('Cookie', t.organiser.cookie).send({ refereeId: backup._id }).expect(200);
    const swapped = await ctx.connection.collection('tournamentmatches').findOne({ _id: onPitchOne._id });
    expect(String(swapped!.referee)).toBe(backup._id);
    expect(swapped!.refereeHistory).toHaveLength(2);
    // Referees can't be removed after publishing (swap instead).
    await ctx.agent.delete(`/i-one/tournaments/${t.id}/referees/${backup._id}`).set('Cookie', t.organiser.cookie).expect(400);
    // The referee sees it under their refereeing.
    expect((await ctx.agent.get('/i-one/tournament-referees/mine').set('Cookie', ref.cookie).expect(200)).body[0]).toMatchObject({ tournament: { name: 'Lekki Cup' } });
  });

  it('6-team knockout: seeds 1 and 2 have byes into the semi-finals', async () => {
    const t = await lockedTournament({ format: 'KNOCKOUT', teamCount: 6, pitches: 2 });
    const { fixtures } = (await ctx.agent.post(`/i-one/tournaments/${t.id}/fixtures/generate`).set('Cookie', t.organiser.cookie).expect(201)).body;
    expect(fixtures).toHaveLength(5);
    const firstRound = fixtures.filter((f: { round: number }) => f.round === 1);
    expect(firstRound.map((f: { teamOne: { seed: number }; teamTwo: { seed: number } }) => [f.teamOne.seed, f.teamTwo.seed])).toEqual([[4, 5], [3, 6]]);
    const semis = fixtures.filter((f: { round: number }) => f.round === 2);
    expect(semis.map((f: { teamOne: { seed: number } }) => f.teamOne.seed)).toEqual([1, 2]);
    expect(semis.every((f: { teamTwo: unknown; teamTwoFrom: { result: string } }) => f.teamTwo === null && f.teamTwoFrom.result === 'WINNER')).toBe(true);
  });

  it('groups → knockout: serpentine groups, then group winners and runners-up cross', async () => {
    const t = await lockedTournament({ format: 'GROUPS_KNOCKOUT', teamCount: 8, groups: { count: 2, advancePerGroup: 2 }, pitches: 2, start: '09:00', finish: '18:00' });
    const { fixtures } = (await ctx.agent.post(`/i-one/tournaments/${t.id}/fixtures/generate`).set('Cookie', t.organiser.cookie).expect(201)).body;
    const groupA = fixtures.filter((f: { groupKey: string }) => f.groupKey === 'A');
    const teamsInA = new Set(groupA.flatMap((f: { teamOne: { seed: number }; teamTwo: { seed: number } }) => [f.teamOne.seed, f.teamTwo.seed]));
    expect([...teamsInA].sort()).toEqual([1, 4, 5, 8]);
    expect(fixtures.filter((f: { stage: string }) => f.stage === 'GROUP')).toHaveLength(12);
    const semis = fixtures.filter((f: { stage: string }) => f.stage === 'SF');
    expect(semis.map((f: { teamOneFrom: object; teamTwoFrom: object }) => [f.teamOneFrom, f.teamTwoFrom])).toEqual([
      [{ groupKey: 'A', place: 1 }, { groupKey: 'B', place: 2 }],
      [{ groupKey: 'B', place: 1 }, { groupKey: 'A', place: 2 }],
    ]);
    const lastGroupStart = Math.max(...fixtures.filter((f: { stage: string }) => f.stage === 'GROUP').map((f: { slotStart: string }) => Date.parse(f.slotStart)));
    expect(semis.every((f: { slotStart: string }) => Date.parse(f.slotStart) > lastGroupStart)).toBe(true);
  });
});
