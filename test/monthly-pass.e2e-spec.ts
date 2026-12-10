import { createHmac } from 'crypto';
import { Types } from 'mongoose';
import { LOCATION_PRICING_OPTION, LOCATION_TIER, PLAYER_POSITION } from '@app/common';
import { lagosDateKey, lagosMidnight } from '@app/common/utils/lagos-time';
import { PaymentOrchestrator } from '../src/billing/payments/payment.orchestrator';
import { authCookie, createE2eTestApp, E2eTestApp, mockPaystackService } from './helpers/e2e-app';

// Monthly passes through the PaymentOrchestrator, over real HTTP on the test
// Mongo (replica set) with signed webhooks; Paystack itself is mocked.
// A ₦20,000 pass at 15% commission: ₦23,000 from the wallet, more by card.
jest.setTimeout(240_000);

const DAY = 24 * 60 * 60 * 1000;
const PRICE = 2_000_000;
const WALLET_TOTAL = 2_300_000;
const COMMISSION = 300_000;

type Player = { id: string; cookie: string[] };

describe('monthly passes (e2e)', () => {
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
      email: `${name.toLowerCase()}_${suffix}@example.com`, password: 'Password123!',
      phoneNumber: `080${String(10_000_000 + phoneSeq++)}`, address: '1 Test Street', position: PLAYER_POSITION.MIDFIELDER,
      location: { type: 'Point', coordinates: [3.3792, 6.5244] }, height: 180, dateOfBirth: '1995-01-01T00:00:00.000Z', isOwner,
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

  const webhook = (payload: object) => {
    const raw = JSON.stringify(payload);
    const signature = createHmac('sha512', process.env.PAYSTACK_SECRET_KEY ?? '').update(raw).digest('hex');
    return ctx.agent.post('/i-one/webhooks/paystack').set('x-paystack-signature', signature).set('Content-Type', 'application/json').send(raw);
  };
  const charge = (reference: string, amount: number, metadata?: object) => ({
    event: 'charge.success',
    data: { reference, amount, fees: 30_000, status: 'success', channel: 'card', authorization: { last4: '4081' }, customer: { email: 'x@example.com' }, ...(metadata && { metadata }) },
  });
  const ok = (r: { status: number }) => expect([200, 201]).toContain(r.status);

  const balance = async (p: Player) => (await ctx.agent.get('/i-one/wallet/balance').set('Cookie', p.cookie).expect(200)).body.balance;
  const topUp = async (p: Player, amount: number) => {
    const res = (await ctx.agent.post('/i-one/wallet/fund').set('Cookie', p.cookie).send({ amount }).expect(201)).body;
    await webhook(charge(res.reference, res.quote.total)).expect(ok);
  };
  const pass = (reference: string) => ctx.connection.collection('monthlypasses').findOne({ paymentReference: reference });
  const tx = (reference: string) => ctx.connection.collection('transactions').findOne({ reference });
  const buy = (p: Player, pitch: string, body: object = {}) => ctx.agent.post(`/i-one/location/${pitch}/monthly-pass/checkout`).set('Cookie', p.cookie).send(body);

  // A monthly pitch selling ₦20,000 passes.
  const monthlyPitch = async (owner: Player) => {
    const res = await ctx.agent.post('/i-one/location/register').set('Cookie', owner.cookie).send({
      openingHour: '06:00', closingHour: '23:00', name: `Monthly ${phoneSeq}`, address: 'Turf Road', tier: LOCATION_TIER.FREE,
      pitchPhoto: 'https://example.test/p.jpg', location: { type: 'Point', coordinates: [3.6 + Math.random() / 10, 6.45] },
    }).expect(201);
    await ctx.connection.collection('locations').updateOne(
      { _id: new Types.ObjectId(res.body._id) },
      { $set: { status: 'active', tier: LOCATION_TIER.PAID, pricingOption: LOCATION_PRICING_OPTION.MONTHLY, paymentPerPersonMonthly: PRICE, monthlyPassSalesPaused: false } },
    );
    return res.body._id as string;
  };

  it('card and wallet purchases, queued renewal, wallet short, switching method, expiry, late charge, legacy webhook, buy-to-join', async () => {
    const owner = await register('Owner', true);
    const pitch = await monthlyPitch(owner);
    const [ada, bola, chi, dayo] = await Promise.all(['Ada', 'Bola', 'Chi', 'Dayo'].map((n) => register(n)));
    const ownerBalance = async () => balance(owner);

    // ── Prices: card and wallet both shown.
    const me = (await ctx.agent.get(`/i-one/location/${pitch}/monthly-pass/me`).set('Cookie', ada.cookie).expect(200)).body;
    expect(me.walletPrice).toEqual({ baseAmount: PRICE, commissionPercentage: 15, commissionAmount: COMMISSION, processingFee: 0, amount: WALLET_TOTAL });
    expect(me.price.amount).toBe(WALLET_TOTAL + me.price.processingFee);
    const cardTotal = me.price.amount;

    // ── Card (no method = card, as older app builds send): same fields as before + status.
    const card = (await buy(ada, pitch).expect(201)).body;
    expect(card).toMatchObject({ status: 'PENDING', amount: cardTotal, baseAmount: PRICE, commissionAmount: COMMISSION });
    expect(card.authorizationUrl).toBe(card.checkoutUrl);
    expect(card.passId).toBeDefined();
    expect((await buy(ada, pitch).expect(201)).body.reference).toBe(card.reference); // double tap
    expect(await pass(card.reference)).toMatchObject({ status: 'PENDING', method: 'PROVIDER' });
    await Promise.all([webhook(charge(card.reference, cardTotal)), webhook(charge(card.reference, cardTotal))]).then((rs) => rs.forEach(ok));
    const adaPass = await pass(card.reference);
    expect(adaPass).toMatchObject({ status: 'ACTIVE', paidReference: card.reference });
    expect(await tx(card.reference)).toMatchObject({ provider: 'paystack', channel: 'card' });
    expect(me.provider).toBe('paystack');
    expect(adaPass!.endsAt.getTime() - adaPass!.startsAt.getTime()).toBe(30 * DAY);
    expect(await ownerBalance()).toBe(PRICE); // owner paid at once, once
    expect(await tx(`COMMISSION_${card.reference}`)).toMatchObject({ amount: COMMISSION });
    expect(String(adaPass!.transactionId)).toBe(String((await tx(card.reference))!._id));

    // ── Wallet: short → 402, nothing left pending; then paid at once; a renewal queues after.
    const short = await buy(ada, pitch, { method: 'WALLET' }).expect(402);
    expect(short.body.details).toMatchObject({ code: 'INSUFFICIENT_BALANCE', shortfall: WALLET_TOTAL });
    expect(await ctx.connection.collection('monthlypasses').countDocuments({ userId: new Types.ObjectId(ada.id), status: 'PENDING' })).toBe(0);
    await topUp(ada, WALLET_TOTAL);
    const renew = (await buy(ada, pitch, { method: 'WALLET' }).expect(201)).body;
    expect(renew).toMatchObject({ status: 'PAID', quote: { total: WALLET_TOTAL }, pass: { state: 'QUEUED', method: 'WALLET' } });
    expect(new Date(renew.pass.startsAt).getTime()).toBe(adaPass!.endsAt.getTime());
    expect(await balance(ada)).toBe(0);
    expect(await ownerBalance()).toBe(2 * PRICE);

    // ── Switching card → wallet: the open card checkout is closed; paying it later is refunded in full.
    const bolaCard = (await buy(bola, pitch).expect(201)).body;
    await topUp(bola, WALLET_TOTAL);
    mockPaystackService.verifyTransaction.mockResolvedValueOnce({ status: 'abandoned', amount: 0 });
    const bolaWallet = (await buy(bola, pitch, { method: 'WALLET' }).expect(201)).body;
    expect(bolaWallet).toMatchObject({ status: 'PAID', pass: { state: 'ACTIVE' } });
    expect(await pass(bolaCard.reference)).toMatchObject({ status: 'CANCELLED' });
    mockPaystackService.refundTransaction.mockClear();
    await webhook(charge(bolaCard.reference, bolaCard.amount)).expect(ok);
    expect(mockPaystackService.refundTransaction).toHaveBeenCalledWith(bolaCard.reference, bolaCard.amount, expect.any(String));
    expect(await pass(bolaCard.reference)).toMatchObject({ status: 'REFUND_PENDING' });
    expect(await ownerBalance()).toBe(3 * PRICE); // the late charge credited nobody

    // ── Expiry: an unpaid card checkout is closed after 30 minutes by the payment jobs.
    const chiCard = (await buy(chi, pitch).expect(201)).body;
    const orchestrator = ctx.app.get(PaymentOrchestrator);
    await orchestrator.expireStale(new Date(Date.now() + 20 * 60_000));
    expect(await pass(chiCard.reference)).toMatchObject({ status: 'PENDING' }); // not yet
    mockPaystackService.verifyTransaction.mockResolvedValueOnce({ status: 'abandoned', amount: 0 });
    await orchestrator.expireStale(new Date(Date.now() + 31 * 60_000));
    expect(await pass(chiCard.reference)).toMatchObject({ status: 'CANCELLED' });

    // ── Legacy: a checkout opened before this release (Paystack-direct) still activates.
    const legacyRef = `MONTHLY_PASS_LEGACY_${new Types.ObjectId()}`;
    await ctx.connection.collection('monthlypasses').insertOne({
      _id: new Types.ObjectId(), userId: new Types.ObjectId(chi.id), locationId: new Types.ObjectId(pitch), ownerId: new Types.ObjectId(owner.id),
      baseAmount: PRICE, commissionAmount: COMMISSION, commissionPercentage: 15, processingFee: cardTotal - WALLET_TOTAL, amount: cardTotal,
      status: 'PENDING', paymentReference: legacyRef, previousReferences: [], expiresAt: new Date(Date.now() + 60_000), createdAt: new Date(), updatedAt: new Date(),
    });
    await webhook(charge(legacyRef, cardTotal, { type: 'MONTHLY_PASS' })).expect(ok);
    expect(await pass(legacyRef)).toMatchObject({ status: 'ACTIVE' });
    expect(await ownerBalance()).toBe(4 * PRICE);

    // ── Buy-to-join by wallet: Ada (pass holder) books a session; Dayo has no pass.
    const start = (await ctx.agent.post('/i-one/sessions/start').set('Cookie', ada.cookie).send({ locationId: pitch }).expect(201)).body;
    const date = lagosDateKey(new Date(Date.now() + 3 * DAY));
    const [y, m, d] = date.split('-').map(Number);
    const startTime = new Date(lagosMidnight(y, m, d).getTime() + 18 * 3_600_000).toISOString();
    await ctx.agent.post(`/i-one/sessions/create/${start._id}`).set('Cookie', ada.cookie)
      .send({ setNumber: 2, playersPerTeam: 2, timeDuration: 60, minsPerSet: 10, startTime, winningDecider: 'penalties' }).expect(201);
    const needPass = await ctx.agent.post(`/i-one/sessions/join/${start._id}`).set('Cookie', dayo.cookie).expect(402);
    expect(needPass.body.details).toMatchObject({ code: 'PASS_REQUIRED', pass: { walletPrice: { amount: WALLET_TOTAL } } });
    await topUp(dayo, WALLET_TOTAL);
    const joined = (await buy(dayo, pitch, { method: 'WALLET', holdSessionId: start._id }).expect(201)).body;
    expect(joined).toMatchObject({ status: 'PAID', pass: { state: 'ACTIVE' } });
    const session = await ctx.connection.collection('sessions').findOne({ _id: new Types.ObjectId(start._id) });
    expect((session!.members as Types.ObjectId[]).map(String)).toContain(dayo.id);
  });
});
