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

  // A ₦40,000/hour pot session at the test pitch, 3-a-side, up to 9 players
  // (no number of teams), booked for tomorrow at noon, then joined by `players`.
  const potSession = async (captain: Player, players: Player[], tier = LOCATION_TIER.PAID) => {
    const location = tier === LOCATION_TIER.PAID ? pitchId : await freePitch();
    const start = (await ctx.agent.post('/i-one/sessions/start').set('Cookie', captain.cookie).send({ locationId: location }).expect(201)).body;
    const noonTomorrow = new Date(Date.now() + 24 * 60 * MIN);
    noonTomorrow.setUTCHours(11, 0, 0, 0);
    await ctx.agent
      .post(`/i-one/sessions/create/${start._id}`)
      .set('Cookie', captain.cookie)
      .send({ maxPlayers: 9, playersPerTeam: 3, timeDuration: 60, minsPerSet: 10, startTime: noonTomorrow.toISOString(), winningDecider: 'penalties' })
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
  // "I'm here", from beside the test pitches.
  const checkIn = (p: Player, sessionId: string) =>
    ctx.agent.post(`/i-one/sessions/${sessionId}/check-in`).set('Cookie', p.cookie).send({ location: { type: 'Point', coordinates: [3.3792, 6.5245] } }).expect(201);
  const teamsOf = (sessionId: string) => ctx.connection.collection('sets').find({ session: new Types.ObjectId(sessionId) }).sort({ name: 1 }).toArray();
  const pool = async (p: Player, sessionId: string) =>
    (await ctx.agent.get(`/i-one/wallet/session/${sessionId}/payment-status`).set('Cookie', p.cookie).expect(200)).body.pool;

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

  it('7 in a ₦40,000 pot: locks, shares ₦5,715, 6 pay, the captain covers the gap, 6 check in, 2 teams of 3 at kick-off', async () => {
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

    // The captain covers the gap: the pot is full, but teams wait for kick-off.
    await pay(captain, sessionId, 4_000_000 - 6 * 571_500);
    expect((await session(sessionId))?.paymentStatus).toBe('COMPLETED');
    expect((await pool(captain, sessionId)).noShowPolicy).toContain("isn't refunded");

    // 6 turn up: 5 tap "I'm here", deputy 1 ticks the 6th in. P7 never shows.
    for (const p of [captain, d1, d2, rest[0], rest[1]]) await checkIn(p, sessionId);
    await ctx.agent.put(`/i-one/sessions/${sessionId}/check-in/${rest[2].id}`).set('Cookie', d1.cookie).expect(ok);
    await ctx.agent.put(`/i-one/sessions/${sessionId}/check-in/${d1.id}`).set('Cookie', rest[0].cookie).expect(403); // a plain member can't
    const far = await ctx.agent.post(`/i-one/sessions/${sessionId}/check-in`).set('Cookie', rest[3].cookie).send({ location: { type: 'Point', coordinates: [3.3792, 6.54] } }).expect(400);
    expect(far.body.details).toMatchObject({ code: 'TOO_FAR', radiusMeters: 300 });
    const viewed = (await ctx.agent.get(`/i-one/sessions/${sessionId}`).set('Cookie', captain.cookie).expect(200)).body;
    expect(viewed.checkedIn).toEqual([captain, d1, d2, rest[0], rest[1], rest[2]].map((p) => p.id));
    expect(await teamsOf(sessionId)).toHaveLength(0); // before kick-off: no teams yet

    // Kick-off: teams from the 6 who checked in. P7 doesn't play.
    await lifecycle.makeTeams(kickOff);
    const teams = await teamsOf(sessionId);
    expect(teams.map((t) => t.players.length)).toEqual([3, 3]);
    expect(teams.flatMap((t) => t.players.map(String))).not.toContain(rest[3].id);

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

  it('a free session where nobody checks in (an old app) gets its teams at kick-off from everyone who joined', async () => {
    const [captain, ...others] = await registerAll(['Cap4', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7']);
    const sessionId = await potSession(captain, others, LOCATION_TIER.FREE);
    const kickOff = await kickOffIn(sessionId, 19);
    await lifecycle.lock(new Date());
    expect(await teamsOf(sessionId)).toHaveLength(0); // not at the lock any more
    await lifecycle.makeTeams(kickOff);
    expect((await teamsOf(sessionId)).map((t) => t.players.length)).toEqual([3, 3, 1]); // 7 at 3-a-side: 2 full teams and a short Team 3
  });

  it('late arrivals: the 7th starts a short Team 3, the 8th and 9th fill it', async () => {
    const players = await registerAll(['Cap5', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8', 'T9']);
    const [captain, d1] = players;
    const sessionId = await potSession(captain, players.slice(1), LOCATION_TIER.FREE);
    expect(await teamsOf(sessionId)).toHaveLength(0); // filling up no longer makes teams

    await kickOffIn(sessionId, -1); // kicked off a minute ago
    for (const p of players.slice(0, 6)) await checkIn(p, sessionId);
    expect((await teamsOf(sessionId)).map((t) => t.players.length)).toEqual([3, 3]); // the 6th check-in made 2 teams
    await checkIn(players[6], sessionId);
    expect((await teamsOf(sessionId)).map((t) => t.players.length)).toEqual([3, 3, 1]); // a new, short Team 3

    await checkIn(players[7], sessionId);
    await ctx.agent.put(`/i-one/sessions/${sessionId}/check-in/${players[8].id}`).set('Cookie', d1.cookie).expect(ok);
    const teams = await teamsOf(sessionId);
    expect(teams.map((t) => t.name)).toEqual(['Team 1', 'Team 2', 'Team 3']);
    expect(teams[2].players.map(String)).toEqual([players[6], players[7], players[8]].map((p) => p.id));
  });

  it("8 check in at 3-a-side: Team 3 has 2; when it's up, the captain lends it a Team 2 player for that game only", async () => {
    const players = await registerAll(['Cap6', 'U2', 'U3', 'U4', 'U5', 'U6', 'U7', 'U8']);
    const [captain] = players;
    const sessionId = await potSession(captain, players.slice(1), LOCATION_TIER.FREE);
    await kickOffIn(sessionId, -1);
    for (const p of players) await checkIn(p, sessionId);
    const [one, two, three] = await teamsOf(sessionId);
    expect([one, two, three].map((t) => t.players.length)).toEqual([3, 3, 2]);
    const cookieOf = (userId: unknown) => players.find((p) => p.id === String(userId))!.cookie;

    // Game 1: Team 1 v Team 2, a draw won by Team 1 on penalties. Team 3 is up next.
    const [game1] = (await ctx.agent.post(`/i-one/matches/matchup/${sessionId}`).set('Cookie', captain.cookie).expect(ok)).body;
    await ctx.agent.post(`/i-one/matches/start/${game1._id}`).set('Cookie', cookieOf(one.players[0])).expect(ok);
    const ended = (await ctx.agent.post(`/i-one/matches/end/${game1._id}`).set('Cookie', cookieOf(one.players[0])).send({ expectedScoreVersion: 0, penaltyWinner: 'teamOne' }).expect(ok)).body;
    const game2 = ended.next;
    expect(String(game2.teamTwo?._id ?? game2.teamTwo)).toBe(String(three._id));

    // A Team 2 player (their team isn't in game 2) is lent to Team 3.
    const lender = String(two.players[0]);
    const lendTo = (cookie: string[], userId: string) =>
      ctx.agent.put(`/i-one/matches/${game2._id}/lend`).set('Cookie', cookie).send({ userId, team: 'teamTwo' });
    await lendTo(cookieOf(two.players[1]), lender).expect(403); // a plain player can't
    const refused = await lendTo(captain.cookie, String(one.players[1])).expect(400); // Team 1 is playing
    expect(refused.body.details).toMatchObject({ code: 'PLAYER_IN_THIS_GAME' });
    const lent = (await lendTo(captain.cookie, lender).expect(ok)).body;
    expect(lent.short).toEqual({ teamOne: 0, teamTwo: 0 });
    expect(lent.lent).toEqual([expect.objectContaining({ userId: lender, team: 'teamTwo', from: String(two._id) })]);
    const full = await lendTo(captain.cookie, String(two.players[1])).expect(400);
    expect(full.body.details).toMatchObject({ code: 'TEAM_FULL' });

    // Teams themselves don't change: the loan is on this game only.
    expect((await teamsOf(sessionId)).map((t) => t.players.length)).toEqual([3, 3, 2]);
  });
});
