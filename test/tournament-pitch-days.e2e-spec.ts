import { execFileSync } from 'child_process';
import { Types } from 'mongoose';
import { LOCATION_TIER, PLAYER_POSITION } from '@app/common';
import { lagosDateKey, lagosMidnight } from '@app/common/utils/lagos-time';
import { authCookie, createE2eTestApp, E2eTestApp } from './helpers/e2e-app';

// Days per pitch over real HTTP on the test Mongo (replica set): each pitch
// is asked for its own days, holds only those, is scheduled only on those;
// the fit check uses the real scheduler; the migration gives old bookings
// their tournament's days.
jest.setTimeout(300_000);

const DAY = 24 * 60 * 60 * 1000;
const at = (date: string, hhmm: string) => {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  return new Date(lagosMidnight(y, m, d).getTime() + (h * 60 + mi) * 60_000).toISOString();
};
const step = (msg: string) => process.stdout.write(`  ✓ ${msg}\n`);

type Player = { id: string; cookie: string[] };

describe('tournament pitch days (e2e)', () => {
  let ctx: E2eTestApp;
  let phoneSeq = Math.floor(Math.random() * 80_000_000);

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
    return { id: reg.body._id as string, cookie: authCookie(login) };
  };

  const pitch = async (owner: Player, name: string) => {
    const res = await ctx.agent.post('/i-one/location/register').set('Cookie', owner.cookie).send({
      openingHour: '06:00', closingHour: '23:00', name: `${name} ${phoneSeq}`, address: `${name} Road`, tier: LOCATION_TIER.FREE,
      pitchPhoto: 'https://example.test/p.jpg', location: { type: 'Point', coordinates: [3.6 + Math.random() / 10, 6.45] },
    }).expect(201);
    await ctx.connection.collection('locations').updateOne(
      { _id: new Types.ObjectId(res.body._id) },
      { $set: { status: 'active', city: 'Lagos', tournamentHirePerHour: 800_000 } }, // ₦8,000/h
    );
    return res.body._id as string;
  };

  const bookSession = async (owner: Player, locationId: string, date: string, hhmm: string) => {
    const start = await ctx.agent.post('/i-one/sessions/start').set('Cookie', owner.cookie).send({ locationId });
    expect(start.status).toBe(201);
    return ctx.agent.post(`/i-one/sessions/create/${start.body._id}`).set('Cookie', owner.cookie).send({
      setNumber: 2, playersPerTeam: 1, timeDuration: 60, minsPerSet: 10, startTime: at(date, hhmm), winningDecider: 'penalties',
    });
  };

  const body = (pitches: Array<{ locationId: string; days: Array<{ date: string; startTime: string; mustFinishBy: string }> }>, closesOn: string) => ({
    name: 'Lekki Cup', city: 'Lagos', format: 'KNOCKOUT', teamCount: 8, squadSize: 2, playersPerSide: 1,
    matchLengthMin: 30, changeoverMin: 10, pitches,
    entry: { mode: 'FREE', amount: 0, closesAt: at(closesOn, '06:00') },
    prize: { type: 'OTHER', description: 'Trophy' },
  });

  it('each pitch is asked, held and scheduled on its own days', async () => {
    const ownerA = await register('Lakowe', true);
    const ownerB = await register('Tiger', true);
    const organiser = await register('Emeka');
    const lakowe = await pitch(ownerA, 'Lakowe Turf');
    const tiger = await pitch(ownerB, 'Tiger Sports');
    const offset = 20 + Math.floor(Math.random() * 200);
    const sat = lagosDateKey(new Date(Date.now() + offset * DAY));
    const sun = lagosDateKey(new Date(Date.now() + (offset + 1) * DAY));
    const afternoon = (date: string) => ({ date, startTime: '14:00', mustFinishBy: '17:00' });

    // Both shapes at once → refused.
    await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie)
      .send({ ...body([{ locationId: lakowe, days: [afternoon(sat)] }], sat), pitchIds: [lakowe], days: [afternoon(sat)] }).expect(400);
    // The same pitch twice → refused.
    await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie)
      .send(body([{ locationId: lakowe, days: [afternoon(sat)] }, { locationId: lakowe, days: [afternoon(sun)] }], sat)).expect(400);

    // Lakowe Sat + Sun, Tiger Sat only.
    const created = (await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie).send(
      body([{ locationId: lakowe, days: [afternoon(sat), afternoon(sun)] }, { locationId: tiger, days: [afternoon(sat)] }], sat),
    ).expect(201)).body;
    expect(created.days.map((d: { date: string }) => d.date)).toEqual([sat, sun]);
    expect(created.pitches.map((p: { days: unknown[]; hireTotal: number }) => [p.days.length, p.hireTotal])).toEqual([[2, 4_800_000], [1, 2_400_000]]);
    expect(created.pitchHireTotal).toBe(7_200_000); // (6 h + 3 h) × ₦8,000
    step('created with days per pitch: Lakowe Sat+Sun (₦48,000), Tiger Sat (₦24,000); both shapes or a pitch twice refused');

    const submitted = (await ctx.agent.post(`/i-one/tournaments/${created._id}/submit`).set('Cookie', organiser.cookie).expect(201)).body;
    expect(submitted.status).toBe('PENDING_PITCH_APPROVAL');
    const requestB = (await ctx.agent.get('/i-one/pitch-owner/tournament-bookings').set('Cookie', ownerB.cookie).expect(200)).body;
    expect(requestB).toHaveLength(1);
    expect(requestB[0].days.map((d: { date: string; status: string }) => [d.date, d.status])).toEqual([[sat, 'PENDING']]);
    step("Tiger's owner sees only Saturday asked");

    // Tiger isn't held on Sunday; Lakowe is.
    expect((await bookSession(ownerB, tiger, sun, '15:00')).status).toBe(201);
    expect((await bookSession(ownerA, lakowe, sun, '15:00')).status).toBe(409);
    const tigerSun = (await ctx.agent.get(`/i-one/location/${tiger}/availability?month=${sun.slice(0, 7)}`).expect(200)).body;
    const onSun = tigerSun.busy.filter((b: { start: string }) => b.start >= at(sun, '00:00') && b.start < at(sun, '23:59'));
    expect(onSun.map((b: { kind: string }) => b.kind)).toEqual(['SESSION']);
    step('a session can book Tiger on Sunday, not Lakowe; the calendar shows Tiger busy on Sunday only for that session');

    for (const p of submitted.pitches) {
      const owner = p.locationId === lakowe ? ownerA : ownerB;
      await ctx.agent.post(`/i-one/pitch-owner/tournament-bookings/${p.bookingId}/approve`).set('Cookie', owner.cookie).expect(201);
    }
    const open = (await ctx.agent.get(`/i-one/tournaments/${created._id}`).set('Cookie', organiser.cookie).expect(200)).body;
    expect(open.status).toBe('OPEN');
    expect(open.pitches.flatMap((p: { days: Array<{ status: string }> }) => p.days.map((d) => d.status))).toEqual(['APPROVED', 'APPROVED', 'APPROVED']);

    for (let i = 0; i < 8; i++) {
      const c = await register(`Cap${i}`);
      await ctx.agent.post(`/i-one/tournaments/${created._id}/teams`).set('Cookie', c.cookie).send({ name: `Team ${i + 1}` }).expect(201);
    }
    await ctx.agent.post(`/i-one/tournaments/${created._id}/close-entries`).set('Cookie', organiser.cookie).expect(201);
    await ctx.agent.post(`/i-one/tournaments/${created._id}/teams/confirm`).set('Cookie', organiser.cookie).expect(201);
    const fx = (await ctx.agent.post(`/i-one/tournaments/${created._id}/fixtures/generate`).set('Cookie', organiser.cookie).expect(201)).body.fixtures as Array<{ slotStart: string; pitch: { bookingId: string } }>;
    const tigerBooking = submitted.pitches.find((p: { locationId: string }) => p.locationId === tiger).bookingId;
    const onTiger = fx.filter((f) => f.pitch.bookingId === tigerBooking);
    expect(onTiger.length).toBeGreaterThan(0);
    expect(onTiger.every((f) => f.slotStart >= at(sat, '14:00') && f.slotStart < at(sat, '17:00'))).toBe(true);
    expect(fx.every((f) => f.slotStart >= at(sat, '14:00'))).toBe(true);
    step(`approved → OPEN; fixtures: ${onTiger.length} on Tiger, all on Saturday`);
  });

  it('submit uses the real scheduler on each pitch\'s own days', async () => {
    const owner = await register('Owner', true);
    const organiser = await register('Ada');
    const a = await pitch(owner, 'Turf A');
    const b = await pitch(owner, 'Turf B');
    const offset = 250 + Math.floor(Math.random() * 100);
    const sat = lagosDateKey(new Date(Date.now() + offset * DAY));
    const sun = lagosDateKey(new Date(Date.now() + (offset + 1) * DAY));
    // 8-team knockout = 7 matches. A: Sat 2–5 (4 slots). B: Sun 2–3:20 (2 slots). 6 slots → doesn't fit.
    const short = (await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie).send(body([
      { locationId: a, days: [{ date: sat, startTime: '14:00', mustFinishBy: '17:00' }] },
      { locationId: b, days: [{ date: sun, startTime: '14:00', mustFinishBy: '15:20' }] },
    ], sat)).expect(201)).body;
    await ctx.agent.post(`/i-one/tournaments/${short._id}/submit`).set('Cookie', organiser.cookie).expect(400)
      .expect((r) => expect(JSON.stringify(r.body)).toMatch(/doesn't fit on these pitches and days/));
    // Give B a full Sunday afternoon: Sat QFs on A … final on Sunday → fits.
    await ctx.agent.patch(`/i-one/tournaments/${short._id}`).set('Cookie', organiser.cookie).send({
      pitches: [
        { locationId: a, days: [{ date: sat, startTime: '14:00', mustFinishBy: '17:00' }] },
        { locationId: b, days: [{ date: sun, startTime: '14:00', mustFinishBy: '17:00' }] },
      ],
    }).expect(200);
    const est = (await ctx.agent.post('/i-one/tournaments/estimate').set('Cookie', organiser.cookie).send({
      format: 'KNOCKOUT', teamCount: 8, matchLengthMin: 30, changeoverMin: 10,
      pitches: [
        { locationId: a, days: [{ date: sat, startTime: '14:00', mustFinishBy: '17:00' }] },
        { locationId: b, days: [{ date: sun, startTime: '14:00', mustFinishBy: '17:00' }] },
      ],
    }).expect(201)).body;
    expect(est.pickedFits).toBe(true);
    const sent = (await ctx.agent.post(`/i-one/tournaments/${short._id}/submit`).set('Cookie', organiser.cookie).expect(201)).body;
    expect(sent.status).toBe('PENDING_PITCH_APPROVAL');
    step("6 slots for 7 matches refused (named), 8 slots across two pitches' own days fit; the estimate agrees");
  });

  it('migration: old bookings get their tournament\'s days, re-running changes nothing', async () => {
    const days = [
      { date: '2027-03-06', startTime: '14:00', mustFinishBy: '17:00', startsAt: new Date('2027-03-06T13:00:00Z'), endsAt: new Date('2027-03-06T16:00:00Z') },
      { date: '2027-03-07', startTime: '09:00', mustFinishBy: '12:00', startsAt: new Date('2027-03-07T08:00:00Z'), endsAt: new Date('2027-03-07T11:00:00Z') },
    ];
    const decidedAt = new Date('2027-01-01T10:00:00Z');
    const oldShape = {
      name: 'Old Cup', description: '', organizer: new Types.ObjectId(), format: 'KNOCKOUT', teamCount: 4, squadSize: 2, playersPerSide: 1,
      matchLengthMin: 30, changeoverMin: 10, thirdPlaceMatch: false, days, startsAt: days[0].startsAt, endsAt: days[1].endsAt, city: 'Lagos',
      pitches: [
        { _id: new Types.ObjectId(), location: new Types.ObjectId(), name: 'A', hirePerHour: null, hireTotal: null, status: 'APPROVED', decidedAt },
        { _id: new Types.ObjectId(), location: new Types.ObjectId(), name: 'B', hirePerHour: null, hireTotal: null, status: 'DECLINED', decidedAt, declineReason: 'Closed' },
      ],
      entry: { mode: 'FREE', amount: 0, closesAt: new Date('2027-03-05T00:00:00Z') }, prize: { type: 'OTHER', places: [], description: 'Trophy' },
      status: 'DRAFT', registeredTeams: [], createdAt: new Date(), updatedAt: new Date(),
    };
    const { insertedId } = await ctx.connection.collection('tournaments').insertOne(oldShape);
    const run = () =>
      execFileSync('npx', ['ts-node', '-r', 'tsconfig-paths/register', 'src/helpers/migrate-tournament-pitch-days'], {
        env: { ...process.env, MONGODB_URI: process.env.TEST_MONGODB_URI },
        encoding: 'utf8',
      });
    expect(run()).toMatch(/Remaining with bookings missing days: 0/);
    const once = await ctx.connection.collection('tournaments').findOne({ _id: insertedId });
    expect(once!.pitches.map((p: { days: Array<{ date: string; status: string; declineReason?: string }> }) => p.days.map((d) => [d.date, d.status, d.declineReason ?? null]))).toEqual([
      [['2027-03-06', 'APPROVED', null], ['2027-03-07', 'APPROVED', null]],
      [['2027-03-06', 'DECLINED', 'Closed'], ['2027-03-07', 'DECLINED', 'Closed']],
    ]);
    expect(run()).toMatch(/Tournaments with bookings missing days: 0/);
    const twice = await ctx.connection.collection('tournaments').findOne({ _id: insertedId });
    expect(twice).toEqual(once);
    step('old bookings copied per day with their status and reason; second run touches nothing');
  });
});
