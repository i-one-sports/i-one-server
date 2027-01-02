import { createHmac } from 'crypto';
import { Types } from 'mongoose';
import { LOCATION_TIER, PLAYER_POSITION } from '@app/common';
import { lagosDateKey, lagosMidnight } from '@app/common/utils/lagos-time';
import { TournamentEntriesService } from '../src/tournaments/tournament-entries.service';
import { PaymentOrchestrator } from '../src/billing/payments/payment.orchestrator';
import { authCookie, createE2eTestApp, E2eTestApp, mockPaystackService } from './helpers/e2e-app';

// Tournament team entries over real HTTP, on the test Mongo (replica set —
// every money step is a transaction) with signed Paystack webhooks. Paystack
// itself is mocked. The jobs (closing, expiry, refunds) are run directly.
//
// Money in the examples: entry ₦6,000 per team of up to 3, shares of ₦2,000:
// ₦2,300 from the wallet, ₦2,344.55 by card; the organiser gets ₦2,000 held.
jest.setTimeout(240_000);

const DAY = 24 * 60 * 60 * 1000;
const dateIn = (days: number) => lagosDateKey(new Date(Date.now() + days * DAY));
const at = (date: string, hhmm: string) => {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  return new Date(lagosMidnight(y, m, d).getTime() + (h * 60 + mi) * 60_000).toISOString();
};

const FEE = 600_000; // ₦6,000 per team
const SHARE = 200_000; // ₦2,000
const WALLET_SHARE = 230_000; // + 15% commission
const COMMISSION = 30_000;

type Player = { id: string; cookie: string[] };

describe('tournament entries (e2e)', () => {
  let ctx: E2eTestApp;
  let entries: TournamentEntriesService;
  let phoneSeq = Math.floor(Math.random() * 80_000_000);

  beforeAll(async () => {
    ctx = await createE2eTestApp();
    entries = ctx.app.get(TournamentEntriesService);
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
    const user = reg.body;
    await ctx.connection.collection('users').updateOne(
      { _id: new Types.ObjectId(user._id) },
      { $set: { emailVerified: true, isOwner, ...(isOwner && { ownerOnboardingStatus: 'APPROVED' }) } },
    );
    if (isOwner) {
      await ctx.connection.collection('verifications').insertOne({
        userId: new Types.ObjectId(user._id), status: 'APPROVED', idType: 'NIN', idNumber: '1', address: 'x',
        frontUrl: 'x', backUrl: 'x', locationPictures: [], createdAt: new Date(), updatedAt: new Date(),
      });
    }
    const login = await ctx.agent.post('/i-one/auth/user/login').send({ email: body.email, password: body.password }).expect(201);
    return { id: user._id as string, cookie: authCookie(login) };
  };

  const webhook = (payload: object) => {
    const raw = JSON.stringify(payload);
    const signature = createHmac('sha512', process.env.PAYSTACK_SECRET_KEY ?? '').update(raw).digest('hex');
    return ctx.agent.post('/i-one/webhooks/paystack').set('x-paystack-signature', signature).set('Content-Type', 'application/json').send(raw);
  };
  const charge = (reference: string, amount: number) => ({
    event: 'charge.success',
    data: { reference, amount, fees: 3_000, status: 'success', channel: 'card', authorization: { last4: '4081', brand: 'visa' }, customer: { email: 'x@example.com' } },
  });

  // Refunds also start in the background right after a cancel/withdraw, so
  // a check may run while another run holds the claim: wait for the result.
  const eventually = async (check: () => Promise<void>, ms = 10_000) => {
    const until = Date.now() + ms;
    for (;;) {
      try {
        return await check();
      } catch (error) {
        if (Date.now() > until) throw error;
        await entries.processRefunds();
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
  };

  const wallet = async (p: Player) => (await ctx.agent.get('/i-one/wallet/balance').set('Cookie', p.cookie).expect(200)).body;
  const tx = (reference: string) => ctx.connection.collection('transactions').findOne({ reference });
  const teamDoc = (id: string) => ctx.connection.collection('teams').findOne({ _id: new Types.ObjectId(id) });
  const tournamentDoc = (id: string) => ctx.connection.collection('tournaments').findOne({ _id: new Types.ObjectId(id) });

  // Top up through the real top-up flow (card checkout + signed webhook).
  const topUp = async (p: Player, amount: number) => {
    const res = (await ctx.agent.post('/i-one/wallet/fund').set('Cookie', p.cookie).send({ amount }).expect(201)).body;
    await webhook(charge(res.reference, res.quote.total)).expect((r) => expect([200, 201]).toContain(r.status));
  };

  // An OPEN tournament for 2 teams of up to 3 (2 a side), ₦6,000 per team.
  const openTournament = async (organiser: Player) => {
    const owner = await register('Owner', true);
    const loc = await ctx.agent.post('/i-one/location/register').set('Cookie', owner.cookie).send({
      openingHour: '06:00', closingHour: '23:00', name: `Turf ${phoneSeq}`, address: 'Turf Road', tier: LOCATION_TIER.FREE,
      pitchPhoto: 'https://example.test/p.jpg', location: { type: 'Point', coordinates: [3.6 + Math.random() / 10, 6.45] },
    }).expect(201);
    await ctx.connection.collection('locations').updateOne({ _id: new Types.ObjectId(loc.body._id) }, { $set: { status: 'active', city: 'Lagos' } });
    const date = dateIn(10 + Math.floor(Math.random() * 40));
    const created = (await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie).send({
      name: 'Lekki Cup', city: 'Lagos', format: 'KNOCKOUT', teamCount: 2, squadSize: 3, playersPerSide: 2, matchLengthMin: 30, changeoverMin: 10,
      days: [{ date, startTime: '14:00', mustFinishBy: '17:00' }], pitchIds: [loc.body._id],
      entry: { mode: 'PER_TEAM', amount: FEE, closesAt: at(date, '09:00') },
      prize: { type: 'OTHER', description: 'Trophy' },
    }).expect(201)).body;
    const submitted = (await ctx.agent.post(`/i-one/tournaments/${created._id}/submit`).set('Cookie', organiser.cookie).expect(201)).body;
    await ctx.agent.post(`/i-one/pitch-owner/tournament-bookings/${submitted.pitches[0].bookingId}/approve`).set('Cookie', owner.cookie).expect(201);
    expect((await tournamentDoc(created._id))?.status).toBe('OPEN');
    return created._id as string;
  };

  const registerTeam = async (t: string, captain: Player, name: string) =>
    (await ctx.agent.post(`/i-one/tournaments/${t}/teams`).set('Cookie', captain.cookie).send({ name }).expect(201)).body;
  const join = (t: string, p: Player, code: string) => ctx.agent.post(`/i-one/tournaments/${t}/teams/join`).set('Cookie', p.cookie).send({ code });
  const pay = (t: string, team: string, p: Player, method: 'WALLET' | 'PROVIDER', amount = SHARE) =>
    ctx.agent.post(`/i-one/tournaments/${t}/teams/${team}/pay`).set('Cookie', p.cookie).send({ method, amount });
  const payByCard = async (t: string, team: string, p: Player, amount = SHARE) => {
    const out = (await pay(t, team, p, 'PROVIDER', amount).expect(201)).body;
    await webhook(charge(out.reference, out.quote.total)).expect((r) => expect([200, 201]).toContain(r.status));
    return out;
  };

  it('register → join by code → pool paid by wallet and card → READY; races; held for the organiser; confirm → release; withdraw earnings only; cancel after release (O-1)', async () => {
    const organiser = await register('Emeka');
    const t = await openTournament(organiser);
    const [ada, bola, chi, dayo, ese, femi, gbenga] = await Promise.all(['Ada', 'Bola', 'Chi', 'Dayo', 'Ese', 'Femi', 'Gbenga'].map((n) => register(n)));

    // ── Register, join, limits
    const lions = await registerTeam(t, ada, 'Lions');
    expect(lions).toMatchObject({ name: 'Lions', status: 'FORMING', isCaptain: true, left: FEE, pool: { target: FEE, paid: 0 } });
    expect(lions.code).toMatch(/^[A-Z2-9]{6}$/);
    await join(t, bola, lions.code).expect(201);
    await join(t, chi, lions.code.toLowerCase()).expect(201);
    // Squads have no fixed size (squadSize is ignored): full only at a team's 30 players.
    const filler = Array.from({ length: 27 }, () => new Types.ObjectId());
    await ctx.connection.collection('teams').updateOne({ _id: new Types.ObjectId(lions._id) }, { $push: { players: { $each: filler } } } as object);
    await join(t, dayo, lions.code).expect(409).expect((r) => expect(r.body.details.code).toBe('TEAM_FULL'));
    await ctx.connection.collection('teams').updateOne({ _id: new Types.ObjectId(lions._id) }, { $pull: { players: { $in: filler } } } as object);
    await ctx.agent.post(`/i-one/tournaments/${t}/teams`).set('Cookie', ada.cookie).send({ name: 'Lions B' }).expect(409)
      .expect((r) => expect(r.body.details.code).toBe('ALREADY_IN_TEAM'));

    // Two captains racing for the last spot → one gets it.
    const race = await Promise.all([dayo, ese].map((p, i) => ctx.agent.post(`/i-one/tournaments/${t}/teams`).set('Cookie', p.cookie).send({ name: `Team ${i}` })));
    expect(race.map((r) => r.status).sort()).toEqual([201, 409]);
    const tigers = race.find((r) => r.status === 201)!.body;
    const tigersCaptain = race[0].status === 201 ? dayo : ese;
    const loser = tigersCaptain === dayo ? ese : dayo;
    expect(race.find((r) => r.status === 409)!.body.details.code).toBe('TOURNAMENT_FULL');

    // One player joining two teams at the same moment → in exactly one.
    const both = await Promise.all([join(t, femi, tigers.code), join(t, femi, lions.code)]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]); // Lions is full anyway; never in two
    await join(t, loser, tigers.code).expect(201);

    // ── Quote: ₦2,000 → ₦2,300 from the wallet, more by card.
    const quote = (await ctx.agent.get(`/i-one/tournaments/${t}/teams/${lions._id}/pay/quote?amount=${SHARE}`).set('Cookie', ada.cookie).expect(200)).body;
    expect(quote.wallet).toEqual({ amount: SHARE, commission: COMMISSION, processingFee: 0, total: WALLET_SHARE });
    expect(quote.card.total).toBe(WALLET_SHARE + quote.card.processingFee);
    expect(quote.card.processingFee).toBeGreaterThan(0);
    await ctx.agent.get(`/i-one/tournaments/${t}/teams/${lions._id}/pay/quote`).set('Cookie', gbenga.cookie).expect(403);

    // ── Wallet: short → 402 with the shortfall, nothing written.
    await pay(t, lions._id, ada, 'WALLET').expect(402).expect((r) => expect(r.body.details).toMatchObject({ code: 'INSUFFICIENT_BALANCE', shortfall: WALLET_SHARE }));
    expect((await teamDoc(lions._id))?.pool).toMatchObject({ paid: 0, reserved: 0 });

    // Two spends of the last ₦2,300 at once (different amounts) → one wins, never below ₦0.
    await topUp(ada, WALLET_SHARE);
    const spend = await Promise.all([pay(t, lions._id, ada, 'WALLET', SHARE), pay(t, lions._id, ada, 'WALLET', SHARE - 1_000)]);
    expect(spend.map((r) => r.status).sort()).toEqual([201, 402]);
    const won = spend.find((r) => r.status === 201)!.body;
    expect(won).toMatchObject({ status: 'PAID' });
    expect((await wallet(ada)).balance).toBe(WALLET_SHARE - won.quote.total);
    const paidSoFar = won.quote.amount;

    // The organiser: held, not spendable or withdrawable.
    expect(await wallet(organiser)).toMatchObject({ balance: 0, heldBalance: paidSoFar, withdrawable: 0 });
    expect(await tx(won.reference)).toMatchObject({ paymentType: 'TOURNAMENT_ENTRY', method: 'WALLET', bucket: 'HELD', holdKey: `tournament:${t}`, amount: paidSoFar });
    expect(await tx(`COMMISSION_${won.reference}`)).toMatchObject({ type: 'CREDIT', source: 'PLATFORM_COMMISSION' });

    // ── Card: Bola pays ₦2,000; two teammates race for the rest → one 409.
    await payByCard(t, lions._id, bola);
    const left = FEE - paidSoFar - SHARE;
    await topUp(chi, 1_000_000);
    const rest = await Promise.all([pay(t, lions._id, chi, 'PROVIDER', left), pay(t, lions._id, chi, 'WALLET', left)]);
    expect(rest.map((r) => r.status).sort()).toEqual([201, 409]);
    const restPaid = rest.find((r) => r.status === 201)!.body;
    if (restPaid.status === 'PENDING') await webhook(charge(restPaid.reference, restPaid.quote.total)).expect((r) => expect([200, 201]).toContain(r.status));
    let lionsNow = await teamDoc(lions._id);
    expect(lionsNow).toMatchObject({ status: 'READY', pool: { target: FEE, paid: FEE, reserved: 0 } });
    await pay(t, lions._id, chi, 'WALLET', SHARE).expect(409); // nothing left

    // Who paid what (captain's view).
    const mine = (await ctx.agent.get(`/i-one/tournaments/${t}/teams/mine`).set('Cookie', ada.cookie).expect(200)).body;
    expect(mine.squad.find((p: { _id: string }) => p._id === bola.id).paid).toBe(SHARE);
    expect(mine.left).toBe(0);

    // ── Tigers: paid in one go by its captain (card), 3 players.
    await payByCard(t, tigers._id, tigersCaptain, FEE);
    expect((await teamDoc(tigers._id))?.status).toBe('READY');
    expect((await wallet(organiser)).heldBalance).toBe(2 * FEE);

    // The public list shows no people.
    const listed = (await ctx.agent.get(`/i-one/tournaments/${t}/teams`).expect(200)).body;
    expect(listed).toHaveLength(2);
    expect(JSON.stringify(listed)).not.toMatch(/Ada|Bola|captain/);

    // ── Close, confirm → released.
    await ctx.agent.post(`/i-one/tournaments/${t}/close-entries`).set('Cookie', ada.cookie).expect(403);
    await ctx.agent.post(`/i-one/tournaments/${t}/close-entries`).set('Cookie', organiser.cookie).expect(201);
    expect((await tournamentDoc(t))?.status).toBe('TEAMS_LOCKED');
    const confirms = await Promise.all([1, 2].map(() => ctx.agent.post(`/i-one/tournaments/${t}/teams/confirm`).set('Cookie', organiser.cookie)));
    expect(confirms.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(confirms.find((r) => r.status === 201)!.body).toEqual({ released: 2 * FEE });
    expect(await wallet(organiser)).toMatchObject({ balance: 2 * FEE, heldBalance: 0, withdrawable: 2 * FEE });

    // ── Withdraw: earnings only, ₦1,000 minimum.
    await ctx.agent.post('/i-one/wallet/bank-accounts').set('Cookie', gbenga.cookie).send({ accountNumber: '0123456789', bankCode: '058', bankName: 'GTB' }).expect(403);
    const bank = (await ctx.agent.post('/i-one/wallet/bank-accounts').set('Cookie', organiser.cookie).send({ accountNumber: '0123456789', bankCode: '058', bankName: 'GTB' }).expect(201)).body;
    await topUp(organiser, 500_000); // topped-up money stays spend-only
    expect(await wallet(organiser)).toMatchObject({ balance: 2 * FEE + 500_000, withdrawable: 2 * FEE });
    await ctx.agent.post('/i-one/wallet/withdraw').set('Cookie', organiser.cookie).send({ amount: 50_000, bankAccountId: bank._id }).expect(400)
      .expect((r) => expect(r.body.details.code).toBe('WITHDRAWAL_TOO_SMALL'));
    await ctx.agent.post('/i-one/wallet/withdraw').set('Cookie', organiser.cookie).send({ amount: 2 * FEE + 1, bankAccountId: bank._id }).expect(400)
      .expect((r) => expect(r.body.details).toMatchObject({ code: 'MORE_THAN_WITHDRAWABLE', available: 2 * FEE }));
    await ctx.agent.post('/i-one/wallet/withdraw').set('Cookie', organiser.cookie).send({ amount: 1_000_000, bankAccountId: bank._id }).expect(201);
    expect(await wallet(organiser)).toMatchObject({ balance: 2 * FEE + 500_000 - 1_000_000, withdrawable: 2 * FEE - 1_000_000 });

    // ── O-1: cancel after release needs the ₦12,000 back; they have ₦7,000.
    const short = await ctx.agent.post(`/i-one/tournaments/${t}/cancel`).set('Cookie', organiser.cookie).send({}).expect(402);
    expect(short.body.details).toEqual({ code: 'TOP_UP_TO_CANCEL', shortfall: 500_000 });
    expect((await tournamentDoc(t))?.status).toBe('TEAMS_LOCKED'); // nothing changed
    await topUp(organiser, 500_000);
    await ctx.agent.post(`/i-one/tournaments/${t}/cancel`).set('Cookie', organiser.cookie).send({ reason: 'Rain' }).expect(201);
    expect(await wallet(organiser)).toMatchObject({ balance: 0, withdrawable: 0 });

    // Refunds: entry + commission back the way each was paid; card fee kept.
    mockPaystackService.refundTransaction.mockClear();
    await eventually(async () => expect(await wallet(organiser)).toMatchObject({ balance: 0, heldBalance: 0 }));
    await entries.processRefunds(); // idempotent
    expect((await wallet(ada)).balance).toBe(WALLET_SHARE); // ₦2,300 back, instantly
    const cardRefunds = mockPaystackService.refundTransaction.mock.calls.map(([, amount]) => amount);
    expect(cardRefunds).toContain(WALLET_SHARE); // Bola: ₦2,300 of ₦2,344.55
    expect(cardRefunds).toHaveLength(restPaid.status === 'PENDING' ? 3 : 2);
    const payments = await ctx.connection.collection('transactions').find({ paymentType: 'TOURNAMENT_ENTRY', status: 'SUCCESS' }).toArray();
    expect(payments.every((p) => p.refund?.state === 'SENT')).toBe(true);
    lionsNow = await teamDoc(lions._id);
    expect(lionsNow).toMatchObject({ status: 'CANCELLED', active: false, refunds: { pending: false } });

    // Books: i-One kept no commission on this tournament.
    const commissionIn = await ctx.connection.collection('transactions').aggregate([
      { $match: { reference: { $in: payments.map((p) => `COMMISSION_${p.reference}`) } } }, { $group: { _id: null, s: { $sum: '$amount' } } },
    ]).toArray();
    const commissionOut = await ctx.connection.collection('transactions').aggregate([
      { $match: { reference: { $in: payments.map((p) => `COMMISSION_REVERSAL_${p.reference}`) } } }, { $group: { _id: null, s: { $sum: '$amount' } } },
    ]).toArray();
    expect(commissionOut[0]?.s).toBe(commissionIn[0]?.s);
  });

  it('withdraw a team (entry back, commission kept); checkout expiry frees the share; late charge refunded; closing drops unready teams → decision → auto-cancel', async () => {
    const organiser = await register('Ngozi');
    const t = await openTournament(organiser);
    const [kola, lara, musa, obi] = await Promise.all(['Kola', 'Lara', 'Musa', 'Obi'].map((n) => register(n)));

    // Withdraw: Kola paid ₦2,300 from the wallet, gets ₦2,000 back.
    const eagles = await registerTeam(t, kola, 'Eagles');
    await topUp(kola, WALLET_SHARE);
    await pay(t, eagles._id, kola, 'WALLET').expect(201);
    await ctx.agent.delete(`/i-one/tournaments/${t}/teams/${eagles._id}`).set('Cookie', lara.cookie).expect((r) => expect([403, 404]).toContain(r.status));
    await ctx.agent.delete(`/i-one/tournaments/${t}/teams/${eagles._id}`).set('Cookie', kola.cookie).expect(200);
    await eventually(async () => expect((await wallet(kola)).balance).toBe(SHARE));
    expect((await tournamentDoc(t))?.registeredTeams).toHaveLength(0); // spot freed
    expect((await wallet(organiser)).heldBalance).toBe(0);

    // Expiry: Lara opens a card checkout and abandons it.
    const hawks = await registerTeam(t, lara, 'Hawks');
    await join(t, musa, hawks.code).expect(201);
    const abandoned = (await pay(t, hawks._id, lara, 'PROVIDER').expect(201)).body;
    expect((await teamDoc(hawks._id))?.pool.reserved).toBe(SHARE);
    mockPaystackService.verifyTransaction.mockResolvedValueOnce({ status: 'abandoned', amount: 0 });
    await ctx.app.get(PaymentOrchestrator).expireStale(new Date(Date.now() + 16 * 60_000));
    expect((await teamDoc(hawks._id))?.pool.reserved).toBe(0);
    expect(await tx(abandoned.reference)).toMatchObject({ status: 'FAILED' });
    // …then pays the old checkout anyway → refunded in full, never credited.
    mockPaystackService.refundTransaction.mockClear();
    await webhook(charge(abandoned.reference, abandoned.quote.total)).expect((r) => expect([200, 201]).toContain(r.status));
    expect(mockPaystackService.refundTransaction).toHaveBeenCalledWith(abandoned.reference, abandoned.quote.total, expect.any(String));
    expect((await teamDoc(hawks._id))?.pool.paid).toBe(0);

    // Hawks pays ₦2,000 of ₦6,000 by wallet; entries close → dropped, refunded in full.
    await topUp(musa, WALLET_SHARE);
    await pay(t, hawks._id, musa, 'WALLET').expect(201);
    await registerTeam(t, obi, 'Owls');
    await ctx.connection.collection('tournaments').updateOne({ _id: new Types.ObjectId(t) }, { $set: { 'entry.closesAt': new Date(Date.now() - 60_000) } });
    await Promise.all([entries.closeDue(), entries.closeDue()]); // two instances
    const closed = await tournamentDoc(t);
    expect(closed).toMatchObject({ status: 'AWAITING_DECISION', registeredTeams: [] });
    expect(closed?.decisionDeadline).toBeInstanceOf(Date);
    expect((await teamDoc(hawks._id))).toMatchObject({ status: 'DROPPED', active: false });
    await eventually(async () => expect((await wallet(musa)).balance).toBe(WALLET_SHARE)); // entry + commission
    // Dropped players are free to join a new team after an extension.
    await ctx.agent.post(`/i-one/tournaments/${t}/extend`).set('Cookie', organiser.cookie)
      .send({ closesAt: new Date(new Date(closed!.startsAt).getTime() - 60 * 60_000).toISOString() }).expect(400); // < 2 h before start
    await ctx.agent.post(`/i-one/tournaments/${t}/extend`).set('Cookie', organiser.cookie)
      .send({ closesAt: new Date(Date.now() + DAY).toISOString() }).expect(201);
    expect((await tournamentDoc(t))?.status).toBe('OPEN');
    await registerTeam(t, musa, 'Hawks Again');

    // Not enough again, organiser silent → cancelled at the deadline, refunded.
    await ctx.connection.collection('tournaments').updateOne({ _id: new Types.ObjectId(t) }, { $set: { 'entry.closesAt': new Date(Date.now() - 60_000) } });
    await entries.closeDue();
    await ctx.connection.collection('tournaments').updateOne({ _id: new Types.ObjectId(t) }, { $set: { decisionDeadline: new Date(Date.now() - 60_000) } });
    await entries.cancelOverdue();
    expect((await tournamentDoc(t))).toMatchObject({ status: 'CANCELLED', cancelledReason: 'Not enough teams by the deadline' });
    await eventually(async () => expect(await wallet(organiser)).toMatchObject({ balance: 0, heldBalance: 0 }));
  });
});
