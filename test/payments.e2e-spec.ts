import { createHmac } from 'crypto';
import { Types } from 'mongoose';
import { PLAYER_POSITION } from '@app/common';
import { authCookie, createE2eTestApp, E2eTestApp, mockPaystackService } from './helpers/e2e-app';

// Payments through the PaymentOrchestrator, over real HTTP on the test Mongo
// (replica set) with signed webhooks. Paystack itself is mocked; webhooks are
// signed with the test secret exactly as Paystack signs them.
//
// Proves: top-up for any user (fee on top), double taps, webhook credit once,
// what's stored for debugging (apiCalls / webhook outcome) has no secrets,
// amount mismatch refunded, bad signature recorded, old-format top-ups still
// work, and a player's balance goes back to their card on account deletion.
jest.setTimeout(180_000);

describe('payments (e2e)', () => {
  let ctx: E2eTestApp;
  let phoneSeq = Math.floor(Math.random() * 80_000_000);

  beforeAll(async () => {
    ctx = await createE2eTestApp();
  });
  afterAll(async () => {
    await ctx?.close();
  });

  const register = async (name: string) => {
    const suffix = new Types.ObjectId().toString();
    const body = {
      firstName: name, lastName: 'Test', nickname: `${name.toLowerCase()}_${suffix.slice(-6)}`,
      email: `${name.toLowerCase()}_${suffix}@example.com`, password: 'Password123!',
      phoneNumber: `080${String(10_000_000 + phoneSeq++)}`, address: '1 Test Street', position: PLAYER_POSITION.MIDFIELDER,
      location: { type: 'Point', coordinates: [3.3792, 6.5244] }, height: 180, dateOfBirth: '1995-01-01T00:00:00.000Z', isOwner: false,
    };
    const user = (await ctx.agent.post('/i-one/user/register').send(body).expect(201)).body;
    await ctx.connection.collection('users').updateOne({ _id: new Types.ObjectId(user._id) }, { $set: { emailVerified: true } });
    const login = await ctx.agent.post('/i-one/auth/user/login').send({ email: body.email, password: body.password }).expect(201);
    return { id: user._id as string, cookie: authCookie(login) };
  };

  // Signed exactly as Paystack signs: HMAC-SHA512 of the raw body with the secret key.
  const webhook = (payload: object, sign = true) => {
    const raw = JSON.stringify(payload);
    const signature = sign ? createHmac('sha512', process.env.PAYSTACK_SECRET_KEY ?? '').update(raw).digest('hex') : 'forged';
    return ctx.agent.post('/i-one/webhooks/paystack').set('x-paystack-signature', signature).set('Content-Type', 'application/json').send(raw);
  };
  const charge = (reference: string, amount: number, fees = 25_443) => ({
    event: 'charge.success',
    data: {
      reference, amount, fees, status: 'success', channel: 'card',
      authorization: { authorization_code: 'AUTH_secret_token', bin: '408408', last4: '4081', brand: 'visa' },
      customer: { email: 'leak@example.com', phone: '08099999999' },
    },
  });

  const tx = (reference: string) => ctx.connection.collection('transactions').findOne({ reference });
  const webhookRow = (eventId: string) => ctx.connection.collection('webhookevents').findOne({ eventId });
  const balance = async (cookie: string[]) => (await ctx.agent.get('/i-one/wallet/balance').set('Cookie', cookie).expect(200)).body.balance;

  it('top-up for a player: quote, checkout, double tap, signed webhook credits once, debuggable from the DB', async () => {
    const player = await register('Tola');

    // Every user has a wallet now (created on first use).
    expect(await balance(player.cookie)).toBe(0);

    // The fee is shown before paying: ₦10,000 → ₦10,295.62.
    const quote = (await ctx.agent.get('/i-one/wallet/fund/quote?amount=1000000').set('Cookie', player.cookie).expect(200)).body;
    expect(quote).toEqual({ amount: 1_000_000, processingFee: 29_562, total: 1_029_562, provider: 'paystack' });
    await ctx.agent.get('/i-one/wallet/fund/quote?amount=5000').set('Cookie', player.cookie).expect(400); // under ₦100

    const first = (await ctx.agent.post('/i-one/wallet/fund').set('Cookie', player.cookie).send({ amount: 1_000_000 }).expect(201)).body;
    expect(first).toMatchObject({ status: 'PENDING', quote: { amount: 1_000_000, total: 1_029_562 } });
    expect(first.checkoutUrl).toContain(first.reference);
    // Fields app builds from before this release read.
    expect(first).toMatchObject({ authorizationUrl: first.checkoutUrl, amount: 1_000_000 });
    // Charged the total, with the reference in the metadata (never trusted, only informative).
    expect(mockPaystackService.initializeTransaction).toHaveBeenLastCalledWith(expect.any(String), 1_029_562, first.reference, {
      paymentType: 'WALLET_TOPUP',
      reference: first.reference,
    });

    // Double tap → the same checkout, no second charge.
    const again = (await ctx.agent.post('/i-one/wallet/fund').set('Cookie', player.cookie).send({ amount: 1_000_000 }).expect(201)).body;
    expect(again.reference).toBe(first.reference);

    // The payment record: a PENDING credit with every provider call, no secrets.
    const pending = await tx(first.reference);
    expect(pending).toMatchObject({ status: 'PENDING', paymentType: 'WALLET_TOPUP', method: 'PROVIDER', provider: 'paystack', amount: 1_000_000 });
    expect(pending?.apiCalls).toHaveLength(1);
    expect(pending?.apiCalls[0]).toMatchObject({ action: 'initialize', request: { amount: 1_029_562, reference: first.reference } });
    expect(JSON.stringify(pending)).not.toMatch(/@example\.com/);

    // Two deliveries at the same moment → credited once.
    const [a, b] = await Promise.all([webhook(charge(first.reference, 1_029_562)), webhook(charge(first.reference, 1_029_562))]);
    expect([a.status, b.status].every((s) => s === 200 || s === 201)).toBe(true);
    expect(await balance(player.cookie)).toBe(1_000_000);

    const paid = await tx(first.reference);
    expect(paid).toMatchObject({ status: 'SUCCESS', balanceAfter: 1_000_000, provider: 'paystack', channel: 'card' });
    const row = await webhookRow(first.reference);
    expect(row).toMatchObject({ outcome: 'CREDITED', paymentType: 'WALLET_TOPUP', processed: true, deliveries: 2, signatureValid: true });
    expect(row?.transactionIds.map(String)).toEqual([String(paid?._id)]);
    expect(JSON.stringify(row?.payload)).not.toMatch(/AUTH_secret_token|leak@example\.com|08099999999|408408/);
    expect(row?.payload.data.authorization).toMatchObject({ last4: '4081', brand: 'visa' });

    // i-One's side: + fee collected, − what Paystack charged.
    expect(await tx(`FEE_IN_${first.reference}`)).toMatchObject({ type: 'CREDIT', amount: 29_562, source: 'PROCESSING_FEE_COLLECTED' });
    expect(await tx(`FEE_OUT_${first.reference}`)).toMatchObject({ type: 'DEBIT', amount: 25_443, source: 'PAYSTACK_FEE' });

    // The app's history doesn't carry the provider internals.
    const history = (await ctx.agent.get('/i-one/wallet/transactions').set('Cookie', player.cookie).expect(200)).body.transactions;
    expect(history[0]).not.toHaveProperty('apiCalls');
    expect(history[0]).not.toHaveProperty('apiResponse');

    // Redelivered later → nothing credited again.
    await webhook(charge(first.reference, 1_029_562));
    expect(await balance(player.cookie)).toBe(1_000_000);
  });

  it('wrong amount → never credited, refunded, reason on the payment and the webhook row', async () => {
    const player = await register('Musa');
    const { reference } = (await ctx.agent.post('/i-one/wallet/fund').set('Cookie', player.cookie).send({ amount: 500_000 }).expect(201)).body;
    mockPaystackService.refundTransaction.mockClear();

    await webhook(charge(reference, 100_000));

    expect(await balance(player.cookie)).toBe(0);
    expect(mockPaystackService.refundTransaction).toHaveBeenCalledWith(reference, 100_000, expect.stringContaining('amount mismatch'));
    const failed = await tx(reference);
    expect(failed?.status).toBe('FAILED');
    expect(failed?.metadata.failureReason).toMatch(/amount mismatch: expected \d+, got 100000/);
    expect(failed?.apiCalls.map((c: { action: string }) => c.action)).toEqual(['initialize', 'refund']);
    expect(await webhookRow(reference)).toMatchObject({ outcome: 'REFUNDED', outcomeDetail: expect.stringMatching(/amount mismatch/) });
  });

  it('a bad signature is refused and kept (sanitised) for 30 days', async () => {
    const res = await webhook(charge('FORGED_REF', 999_999), false);
    expect(res.status).toBe(400);
    const rejected = await ctx.connection.collection('webhookevents').findOne({ signatureValid: false, 'payload.data.reference': 'FORGED_REF' });
    expect(rejected).toMatchObject({ outcome: 'REJECTED' });
    expect(JSON.stringify(rejected?.payload)).not.toMatch(/AUTH_secret_token/);
    expect(await tx('FORGED_REF')).toBeNull();
  });

  it('an old-format owner top-up (started before this release) still completes, stored sanitised', async () => {
    const owner = await register('Ifeanyi');
    const userId = new Types.ObjectId(owner.id);
    await ctx.connection.collection('users').updateOne({ _id: userId }, { $set: { isOwner: true } });
    const walletId = new Types.ObjectId();
    await ctx.connection.collection('wallets').insertOne({ _id: walletId, kind: 'OWNER', userId, balance: 0, status: 'ACTIVE', currency: 'NGN' });
    const reference = `FUND_${new Types.ObjectId()}`;
    await ctx.connection.collection('transactions').insertOne({
      walletId, userId, type: 'CREDIT', amount: 300_000, balanceBefore: 0, balanceAfter: 0, status: 'PENDING', source: 'WALLET_FUNDING', reference,
      createdAt: new Date(), updatedAt: new Date(),
    });

    const old = charge(reference, 300_000);
    await webhook({ ...old, data: { ...old.data, metadata: { type: 'WALLET_FUNDING', walletId: walletId.toString() } } });

    expect(await balance(owner.cookie)).toBe(300_000);
    const done = await tx(reference);
    expect(done?.status).toBe('SUCCESS');
    expect(JSON.stringify(done?.metadata)).not.toMatch(/AUTH_secret_token|leak@example\.com/);
    expect(await webhookRow(reference)).toMatchObject({ outcome: 'CREDITED', outcomeDetail: expect.stringMatching(/legacy top-up/) });
  });

  it('account deletion sends a player’s balance back to their card, then deletes', async () => {
    const player = await register('Ngozi');
    const top = async (amount: number) => {
      const { reference, quote } = (await ctx.agent.post('/i-one/wallet/fund').set('Cookie', player.cookie).send({ amount }).expect(201)).body;
      await webhook(charge(reference, quote.total));
      return reference as string;
    };
    const older = await top(200_000);
    const newer = await top(300_000);
    expect(await balance(player.cookie)).toBe(500_000);
    // Spend ₦500 so the balance isn't a round sum of top-ups (simulates PR B spending).
    const walletDoc = await ctx.connection.collection('wallets').findOne({ userId: new Types.ObjectId(player.id) });
    await ctx.connection.collection('wallets').updateOne({ _id: walletDoc?._id }, { $inc: { balance: -50_000 } });

    mockPaystackService.refundTransaction.mockClear();
    await ctx.agent.delete('/i-one/user/account').set('Cookie', player.cookie).expect((res) => expect([200, 201]).toContain(res.status));

    // ₦4,500: ₦3,000 from the newest top-up, ₦1,500 from the older one.
    expect(mockPaystackService.refundTransaction.mock.calls.map(([ref, amount]) => [ref, amount])).toEqual([
      [newer, 300_000],
      [older, 150_000],
    ]);
    const closed = await ctx.connection.collection('wallets').findOne({ _id: walletDoc?._id });
    expect(closed).toMatchObject({ balance: 0, status: 'CLOSED' });
    expect(await ctx.connection.collection('transactions').countDocuments({ walletId: walletDoc?._id, source: 'WALLET_REFUND' })).toBe(2);
    expect((await ctx.connection.collection('users').findOne({ _id: new Types.ObjectId(player.id) }))?.deletedAt).toBeTruthy();

    // A top-up paid after deletion (an old checkout page) is refunded, never credited.
    const lateRef = `WALLET_TOPUP_${new Types.ObjectId()}`;
    await ctx.connection.collection('transactions').insertOne({
      walletId: walletDoc?._id, type: 'CREDIT', amount: 100_000, balanceBefore: 0, balanceAfter: 0, status: 'PENDING', source: 'WALLET_FUNDING',
      reference: lateRef, paymentType: 'WALLET_TOPUP', method: 'PROVIDER', provider: 'paystack', metadata: { chargedAmount: 101_940, processingFee: 1_940 },
      createdAt: new Date(), updatedAt: new Date(),
    });
    await webhook(charge(lateRef, 101_940));
    expect((await ctx.connection.collection('wallets').findOne({ _id: walletDoc?._id }))?.balance).toBe(0);
    expect(await webhookRow(lateRef)).toMatchObject({ outcome: 'REFUNDED', outcomeDetail: 'wallet is CLOSED' });
  });
});
