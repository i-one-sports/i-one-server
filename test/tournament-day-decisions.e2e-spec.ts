import { Types } from 'mongoose';
import { LOCATION_TIER, PLAYER_POSITION } from '@app/common';
import { lagosDateKey, lagosMidnight } from '@app/common/utils/lagos-time';
import { authCookie, createE2eTestApp, E2eTestApp } from './helpers/e2e-app';

// Per-day approvals over real HTTP on the test Mongo (replica set): owners
// approve, decline or suggest other hours for each day; the organiser
// answers suggestions, asks another pitch, or withdraws; entries open once
// nothing is waiting and every match fits.
jest.setTimeout(300_000);

const DAY = 24 * 60 * 60 * 1000;
const at = (date: string, hhmm: string) => {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  return new Date(lagosMidnight(y, m, d).getTime() + (h * 60 + mi) * 60_000).toISOString();
};
const step = (msg: string) => process.stdout.write(`  ✓ ${msg}\n`);

type Player = { id: string; cookie: string[] };

describe('tournament day decisions (e2e)', () => {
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
    name: 'Lekki Cup', city: 'Lagos', format: 'KNOCKOUT', teamCount: 4, squadSize: 2, playersPerSide: 1,
    matchLengthMin: 30, changeoverMin: 10, pitches,
    entry: { mode: 'FREE', amount: 0, closesAt: at(closesOn, '06:00') },
    prize: { type: 'OTHER', description: 'Trophy' },
  });

  const bookings = async (owner: Player) => (await ctx.agent.get('/i-one/pitch-owner/tournament-bookings').set('Cookie', owner.cookie).expect(200)).body;
  const detail = async (id: string, organiser: Player) => (await ctx.agent.get(`/i-one/tournaments/${id}`).set('Cookie', organiser.cookie).expect(200)).body;
  const decide = (owner: Player, bookingId: string, days: object[]) =>
    ctx.agent.post(`/i-one/pitch-owner/tournament-bookings/${bookingId}/decide`).set('Cookie', owner.cookie).send({ days });
  const outboxFor = (userId: string, type: string) =>
    ctx.connection.collection('notificationoutbox').find({ targetUserId: new Types.ObjectId(userId), type }).toArray();

  it('owner approves Saturday and suggests 12–6 on Sunday; organiser accepts → open', async () => {
    const ownerA = await register('Lakowe', true);
    const ownerB = await register('Tiger', true);
    const organiser = await register('Emeka');
    const lakowe = await pitch(ownerA, 'Lakowe Turf');
    const tiger = await pitch(ownerB, 'Tiger Sports');
    const offset = 20 + Math.floor(Math.random() * 200);
    const sat = lagosDateKey(new Date(Date.now() + offset * DAY));
    const sun = lagosDateKey(new Date(Date.now() + (offset + 1) * DAY));
    const allDay = (date: string) => ({ date, startTime: '09:00', mustFinishBy: '18:00' });
    // A session Sunday evening, outside what's asked.
    expect((await bookSession(ownerA, lakowe, sun, '20:00')).status).toBe(201);

    const created = (await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie).send(
      body([{ locationId: lakowe, days: [allDay(sat), allDay(sun)] }, { locationId: tiger, days: [allDay(sat)] }], sat),
    ).expect(201)).body;
    expect(created.pitches[0].hireTotal).toBe(14_400_000); // 18 h × ₦8,000
    await ctx.agent.post(`/i-one/tournaments/${created._id}/submit`).set('Cookie', organiser.cookie).expect(201);
    const [reqA] = await bookings(ownerA);
    const [reqB] = await bookings(ownerB);

    // The screen sends every waiting day; anything else is refused.
    await decide(ownerA, reqA.bookingId, [{ date: sat, decision: 'APPROVE' }]).expect(400)
      .expect((r) => expect(JSON.stringify(r.body)).toContain(`Answer every day still waiting: ${sun}`));
    await decide(ownerA, reqA.bookingId, [{ date: sat, decision: 'APPROVE' }, { date: sun, decision: 'SUGGEST', startTime: '09:00', mustFinishBy: '18:00' }]).expect(400)
      .expect((r) => expect(JSON.stringify(r.body)).toMatch(/different from the ones asked/));
    await decide(ownerA, reqA.bookingId, [{ date: sat, decision: 'APPROVE' }, { date: sun, decision: 'SUGGEST', startTime: '05:00', mustFinishBy: '08:00' }]).expect(400)
      .expect((r) => expect(JSON.stringify(r.body)).toMatch(/outside the pitch's hours/));
    await decide(ownerA, reqA.bookingId, [{ date: sat, decision: 'APPROVE' }, { date: sun, decision: 'SUGGEST', startTime: '19:00', mustFinishBy: '22:00' }]).expect(409)
      .expect((r) => expect(JSON.stringify(r.body)).toMatch(/already has a session booked/));
    await decide(ownerB, reqA.bookingId, [{ date: sat, decision: 'APPROVE' }, { date: sun, decision: 'APPROVE' }]).expect(403);
    step('must answer every waiting day; same hours, outside opening hours, a clash, or another owner → refused');

    const answer = (await decide(ownerA, reqA.bookingId, [
      { date: sat, decision: 'APPROVE' },
      { date: sun, decision: 'SUGGEST', startTime: '12:00', mustFinishBy: '18:00' },
    ]).expect(201)).body;
    expect(answer).toMatchObject({ status: 'PENDING', tournamentStatus: 'PENDING_PITCH_APPROVAL' });
    expect(answer.days.map((d: { status: string; startTime: string; askedStartTime: string | null }) => [d.status, d.startTime, d.askedStartTime])).toEqual([
      ['APPROVED', '09:00', null],
      ['SUGGESTED', '12:00', '09:00'],
    ]);
    await decide(ownerA, reqA.bookingId, [{ date: sun, decision: 'APPROVE' }]).expect(409);
    step('Lakowe: Sat approved, Sun 12–6 suggested; a second answer → 409');

    // Only 12–6 is held on Sunday now: 9–12 is free for sessions.
    expect((await bookSession(ownerA, lakowe, sun, '10:00')).status).toBe(201);
    expect((await bookSession(ownerA, lakowe, sun, '14:00')).status).toBe(409);
    const cal = (await ctx.agent.get(`/i-one/location/${lakowe}/availability?month=${sun.slice(0, 7)}`).expect(200)).body;
    expect(cal.busy).toEqual(expect.arrayContaining([{ start: at(sun, '12:00'), end: at(sun, '18:00'), kind: 'TOURNAMENT' }]));
    expect(cal.busy.some((b: { kind: string; start: string }) => b.kind === 'TOURNAMENT' && b.start === at(sun, '09:00'))).toBe(false);
    step('Sunday 9–12 freed: a session books 10 AM; 2 PM still held; calendar shows 12–6');

    await ctx.agent.post(`/i-one/pitch-owner/tournament-bookings/${reqB.bookingId}/approve`).set('Cookie', ownerB.cookie).expect(201);
    const waiting = await detail(created._id, organiser);
    expect(waiting.status).toBe('PENDING_PITCH_APPROVAL');
    expect(waiting.approval).toEqual({ pendingDays: 0, suggestedDays: 1, declinedDays: 0, fits: true });
    expect(waiting.pitches[0].hireTotal).toBe(12_000_000); // 9 h + 6 h held
    const decided = await outboxFor(organiser.id, 'TOURNAMENT_BOOKING_DECIDED');
    expect(decided.map((n) => n.title)).toEqual(expect.arrayContaining([expect.stringMatching(/1 day approved, new hours suggested for 1/)]));
    step('Tiger approves; still waiting on the organiser (1 suggestion); hire ₦120,000; organiser notified');

    // Organiser answers: a wrong day → 400; then accept.
    await ctx.agent.post(`/i-one/tournaments/${created._id}/suggestions`).set('Cookie', organiser.cookie)
      .send({ responses: [{ bookingId: reqA.bookingId, date: sat, accept: true }] }).expect(400);
    await ctx.agent.post(`/i-one/tournaments/${created._id}/suggestions`).set('Cookie', ownerA.cookie)
      .send({ responses: [{ bookingId: reqA.bookingId, date: sun, accept: true }] }).expect(403);
    const open = (await ctx.agent.post(`/i-one/tournaments/${created._id}/suggestions`).set('Cookie', organiser.cookie)
      .send({ responses: [{ bookingId: reqA.bookingId, date: sun, accept: true }] }).expect(201)).body;
    expect(open.status).toBe('OPEN');
    expect(open.approval).toBeNull();
    expect(open.pitches[0].days[1]).toMatchObject({ status: 'APPROVED', startTime: '12:00', mustFinishBy: '18:00', askedStartTime: '09:00' });
    expect(open.days.map((d: { date: string; startTime: string }) => [d.date, d.startTime])).toEqual([[sat, '09:00'], [sun, '12:00']]);
    expect(await outboxFor(ownerA.id, 'TOURNAMENT_BOOKING_UPDATE')).toHaveLength(1);
    step('organiser accepts → OPEN; Sunday agreed at 12–6; owner told');
  });

  it('organiser turns down hours, asks another pitch for Sunday; it opens once that owner approves', async () => {
    const ownerA = await register('Lakowe', true);
    const ownerB = await register('Tiger', true);
    const ownerC = await register('Ajah', true);
    const organiser = await register('Ada');
    const lakowe = await pitch(ownerA, 'Lakowe Turf');
    const tiger = await pitch(ownerB, 'Tiger Sports');
    const ajah = await pitch(ownerC, 'Ajah Arena');
    const offset = 250 + Math.floor(Math.random() * 100);
    const sat = lagosDateKey(new Date(Date.now() + offset * DAY));
    const sun = lagosDateKey(new Date(Date.now() + (offset + 1) * DAY));
    const afternoon = (date: string) => ({ date, startTime: '14:00', mustFinishBy: '17:00' });
    // 8-team knockout (7 matches, 40-min slots): Lakowe Sat 2–5 (4 slots) + Tiger Sun 2–5 (4 slots).
    const created = (await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie).send({
      ...body([{ locationId: lakowe, days: [afternoon(sat)] }, { locationId: tiger, days: [afternoon(sun)] }], sat), teamCount: 8,
    }).expect(201)).body;
    await ctx.agent.post(`/i-one/tournaments/${created._id}/submit`).set('Cookie', organiser.cookie).expect(201);
    const [reqA] = await bookings(ownerA);
    const [reqB] = await bookings(ownerB);
    await ctx.agent.post(`/i-one/pitch-owner/tournament-bookings/${reqA.bookingId}/approve`).set('Cookie', ownerA.cookie).expect(201);
    // Tiger offers only 3:20–5 PM (2 slots): 6 slots for 7 matches.
    await decide(ownerB, reqB.bookingId, [{ date: sun, decision: 'SUGGEST', startTime: '15:20', mustFinishBy: '17:00' }]).expect(201);
    expect((await detail(created._id, organiser)).approval).toEqual({ pendingDays: 0, suggestedDays: 1, declinedDays: 0, fits: false });

    const turnedDown = (await ctx.agent.post(`/i-one/tournaments/${created._id}/suggestions`).set('Cookie', organiser.cookie)
      .send({ responses: [{ bookingId: reqB.bookingId, date: sun, accept: false }] }).expect(201)).body;
    expect(turnedDown.status).toBe('PENDING_PITCH_APPROVAL');
    expect(turnedDown.approval).toEqual({ pendingDays: 0, suggestedDays: 0, declinedDays: 1, fits: false });
    expect(turnedDown.pitches[1].status).toBe('DECLINED');
    expect((await bookSession(ownerB, tiger, sun, '16:00')).status).toBe(201);
    step('Tiger suggests 3:20–5 (not enough); organiser turns it down → Tiger freed, "not enough pitch time"');

    // Calendar: the organiser can leave out their own holds; nobody else can.
    const month = sat.slice(0, 7);
    const own = (await ctx.agent.get(`/i-one/location/${lakowe}/availability?month=${month}`).expect(200)).body;
    expect(own.busy.some((b: { kind: string }) => b.kind === 'TOURNAMENT')).toBe(true);
    const mine = (await ctx.agent.get(`/i-one/location/${lakowe}/availability?month=${month}&excludeTournament=${created._id}`).set('Cookie', organiser.cookie).expect(200)).body;
    expect(mine.busy.some((b: { kind: string }) => b.kind === 'TOURNAMENT')).toBe(false);
    await ctx.agent.get(`/i-one/location/${lakowe}/availability?month=${month}&excludeTournament=${created._id}`).set('Cookie', ownerA.cookie).expect(403);
    await ctx.agent.get(`/i-one/location/${lakowe}/availability?month=${month}&excludeTournament=${created._id}`).expect(403);
    step('calendar without the organiser\'s own holds: organiser only');

    // Ask Ajah for Sunday. Asking Lakowe for Saturday again, or outside its hours → 400.
    await ctx.agent.post(`/i-one/tournaments/${created._id}/pitches`).set('Cookie', organiser.cookie).send({ locationId: lakowe, days: [afternoon(sat)] }).expect(400)
      .expect((r) => expect(JSON.stringify(r.body)).toMatch(/already asked/));
    await ctx.agent.post(`/i-one/tournaments/${created._id}/pitches`).set('Cookie', organiser.cookie)
      .send({ locationId: ajah, days: [{ date: sun, startTime: '04:00', mustFinishBy: '07:00' }] }).expect(400);
    await ctx.agent.post(`/i-one/tournaments/${created._id}/pitches`).set('Cookie', ownerA.cookie).send({ locationId: ajah, days: [afternoon(sun)] }).expect(403);
    const asked = (await ctx.agent.post(`/i-one/tournaments/${created._id}/pitches`).set('Cookie', organiser.cookie).send({ locationId: ajah, days: [afternoon(sun)] }).expect(201)).body;
    expect(asked.status).toBe('PENDING_PITCH_APPROVAL');
    expect(asked.approval).toEqual({ pendingDays: 1, suggestedDays: 0, declinedDays: 1, fits: true });
    const [reqC] = await bookings(ownerC);
    expect(reqC.days.map((d: { date: string; status: string }) => [d.date, d.status])).toEqual([[sun, 'PENDING']]);
    expect(await outboxFor(ownerC.id, 'TOURNAMENT_BOOKING_REQUEST')).toHaveLength(1);
    step('Ajah asked for Sunday (already-asked and out-of-hours refused); Ajah\'s owner gets the request');

    const approved = (await ctx.agent.post(`/i-one/pitch-owner/tournament-bookings/${reqC.bookingId}/approve`).set('Cookie', ownerC.cookie).expect(201)).body;
    expect(approved.tournamentStatus).toBe('OPEN');
    step('Ajah approves → OPEN (Tiger stays declined)');
  });

  it('withdraw: back to draft, every hold freed, owners told; approvals kept for the same days', async () => {
    const ownerA = await register('Lakowe', true);
    const ownerB = await register('Tiger', true);
    const organiser = await register('Bola');
    const lakowe = await pitch(ownerA, 'Lakowe Turf');
    const tiger = await pitch(ownerB, 'Tiger Sports');
    const sat = lagosDateKey(new Date(Date.now() + (300 + Math.floor(Math.random() * 50)) * DAY));
    const afternoon = { date: sat, startTime: '14:00', mustFinishBy: '17:00' };
    const created = (await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie).send(
      body([{ locationId: lakowe, days: [afternoon] }, { locationId: tiger, days: [afternoon] }], sat),
    ).expect(201)).body;
    await ctx.agent.post(`/i-one/tournaments/${created._id}/submit`).set('Cookie', organiser.cookie).expect(201);
    const [reqA] = await bookings(ownerA);
    await ctx.agent.post(`/i-one/pitch-owner/tournament-bookings/${reqA.bookingId}/approve`).set('Cookie', ownerA.cookie).expect(201);

    const draft = (await ctx.agent.post(`/i-one/tournaments/${created._id}/withdraw`).set('Cookie', organiser.cookie).expect(201)).body;
    expect(draft.status).toBe('DRAFT');
    expect((await bookSession(ownerB, tiger, sat, '15:00')).status).toBe(201);
    expect(await outboxFor(ownerA.id, 'TOURNAMENT_BOOKING_UPDATE')).toHaveLength(1);
    await ctx.agent.post(`/i-one/tournaments/${created._id}/withdraw`).set('Cookie', organiser.cookie).expect(400);
    // Swap Tiger out: Lakowe's approval for the same day is kept.
    const swapped = (await ctx.agent.patch(`/i-one/tournaments/${created._id}`).set('Cookie', organiser.cookie)
      .send({ pitches: [{ locationId: lakowe, days: [afternoon] }] }).expect(200)).body;
    expect(swapped.pitches[0].days[0].status).toBe('APPROVED');
    step('withdraw → DRAFT, Tiger free, Lakowe\'s owner told; Lakowe\'s approval kept for the same day');
  });
});
