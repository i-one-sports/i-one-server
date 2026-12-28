import { createHmac } from 'crypto';
import { Types } from 'mongoose';
import { LOCATION_PRICING_OPTION, LOCATION_TIER, PLAYER_POSITION } from '@app/common';
import { SessionLifecycleService } from '../src/sessions/session-lifecycle.service';
import { authCookie, createE2eTestApp, E2eTestApp, mockPaystackService } from './helpers/e2e-app';

// The session lock (20 min before kick-off), the share, deputies, the gap
// chain and teams from fewer than full — over real HTTP on the test Mongo
// (replica set), Paystack mocked, webhooks signed. The lifecycle job is
// called with a chosen "now"; sessions are moved in time by editing
// startTime, the way the clock would.
jest.setTimeout(180_000);

type Player = { id: string; cookie: string[] };
const MIN = 60_000;

describe('session lock, shares and deputies (e2e)', () => {
  let ctx: E2eTestApp;
  let lifecycle: SessionLifecycleService;
  let phoneSeq = Math.floor(Math.random() * 80_000_000);
  let owner: Player;
  let pitchId: string;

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
        userId: new Types.ObjectId(reg.body._id), status: 'APPROVED', idType: 'NIN', idNumber: '1', address: 'x', frontUrl: 'x', backUrl: 'x', locationPictures: [], createdAt: new Date(), updatedAt: new Date(),
      });
    }
    const login = await ctx.agent.post('/i-one/auth/user/login').send({ email: body.email, password: body.password }).expect(201);
    return { id: reg.body._id as string, cookie: authCookie(login) };
  };

  // One at a time: a burst of parallel sign-ups can drop a local connection.
  const registerAll = async (names: string[]) => {
    const players: Player[] = [];
    for (const name of names) players.push(await register(name));
    return players;
  };

  const webhook = (payload: object) => {
    const raw = JSON.stringify(payload);
    const signature = createHmac('sha512', process.env.PAYSTACK_SECRET_KEY ?? '').update(raw).digest('hex');
    return ctx.agent.post('/i-one/webhooks/paystack').set('x-paystack-signature', signature).set('Content-Type', 'application/json').send(raw);
  };
  const ok = (r: { status: number }) => expect([200, 201]).toContain(r.status);

  const sessions = () => ctx.connection.collection('sessions');
  const session = (id: string) => sessions().findOne({ _id: new Types.ObjectId(id) });
  const pushes = (sessionId: string, type: string) =>
    ctx.connection.collection('notificationoutbox').find({ type, 'payload.sessionId': sessionId }).toArray();
  const pushedTo = async (sessionId: string, type: string) => (await pushes(sessionId, type)).map((p) => String(p.targetUserId)).sort();

  // A ₦40,000/hour pot session at the test pitch, 3-a-side, up to 3 teams
  // (max 9), booked for tomorrow at noon, then joined by `players`.
  const potSession = async (captain: Player, players: Player[], tier = LOCATION_TIER.PAID) => {
    const location = tier === LOCATION_TIER.PAID ? pitchId : await freePitch();
    const start = (await ctx.agent.post('/i-one/sessions/start').set('Cookie', captain.cookie).send({ locationId: location }).expect(201)).body;
    const noonTomorrow = new Date(Date.now() + 24 * 60 * MIN);
    noonTomorrow.setUTCHours(11, 0, 0, 0);
    await ctx.agent
      .post(`/i-one/sessions/create/${start._id}`)
      .set('Cookie', captain.cookie)
      .send({ setNumber: 3, playersPerTeam: 3, timeDuration: 60, minsPerSet: 10, startTime: noonTomorrow.toISOString(), winningDecider: 'penalties' })
      .expect(201);
    for (const p of players) await ctx.agent.post(`/i-one/sessions/join/${start._id}`).set('Cookie', p.cookie).expect(201);
    return start._id as string;
  };

  // Moves kick-off to `minutes` from now (negative: already kicked off).
  const kickOffIn = async (sessionId: string, minutes: number) => {
    const startTime = new Date(Date.now() + minutes * MIN);
    await sessions().updateOne({ _id: new Types.ObjectId(sessionId) }, { $set: { startTime, stopTime: new Date(startTime.getTime() + 60 * MIN) } });
    return startTime;
  };

  // Pays `amount` (kobo, base) into the pot: checkout, then Paystack's webhook.
  const pay = async (p: Player, sessionId: string, amount: number) => {
    const checkout = (await ctx.agent.post(`/i-one/wallet/session/${sessionId}/pay`).set('Cookie', p.cookie).send({ amount }).expect(201)).body;
    // Paystack sends back the metadata the checkout gave it.
    const call = mockPaystackService.initializeTransaction.mock.calls.find((c) => c[2] === checkout.reference);
    await webhook({
      event: 'charge.success',
      data: { reference: checkout.reference, amount: checkout.amount, fees: 1_000, status: 'success', channel: 'card', metadata: call?.[3] },
    }).expect(ok);
  };
  const pool = async (p: Player, sessionId: string) =>
    (await ctx.agent.get(`/i-one/wallet/session/${sessionId}/payment-status`).set('Cookie', p.cookie).expect(200)).body.pool;

  const waitFor = async <T>(read: () => Promise<T>, done: (v: T) => boolean, what: string): Promise<T> => {
    for (let i = 0; i < 50; i++) {
      const v = await read();
      if (done(v)) return v;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`timed out waiting for ${what}`);
  };

  let freePitchId: string | null = null;
  const freePitch = async () => {
    if (freePitchId) return freePitchId;
    freePitchId = (await ctx.agent
      .post('/i-one/location/register')
      .set('Cookie', owner.cookie)
      .send({
        openingHour: '06:00', closingHour: '23:00', name: 'Free Pitch', address: '3 Test Road', tier: LOCATION_TIER.FREE,
        pitchPhoto: 'https://example.test/pitch.jpg', location: { type: 'Point', coordinates: [3.3793, 6.5245] },
      })
      .expect(201)).body._id;
    return freePitchId as string;
  };

  beforeAll(async () => {
    ctx = await createE2eTestApp();
    lifecycle = ctx.app.get(SessionLifecycleService);
    owner = await register('Owner', true);
    await ctx.agent.get('/i-one/wallet/balance').set('Cookie', owner.cookie).expect(200); // the wallet the pitch's takings go to
    pitchId = (await ctx.agent
      .post('/i-one/location/register')
      .set('Cookie', owner.cookie)
      .send({
        openingHour: '06:00', closingHour: '23:00', name: 'Lock Arena', address: '2 Test Road', tier: LOCATION_TIER.PAID,
        pricingOption: LOCATION_PRICING_OPTION.HOURLY, pricePerHour: 4_000_000,
        pitchPhoto: 'https://example.test/pitch.jpg', location: { type: 'Point', coordinates: [3.3792, 6.5244] },
      })
      .expect(201)).body._id;
  });
  afterAll(async () => {
    await ctx?.close();
  });

  it('7 in a ₦40,000 pot: locks, shares ₦5,715, 6 pay, the captain covers the gap, 2 teams of 3 + 1 on the bench', async () => {
    const [captain, d1, d2, ...rest] = await registerAll(['Cap', 'Dep1', 'Dep2', 'P4', 'P5', 'P6', 'P7']);
    const sessionId = await potSession(captain, [d1, d2, ...rest]);
    expect((await session(sessionId))?.paymentStatus).toBe('NOT_INITIATED'); // 7 of 9: the pot hasn't opened

    // Deputies come with the session; it isn't locked yet.
    const view = (await ctx.agent.get(`/i-one/sessions/${sessionId}`).set('Cookie', captain.cookie).expect(200)).body;
    expect(view).toMatchObject({ locked: false, deputies: [d1.id, d2.id] });

    // 19 min to kick-off: locked. A late player can't join.
    const kickOff = await kickOffIn(sessionId, 19);
    const late = await register('Late');
    const refused = await ctx.agent.post(`/i-one/sessions/join/${sessionId}`).set('Cookie', late.cookie).expect(400);
    expect(refused.body.details).toMatchObject({ code: 'SESSION_LOCKED' });

    await lifecycle.lock(new Date());
    await lifecycle.lock(new Date()); // again: nothing more
    expect((await session(sessionId))?.paymentStatus).toBe('PENDING'); // the pot opened
    const shares = await pushes(sessionId, 'SESSION_LOCKED_SHARE');
    expect(shares).toHaveLength(7);
    expect(shares[0]).toMatchObject({ title: 'Your share is ₦5,715', payload: expect.objectContaining({ share: 571_500 }) });
    expect((await pool(captain, sessionId)).share).toBe(571_500);

    // Everyone but the captain pays their share: ₦5,710 short.
    for (const p of [d1, d2, ...rest]) await pay(p, sessionId, 571_500);
    expect((await pool(captain, sessionId)).remaining).toBe(4_000_000 - 6 * 571_500);

    // Before T−5 nobody is asked; at T−5 the captain; at T deputy 1.
    await lifecycle.chaseGap(new Date(kickOff.getTime() - 6 * MIN));
    expect(await pushedTo(sessionId, 'SESSION_GAP_CAPTAIN')).toEqual([]);
    await lifecycle.chaseGap(new Date(kickOff.getTime() - 5 * MIN));
    const captainAsk = await pushes(sessionId, 'SESSION_GAP_CAPTAIN');
    expect(captainAsk.map((p) => String(p.targetUserId))).toEqual([captain.id]);
    expect(captainAsk[0].body).toContain('₦5,710 short');
    await lifecycle.chaseGap(new Date(kickOff.getTime()));
    expect(await pushedTo(sessionId, 'SESSION_GAP_DEPUTY')).toEqual([d1.id]);

    // A deputy shares game-day jobs (broadcast) but can't cancel; the 4th player can't broadcast.
    await ctx.agent.post(`/i-one/sessions/notify/${sessionId}`).set('Cookie', d1.cookie).send({ title: 'Bibs', body: 'Bring white and dark' }).expect(ok);
    await ctx.agent.post(`/i-one/sessions/cancel/${sessionId}`).set('Cookie', d2.cookie).expect(403);
    await ctx.agent.post(`/i-one/sessions/notify/${sessionId}`).set('Cookie', rest[0].cookie).send({ title: 'x', body: 'y' }).expect(403);

    // The captain covers the gap: the pot is full and the teams are made.
    await pay(captain, sessionId, 4_000_000 - 6 * 571_500);
    expect((await session(sessionId))?.paymentStatus).toBe('COMPLETED');
    const teams = await waitFor(
      () => ctx.connection.collection('sets').find({ session: new Types.ObjectId(sessionId) }).toArray(),
      (t) => t.length > 0,
      'teams',
    );
    expect(teams.map((t) => t.players.length)).toEqual([3, 3]);
    const inTeams = new Set(teams.flatMap((t) => t.players.map(String)));
    const bench = [captain, d1, d2, ...rest].filter((p) => !inTeams.has(p.id));
    expect(bench.map((p) => p.id)).toEqual([rest[3].id]); // the last to join sits out

    // Once full, nobody else is asked.
    await lifecycle.chaseGap(new Date(kickOff.getTime() + 5 * MIN));
    expect(await pushedTo(sessionId, 'SESSION_GAP_DEPUTY')).toEqual([d1.id]);
  });

  it('nobody covers the gap: deputy 2 is asked at T+5, and at T+10 it is cancelled and everyone refunded', async () => {
    const [captain, d1, d2, ...rest] = await registerAll(['Cap2', 'Dep1b', 'Dep2b', 'Q4', 'Q5', 'Q6']);
    const sessionId = await potSession(captain, [d1, d2, ...rest]);
    const kickOff = await kickOffIn(sessionId, 19);
    await lifecycle.lock(new Date());
    const share = (await pool(captain, sessionId)).share;
    expect(share).toBe(666_700); // ₦40,000 ÷ 6 = ₦6,667
    for (const p of [d1, d2, ...rest]) await pay(p, sessionId, share);

    await lifecycle.chaseGap(new Date(kickOff.getTime() + 5 * MIN));
    expect(await pushedTo(sessionId, 'SESSION_GAP_DEPUTY')).toEqual([d1.id, d2.id].sort());

    mockPaystackService.refundTransaction.mockClear();
    await lifecycle.autoCancel(new Date(kickOff.getTime() + 11 * MIN));
    expect(await session(sessionId)).toMatchObject({ status: 'CANCELLED', cancelReason: 'NOT_READY' });
    expect(mockPaystackService.refundTransaction).toHaveBeenCalledTimes(5); // every payer
  });

  it('too few for two teams at the lock (5 at 3-a-side): cancelled with NOT_ENOUGH_PLAYERS', async () => {
    const [captain, ...others] = await registerAll(['Cap3', 'R2', 'R3', 'R4', 'R5']);
    const sessionId = await potSession(captain, others);
    await kickOffIn(sessionId, 19);
    await lifecycle.lock(new Date());
    expect(await session(sessionId)).toMatchObject({ status: 'CANCELLED', cancelReason: 'NOT_ENOUGH_PLAYERS' });
    expect(await pushedTo(sessionId, 'SESSION_AUTO_CANCELLED')).toHaveLength(5);
  });

  it('a free session not full at the lock gets its teams from whoever is in', async () => {
    const [captain, ...others] = await registerAll(['Cap4', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7']);
    const sessionId = await potSession(captain, others, LOCATION_TIER.FREE);
    await kickOffIn(sessionId, 19);
    await lifecycle.lock(new Date());
    const teams = await waitFor(
      () => ctx.connection.collection('sets').find({ session: new Types.ObjectId(sessionId) }).toArray(),
      (t) => t.length > 0,
      'teams',
    );
    expect(teams.map((t) => t.players.length)).toEqual([3, 3]); // 7 at 3-a-side: 2 teams, 1 on the bench
  });
});
