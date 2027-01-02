import { Types } from 'mongoose';
import Redis from 'ioredis';
import { LOCATION_TIER, PLAYER_POSITION } from '@app/common';
import { lagosDateKey, lagosMidnight } from '@app/common/utils/lagos-time';
import { authCookie, createE2eTestApp, E2eTestApp } from './helpers/e2e-app';

// Tournaments over real HTTP, on the test Mongo (a single-node replica set —
// booking uses transactions) and real Redis (live updates). Run with
// `npm run test:e2e:infra:up && npm run test:e2e`. External services are
// mocked by createE2eTestApp; no real credentials are used.
//
// Covers what unit tests can't: concurrent bookings (one winner), concurrent
// approvals (opens once), SSE events, visibility, notifications, city rules.
jest.setTimeout(180_000);

const DAY = 24 * 60 * 60 * 1000;
const dateIn = (days: number) => lagosDateKey(new Date(Date.now() + days * DAY));
// Lagos wall clock on that date → ISO instant.
const at = (date: string, hhmm: string) => {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  return new Date(lagosMidnight(y, m, d).getTime() + (h * 60 + mi) * 60_000).toISOString();
};

describe('tournaments (e2e)', () => {
  let ctx: E2eTestApp;
  let sub: Redis;
  const events: Array<{ tournamentId: string; event: string; status: string; snapshot: { status: string; name: string } }> = [];
  // Names each stage of the flow, so a failure's stack points at a readable step.
  const step = (label: string) => label;

  beforeAll(async () => {
    ctx = await createE2eTestApp();
    sub = new Redis({ host: process.env.REDIS_HOST, port: Number(process.env.REDIS_PORT) });
    await sub.subscribe('app:tournament-updates');
    sub.on('message', (_c, m) => events.push(JSON.parse(m)));
  });

  afterAll(async () => {
    await sub?.quit();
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

  const tournamentBody = (pitchIds: string[], date: string) => ({
    name: 'Lekki Super Cup', city: 'Lagos', format: 'KNOCKOUT', teamCount: 8, squadSize: 7, playersPerSide: 5,
    matchLengthMin: 30, changeoverMin: 10,
    days: [{ date, startTime: '14:00', mustFinishBy: '17:00' }],
    pitchIds,
    entry: { mode: 'PER_TEAM', amount: 1_400_000, closesAt: at(date, '09:00') },
    prize: { type: 'TOP_THREE', places: [{ place: 1, amount: 150_000_000 }, { place: 2, amount: 100_000_000 }, { place: 3, amount: 50_000_000 }] },
  });

  it('create → submit → approve/decline → open → edit → cancel, with clashes, races, SSE and notifications', async () => {
    const ownerA = await register('Owner', true);
    const ownerB = await register('Tiger', true);
    const organiser = await register('Emeka', false);
    const lakowe = await pitch(ownerA, 'Lakowe Turf', 3.6);
    const tiger = await pitch(ownerB, 'Tiger Sports', 3.62);

    // Price: owner-only, optional, can be cleared.
    await ctx.agent.patch(`/i-one/location/${lakowe}/tournament-pricing`).set('Cookie', ownerB.cookie)
      .send({ tournamentHirePerHour: 800_000 }).expect((r) => expect([401, 403]).toContain(r.status));
    await ctx.agent.patch(`/i-one/location/${lakowe}/tournament-pricing`).set('Cookie', ownerA.cookie).send({ tournamentHirePerHour: 50 }).expect(400);
    for (const [owner, id] of [[ownerA, lakowe], [ownerB, tiger]] as const) {
      const res = await ctx.agent.patch(`/i-one/location/${id}/tournament-pricing`).set('Cookie', owner.cookie).send({ tournamentHirePerHour: 800_000 }).expect(200);
      expect(res.body).toMatchObject({ tournamentHirePerHour: 800_000 });
    }
    // City: owner-only, from the list. Only Lakowe gets one — Tiger stays without.
    await ctx.agent.patch(`/i-one/location/${lakowe}/city`).set('Cookie', ownerB.cookie).send({ city: 'Lagos' }).expect((res) => expect([401, 403]).toContain(res.status));
    await ctx.agent.patch(`/i-one/location/${lakowe}/city`).set('Cookie', ownerA.cookie).send({ city: 'Lagoss' }).expect(400);
    await ctx.agent.patch(`/i-one/location/${lakowe}/city`).set('Cookie', ownerA.cookie).send({ city: 'Lagos' }).expect(200);
    step('pitch price and city: owner-only, validated; neither is required to be picked');

    const date = dateIn(10);
    const est = (await ctx.agent.post('/i-one/tournaments/estimate').set('Cookie', organiser.cookie).send({
      format: 'KNOCKOUT', teamCount: 8, matchLengthMin: 30, changeoverMin: 10, days: [{ date, startTime: '14:00', mustFinishBy: '17:00' }],
    }).expect(201)).body;
    expect(est).toMatchObject({ minPitches: 2, totalMatches: 7 });
    expect(est.options[1].finishAt).toBe(at(date, '16:40'));
    step('estimate: 2 pitches, finish 4:40 PM');

    // One pitch can't finish in time → submit refused.
    const solo = (await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie).send(tournamentBody([lakowe], date)).expect(201)).body;
    await ctx.agent.post(`/i-one/tournaments/${solo._id}/submit`).set('Cookie', organiser.cookie).expect(400)
      .expect((r) => expect(JSON.stringify(r.body)).toMatch(/at least 2 pitches/));
    step('submit refused when the pitches can\'t finish in time');

    const created = (await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie).send(tournamentBody([lakowe, tiger], date)).expect(201)).body;
    expect(created).toMatchObject({ status: 'DRAFT', pitchHireTotal: 4_800_000, isOrganiser: true });
    expect(created.pitches.map((p: { hireTotal: number }) => p.hireTotal)).toEqual([2_400_000, 2_400_000]);
    await ctx.agent.get(`/i-one/tournaments/${created._id}`).expect(404);
    await ctx.agent.get(`/i-one/tournaments/${created._id}`).set('Cookie', ownerA.cookie).expect(404);
    step('draft: ₦48,000 hire shown (2 × 3 h × ₦8,000), hidden from guests and others');

    // Draft holds nothing: a session can still take the slot… then blocks submit.
    const early = await bookSession(ownerA, lakowe, date, '15:00');
    expect(early.status).toBe(201);
    await ctx.agent.post(`/i-one/tournaments/${created._id}/submit`).set('Cookie', organiser.cookie).expect(409)
      .expect((r) => expect(JSON.stringify(r.body)).toMatch(/already has a session/));
    await ctx.connection.collection('sessions').updateOne({ _id: new Types.ObjectId(early.body._id) }, { $set: { status: 'CANCELLED' } });
    step('submit refused over an existing session; a cancelled one no longer blocks');

    events.length = 0;
    const submitted = (await ctx.agent.post(`/i-one/tournaments/${created._id}/submit`).set('Cookie', organiser.cookie).expect(201)).body;
    expect(submitted.status).toBe('PENDING_PITCH_APPROVAL');
    const blocked = await bookSession(ownerA, lakowe, date, '16:00');
    expect(blocked.status).toBe(409);
    expect(JSON.stringify(blocked.body)).toMatch(/booked for a tournament/);
    expect((await bookSession(ownerA, lakowe, date, '18:00')).status).toBe(201);
    step('after submit: sessions inside the window refused (409), outside it fine');

    const outbox = await ctx.connection.collection('notificationoutbox').find({ type: 'TOURNAMENT_BOOKING_REQUEST' }).toArray();
    expect(outbox.map((o) => o.targetUserId.toString()).sort()).toEqual([ownerA.id, ownerB.id].sort());
    step('both owners got a booking request in the outbox');

    // Owners see their requests; a stranger can't decide them.
    const aList = (await ctx.agent.get('/i-one/pitch-owner/tournament-bookings?status=PENDING').set('Cookie', ownerA.cookie).expect(200)).body;
    expect(aList).toHaveLength(1);
    const bookingA = aList[0].bookingId;
    const bookingB = (await ctx.agent.get('/i-one/pitch-owner/tournament-bookings').set('Cookie', ownerB.cookie).expect(200)).body[0].bookingId;
    await ctx.agent.post(`/i-one/pitch-owner/tournament-bookings/${bookingA}/approve`).set('Cookie', ownerB.cookie).expect(403);
    await ctx.agent.post(`/i-one/pitch-owner/tournament-bookings/${bookingA}/approve`).set('Cookie', organiser.cookie).expect(403);
    step('owner sees own requests; others get 403');

    // Decline all → still waiting (Lakowe's hold stays), Tiger freed, and one
    // pitch isn't enough time; the organiser withdraws to swap the pitch.
    const declined = (await ctx.agent.post(`/i-one/pitch-owner/tournament-bookings/${bookingB}/decline`).set('Cookie', ownerB.cookie).send({ reason: 'Maintenance' }).expect(201)).body;
    expect(declined).toMatchObject({ status: 'DECLINED', tournamentStatus: 'PENDING_PITCH_APPROVAL' });
    expect(declined.days.map((d: { status: string; declineReason: string }) => [d.status, d.declineReason])).toEqual([['DECLINED', 'Maintenance']]);
    const afterDecline = (await ctx.agent.get(`/i-one/tournaments/${created._id}`).set('Cookie', organiser.cookie).expect(200)).body;
    expect(afterDecline.status).toBe('PENDING_PITCH_APPROVAL');
    expect(afterDecline.pitches.map((p: { status: string }) => p.status)).toEqual(['PENDING', 'DECLINED']);
    expect(afterDecline.approval).toEqual({ pendingDays: 1, suggestedDays: 0, declinedDays: 1, fits: false });
    expect((await bookSession(ownerB, tiger, date, '15:00')).status).toBe(201); // Tiger is free again
    await ctx.agent.post(`/i-one/pitch-owner/tournament-bookings/${bookingB}/approve`).set('Cookie', ownerB.cookie).expect(409);
    await ctx.agent.post(`/i-one/tournaments/${created._id}/withdraw`).set('Cookie', ownerA.cookie).expect(403);
    const withdrawn = (await ctx.agent.post(`/i-one/tournaments/${created._id}/withdraw`).set('Cookie', organiser.cookie).expect(201)).body;
    expect(withdrawn).toMatchObject({ status: 'DRAFT', approval: null });
    await ctx.agent.post(`/i-one/tournaments/${created._id}/submit`).set('Cookie', organiser.cookie).expect(400);
    step('decline → still waiting, Tiger freed, "not enough pitch time"; can\'t approve after; withdraw → DRAFT; resubmit needs the pitch swapped');

    // Swap Tiger for a new pitch the organiser… doesn't own; use a third owner.
    const ownerC = await register('Ajah', true);
    const ajah = await pitch(ownerC, 'Ajah Arena', 3.65);
    // Ajah: no price and no city set — still pickable, like a session pitch.
    const swapped = (await ctx.agent.patch(`/i-one/tournaments/${created._id}`).set('Cookie', organiser.cookie).send({ pitchIds: [lakowe, ajah] }).expect(200)).body;
    expect(swapped.pitches[1]).toMatchObject({ name: 'Ajah Arena', hirePerHour: null, hireTotal: null, status: 'PENDING' });
    expect(swapped).toMatchObject({ pitchHireTotal: 2_400_000, pitchHireComplete: false });
    await ctx.agent.post(`/i-one/tournaments/${created._id}/submit`).set('Cookie', organiser.cookie).expect(201);
    const bookingC = (await ctx.agent.get('/i-one/pitch-owner/tournament-bookings').set('Cookie', ownerC.cookie).expect(200)).body[0].bookingId;

    // Both owners approve at the same moment → exactly one OPEN transition.
    events.length = 0;
    const [ra, rc] = await Promise.all([
      ctx.agent.post(`/i-one/pitch-owner/tournament-bookings/${bookingA}/approve`).set('Cookie', ownerA.cookie),
      ctx.agent.post(`/i-one/pitch-owner/tournament-bookings/${bookingC}/approve`).set('Cookie', ownerC.cookie),
    ]);
    expect([ra.status, rc.status]).toEqual([201, 201]);
    const open = (await ctx.agent.get(`/i-one/tournaments/${created._id}`).expect(200)).body;
    expect(open.status).toBe('OPEN');
    expect(open.organizer).toBeUndefined();
    await new Promise((r) => setTimeout(r, 300));
    const opened = events.filter((e) => e.tournamentId === created._id && e.event === 'status.changed' && e.status === 'OPEN');
    expect(opened).toHaveLength(1);
    expect(opened[0].snapshot.status).toBe('OPEN');
    step('two approvals at once → OPEN exactly once, one status.changed SSE event with the snapshot; guest sees it, no organiser');

    const list = (await ctx.agent.get('/i-one/tournaments?q=lakowe').expect(200)).body;
    expect(list.tournaments.map((t: { _id: string }) => t._id)).toEqual([created._id]);
    expect(list.tournaments[0].city).toBe('Lagos');
    expect((await ctx.agent.get('/i-one/tournaments?city=Lagos').expect(200)).body.tournaments).toHaveLength(1);
    expect((await ctx.agent.get('/i-one/tournaments?city=Abuja').expect(200)).body.tournaments).toHaveLength(0);
    await ctx.agent.get('/i-one/tournaments?city=Mars').expect(400);
    // A pitch that knows it's in Abuja can't be in a Lagos tournament.
    const abujaPitch = await pitch(ownerC, 'Wuse Arena', 7.48);
    await ctx.agent.patch(`/i-one/location/${abujaPitch}/city`).set('Cookie', ownerC.cookie).send({ city: 'Abuja' }).expect(200);
    await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie).send(tournamentBody([lakowe, abujaPitch], dateIn(50))).expect(400)
      .expect((res) => expect(JSON.stringify(res.body)).toMatch(/Wuse Arena is in Abuja, not Lagos/));
    await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie).send({ ...tournamentBody([abujaPitch], dateIn(50)), city: 'Abuja' }).expect(201);
    step('by city: organiser picks the city; list ?city=Lagos / Abuja; bad city 400; a pitch in another city refused');

    // A pitch with no owner has nobody to ask: approved at once.
    const ownerless = new Types.ObjectId();
    await ctx.connection.collection('locations').insertOne({
      _id: ownerless, name: 'Community Field', nameLower: 'community field', address: 'Ikota, Lagos', tier: 'free', status: 'active',
      openingHour: '06:00', closingHour: '23:00', location: { type: 'Point', coordinates: [3.55, 6.44] },
    });
    const solo2 = (await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie)
      .send({ ...tournamentBody([ownerless.toString()], dateIn(60)), teamCount: 4 }).expect(201)).body;
    expect(solo2.pitches[0]).toMatchObject({ status: 'APPROVED', hireTotal: null });
    const solo2Open = (await ctx.agent.post(`/i-one/tournaments/${solo2._id}/submit`).set('Cookie', organiser.cookie).expect(201)).body;
    expect(solo2Open.status).toBe('OPEN');
    step('ownerless pitch: approved automatically, submit goes straight to OPEN');

    // After submit only name/description/prize change.
    await ctx.agent.patch(`/i-one/tournaments/${created._id}`).set('Cookie', organiser.cookie).send({ teamCount: 16 }).expect(400);
    events.length = 0;
    await ctx.agent.patch(`/i-one/tournaments/${created._id}`).set('Cookie', organiser.cookie)
      .send({ name: 'Lekki Super Cup 2', prize: { type: 'OTHER', description: 'Trophy and jerseys' } }).expect(200);
    await ctx.agent.patch(`/i-one/tournaments/${created._id}`).set('Cookie', ownerA.cookie).send({ name: 'x' }).expect(403);
    await new Promise((r) => setTimeout(r, 300));
    expect(events.find((e) => e.event === 'details.updated')?.snapshot.name).toBe('Lekki Super Cup 2');
    // Fix #6: the organiser's rules, editable after submit too.
    await ctx.agent.patch(`/i-one/tournaments/${created._id}`).set('Cookie', organiser.cookie).send({ rules: '  Rolling subs. 2 yellows = 1 match ban.  ' }).expect(200);
    expect((await ctx.agent.get(`/i-one/tournaments/${created._id}`).expect(200)).body.rules).toBe('Rolling subs. 2 yellows = 1 match ban.');
    await ctx.agent.patch(`/i-one/tournaments/${created._id}`).set('Cookie', organiser.cookie).send({ rules: 'x'.repeat(5001) }).expect(400);
    step('after OPEN: format locked, name/prize/rules editable (details.updated), only by organiser');

    // Race: tournament submit vs session booking for the same slot, 5 rounds.
    let tournamentWins = 0;
    let sessionWins = 0;
    for (let round = 0; round < 5; round++) {
      const raceDate = dateIn(20 + round);
      const t = (await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie).send({ ...tournamentBody([tiger, ajah], raceDate), name: `Race ${round}` }).expect(201)).body;
      const start = await ctx.agent.post('/i-one/sessions/start').set('Cookie', ownerB.cookie).send({ locationId: tiger });
      const [sub1, ses] = await Promise.all([
        ctx.agent.post(`/i-one/tournaments/${t._id}/submit`).set('Cookie', organiser.cookie),
        ctx.agent.post(`/i-one/sessions/create/${start.body._id}`).set('Cookie', ownerB.cookie).send({
          setNumber: 2, playersPerTeam: 1, timeDuration: 60, minsPerSet: 10, startTime: at(raceDate, '15:00'), winningDecider: 'penalties',
        }),
      ]);
      const winners = [sub1.status === 201, ses.status === 201].filter(Boolean).length;
      expect(winners).toBe(1);
      expect([sub1.status, ses.status].sort()).toEqual([201, 409]);
      if (sub1.status === 201) tournamentWins++;
      else sessionWins++;
    }
    step(`race ×5: exactly one winner each time (tournament ${tournamentWins}, session ${sessionWins}), loser 409`);

    // Cancel releases the slot.
    await ctx.agent.post(`/i-one/tournaments/${created._id}/cancel`).set('Cookie', ownerA.cookie).send({}).expect(403);
    const cancelled = (await ctx.agent.post(`/i-one/tournaments/${created._id}/cancel`).set('Cookie', organiser.cookie).send({ reason: 'Rain' }).expect(201)).body;
    expect(cancelled).toMatchObject({ status: 'CANCELLED', cancelledReason: 'Rain' });
    expect((await bookSession(ownerA, lakowe, date, '15:00')).status).toBe(201);
    await ctx.agent.post(`/i-one/tournaments/${created._id}/cancel`).set('Cookie', organiser.cookie).send({}).expect(400);
    step('cancel: organiser only, releases the slot, can\'t cancel twice');

    // Batched clash check at full size: 16 pitches × 14 days in one submit.
    const many: string[] = [];
    for (let i = 0; i < 16; i++) many.push(await pitch(ownerA, `Bulk ${i}`, 4 + i * 0.01));
    const bulkDays = Array.from({ length: 14 }, (_, d) => ({ date: dateIn(100 + d * 2), startTime: '08:00', mustFinishBy: '22:00' }));
    const lastDay = bulkDays[13];
    const blocker = await bookSession(ownerA, many[15], lastDay.date, '15:00');
    expect(blocker.status).toBe(201);
    const bulkBody = { ...tournamentBody(many, bulkDays[0].date), name: 'Bulk Cup', days: bulkDays,
      entry: { mode: 'PER_TEAM', amount: 1_400_000, closesAt: at(dateIn(98), '09:00') } };
    const bulk = (await ctx.agent.post('/i-one/tournaments').set('Cookie', ownerA.cookie).send(bulkBody).expect(201)).body;
    await ctx.agent.post(`/i-one/tournaments/${bulk._id}/submit`).set('Cookie', ownerA.cookie).expect(409)
      .expect((res) => expect(JSON.stringify(res.body)).toContain(`Bulk 15 already has a session booked on ${lastDay.date}`));
    await ctx.connection.collection('sessions').updateOne({ _id: new Types.ObjectId(blocker.body._id) }, { $set: { status: 'CANCELLED' } });
    const t0 = Date.now();
    const bulkOpen = (await ctx.agent.post(`/i-one/tournaments/${bulk._id}/submit`).set('Cookie', ownerA.cookie).expect(201)).body;
    const submitMs = Date.now() - t0;
    expect(bulkOpen.status).toBe('OPEN'); // all the organiser's own pitches
    // Another tournament on one of those pitches, on one of those days → named clash.
    const rival = (await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie)
      .send({ ...tournamentBody([many[0]], bulkDays[5].date), name: 'Rival Cup', teamCount: 4, entry: { mode: 'FREE', amount: 0, closesAt: at(dateIn(98), '09:00') } }).expect(201)).body;
    await ctx.agent.post(`/i-one/tournaments/${rival._id}/submit`).set('Cookie', organiser.cookie).expect(409)
      .expect((res) => expect(JSON.stringify(res.body)).toContain(`Bulk 0 is held for another tournament (Bulk Cup) on ${bulkDays[5].date}`));
    step(`batched submit, 16 pitches × 14 days: clash on the last pitch/day caught and named; clean submit ${submitMs} ms; other-tournament clash named`);

    // Guest stream opens for a listed tournament, not for a draft.
    const draft = (await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie).send(tournamentBody([lakowe], dateIn(40))).expect(201)).body;
    // Raw HTTP: collect whatever arrives in 1.5 s (a stream never ends by itself).
    const read = async (path: string, cookie?: string[]) => {
      const http = await import('http');
      const server = ctx.httpServer.listening ? ctx.httpServer : ctx.httpServer.listen(0);
      const port = (server.address() as { port: number }).port;
      return new Promise<string>((resolve) => {
        let d = '';
        const req = http.get({ port, path, headers: cookie ? { Cookie: cookie.join('; ') } : {} }, (res) => {
          d += `HTTP ${res.statusCode}\n`;
          res.on('data', (c: Buffer) => (d += c.toString()));
          res.on('end', () => resolve(d));
        });
        setTimeout(() => { req.destroy(); resolve(d); }, 1500);
      });
    };
    const guestDraft = await read(`/i-one/tournaments/${draft._id}/stream`);
    expect(guestDraft).toMatch(/Tournament not found/);
    expect(guestDraft).not.toMatch(/Lekki|snapshot|connected/);
    const organiserDraft = await read(`/i-one/tournaments/${draft._id}/stream`, organiser.cookie);
    expect(organiserDraft).toMatch(/connected/);
    step('draft stream: guest gets only a not-found error event, organiser connects');
  });
});
