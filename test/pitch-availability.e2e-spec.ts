import { Types } from 'mongoose';
import Redis from 'ioredis';
import { LOCATION_TIER, PLAYER_POSITION } from '@app/common';
import { lagosDateKey, lagosMidnight } from '@app/common/utils/lagos-time';
import { authCookie, createE2eTestApp, E2eTestApp } from './helpers/e2e-app';

// The pitch availability calendar over real HTTP, on the test Mongo (replica
// set) and real Redis: busy times from sessions and tournament holds, cached,
// and every change at the pitch showing straight away (not after the 5-minute
// expiry).
jest.setTimeout(180_000);

const DAY = 24 * 60 * 60 * 1000;
const dateIn = (days: number) => lagosDateKey(new Date(Date.now() + days * DAY));
const at = (date: string, hhmm: string) => {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  return new Date(lagosMidnight(y, m, d).getTime() + (h * 60 + mi) * 60_000).toISOString();
};

describe('pitch availability (e2e)', () => {
  let ctx: E2eTestApp;
  let redis: Redis;

  beforeAll(async () => {
    ctx = await createE2eTestApp();
    redis = new Redis({ host: process.env.REDIS_HOST, port: Number(process.env.REDIS_PORT) });
  });
  afterAll(async () => {
    await redis?.quit();
    await ctx?.close();
  });

  let phoneSeq = Math.floor(Math.random() * 80_000_000);
  const register = async (name: string, isOwner: boolean) => {
    const suffix = new Types.ObjectId().toString();
    const body = {
      firstName: name, lastName: 'Test', nickname: `${name.toLowerCase()}_${suffix.slice(-6)}`,
      email: `${name.toLowerCase()}_${suffix}@example.com`, password: 'Password123!',
      phoneNumber: `080${String(10_000_000 + (phoneSeq++))}`, address: '1 Test Street', position: PLAYER_POSITION.GOALKEEPER,
      location: { type: 'Point', coordinates: [3.3792, 6.5244] }, height: 180,
      dateOfBirth: '1995-01-01T00:00:00.000Z', isOwner,
    };
    const reg = await ctx.agent.post('/i-one/user/register').send(body);
    if (reg.status !== 201) throw new Error(JSON.stringify(reg.body));
    const user = reg.body;
    const login = await ctx.agent.post('/i-one/auth/user/login').send({ email: body.email, password: body.password }).expect(201);
    await ctx.connection.collection('users').updateOne({ _id: new Types.ObjectId(user._id) }, { $set: { emailVerified: true, isOwner, ...(isOwner && { ownerOnboardingStatus: 'APPROVED' }) } });
    if (isOwner) {
      await ctx.connection.collection('verifications').insertOne({
        userId: new Types.ObjectId(user._id), status: 'APPROVED', idType: 'NIN', idNumber: '1', address: 'x',
        frontUrl: 'x', backUrl: 'x', locationPictures: [], createdAt: new Date(), updatedAt: new Date(),
      });
    }
    return { id: user._id as string, cookie: authCookie(login) };
  };

  const pitch = async (owner: { cookie: string[] }, name: string, lng: number) => {
    const res = await ctx.agent.post('/i-one/location/register').set('Cookie', owner.cookie).send({
      openingHour: '06:00', closingHour: '23:00', name, address: `${name} Road`, tier: LOCATION_TIER.FREE,
      pitchPhoto: 'https://example.test/p.jpg', location: { type: 'Point', coordinates: [lng, 6.45] },
    });
    expect(res.status).toBe(201);
    await ctx.connection.collection('locations').updateOne({ _id: new Types.ObjectId(res.body._id) }, { $set: { status: 'active' } });
    return res.body._id as string;
  };

  const bookSession = async (owner: { cookie: string[] }, locationId: string, date: string, hhmm: string) => {
    const start = await ctx.agent.post('/i-one/sessions/start').set('Cookie', owner.cookie).send({ locationId });
    expect(start.status).toBe(201);
    return ctx.agent.post(`/i-one/sessions/create/${start.body._id}`).set('Cookie', owner.cookie).send({
      setNumber: 2, playersPerTeam: 1, timeDuration: 60, minsPerSet: 10, startTime: at(date, hhmm), winningDecider: 'penalties',
    });
  };


  const calendar = (locationId: string, month: string) => ctx.agent.get(`/i-one/location/${locationId}/availability?month=${month}`);

  it('sessions and tournament holds, cached, and every change shows at once', async () => {
    const owner = await register('Owner', true);
    const organiser = await register('Emeka', false);
    const lakowe = await pitch(owner, 'Lakowe Turf', 3.6 + Math.random() / 10);
    // A day 20–40 days out (any month), well past "today".
    const date = dateIn(20 + Math.floor(Math.random() * 20));
    const month = date.slice(0, 7);

    // Guests can read it; nothing booked yet.
    const empty = (await calendar(lakowe, month).expect(200)).body;
    expect(empty).toEqual({ locationId: lakowe, month, timeZone: 'Africa/Lagos', openingHour: '06:00', closingHour: '23:00', busy: [] });

    // A session 10:00–11:00 → shows straight away (the empty month was cached).
    const booked = await bookSession(owner, lakowe, date, '10:00');
    expect(booked.status).toBe(201);
    const sessionId = booked.body._id ?? booked.body.session?._id;
    let busy = (await calendar(lakowe, month).expect(200)).body.busy;
    expect(busy).toEqual([{ start: at(date, '10:00'), end: at(date, '11:00'), kind: 'SESSION' }]);

    // Served from the cache: a planted value under the current key comes back.
    const version = (await redis.get(`pitch-availability-v:${lakowe}`)) ?? '0';
    const key = `pitch-availability:${lakowe}:${version}:${month}`;
    expect(await redis.ttl(key)).toBeGreaterThan(0);
    expect(await redis.ttl(key)).toBeLessThanOrEqual(300);
    const real = await redis.get(key);
    await redis.set(key, JSON.stringify({ ...JSON.parse(real!), busy: [], cachedMarker: true }), 'EX', 300);
    expect((await calendar(lakowe, month).expect(200)).body.cachedMarker).toBe(true);
    await redis.set(key, real!, 'EX', 300);

    // A tournament asking for the pitch 14:00–17:00 the same day → held while pending.
    const created = (await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie).send({
      name: 'Lakowe Cup', city: 'Lagos', format: 'KNOCKOUT', teamCount: 4, squadSize: 2, playersPerSide: 1,
      matchLengthMin: 20, changeoverMin: 5, days: [{ date, startTime: '14:00', mustFinishBy: '17:00' }], pitchIds: [lakowe],
      entry: { mode: 'FREE', amount: 0, closesAt: at(date, '06:00') }, prize: { type: 'OTHER', description: 'Trophy' },
    }).expect(201)).body;
    const submitted = (await ctx.agent.post(`/i-one/tournaments/${created._id}/submit`).set('Cookie', organiser.cookie).expect(201)).body;
    busy = (await calendar(lakowe, month).expect(200)).body.busy;
    expect(busy).toEqual([
      { start: at(date, '10:00'), end: at(date, '11:00'), kind: 'SESSION' },
      { start: at(date, '14:00'), end: at(date, '17:00'), kind: 'TOURNAMENT' },
    ]);

    // The owner declines → released.
    await ctx.agent.post(`/i-one/pitch-owner/tournament-bookings/${submitted.pitches[0].bookingId}/decline`).set('Cookie', owner.cookie).send({}).expect(201);
    busy = (await calendar(lakowe, month).expect(200)).body.busy;
    expect(busy.map((b: { kind: string }) => b.kind)).toEqual(['SESSION']);

    // The session is cancelled → the day is free.
    await ctx.agent.post(`/i-one/sessions/cancel/${sessionId}`).set('Cookie', owner.cookie).expect(201);
    expect((await calendar(lakowe, month).expect(200)).body.busy).toEqual([]);

    // New opening hours show at once.
    await ctx.agent.patch(`/i-one/location/${lakowe}/opening-hours`).set('Cookie', owner.cookie).send({ openingHour: '07:00', closingHour: '22:00' }).expect(200);
    expect((await calendar(lakowe, month).expect(200)).body).toMatchObject({ openingHour: '07:00', closingHour: '22:00' });

    // Bad month / unknown pitch.
    await calendar(lakowe, '2026-13').expect(400);
    await calendar(lakowe, '1999-01').expect(400);
    await calendar(new Types.ObjectId().toString(), month).expect(404);
  });
});
