import { createHmac } from 'crypto';
import { Types } from 'mongoose';
import { PLAYER_POSITION } from '@app/common';
import { WithdrawalService } from '../src/billing/services/withdrawal.service';
import { WalletPostingService } from '../src/billing/services/wallet-posting.service';
import { TransactionSource, TransactionType } from '@app/common/schemas/transaction.schema';
import { authCookie, createE2eTestApp, E2eTestApp, mockPaystackService } from './helpers/e2e-app';

// Withdrawals whose transfer fails give the money back — once — over real
// HTTP on the test Mongo (replica set), Paystack mocked, webhooks signed.
jest.setTimeout(180_000);

type Player = { id: string; cookie: string[] };

describe('withdrawals (e2e)', () => {
  let ctx: E2eTestApp;
  let phoneSeq = Math.floor(Math.random() * 80_000_000);

  beforeAll(async () => {
    ctx = await createE2eTestApp();
  });
  afterAll(async () => {
    await ctx?.close();
  });
  afterEach(() => {
    mockPaystackService.initiateTransfer.mockReset().mockResolvedValue({ status: 'pending' });
    mockPaystackService.verifyTransfer.mockReset().mockResolvedValue({ status: 'pending' });
  });

  const register = async (name: string, isOwner: boolean): Promise<Player> => {
    const suffix = new Types.ObjectId().toString();
    const body = {
      firstName: name, lastName: 'Test', nickname: `${name.toLowerCase()}_${suffix.slice(-6)}`,
      email: `${name.toLowerCase()}_${suffix}@example.com`, password: 'Password123!', phoneNumber: `080${String(10_000_000 + phoneSeq++)}`,
      address: '1 Test Street', position: PLAYER_POSITION.MIDFIELDER, location: { type: 'Point', coordinates: [3.3792, 6.5244] },
      height: 180, dateOfBirth: '1995-01-01T00:00:00.000Z', isOwner,
    };
    const reg = await ctx.agent.post('/i-one/user/register').send(body);
    if (reg.status !== 201) throw new Error(`register ${name}: ${reg.status} ${JSON.stringify(reg.body)}`);
    await ctx.connection.collection('users').updateOne({ _id: new Types.ObjectId(reg.body._id) }, { $set: { emailVerified: true, isOwner, ...(isOwner && { ownerOnboardingStatus: 'APPROVED' }) } });
    if (isOwner) {
      await ctx.connection.collection('verifications').insertOne({
        userId: new Types.ObjectId(reg.body._id), status: 'APPROVED', idType: 'NIN', idNumber: '1', address: 'x', frontUrl: 'x', backUrl: 'x', locationPictures: [], createdAt: new Date(), updatedAt: new Date(),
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
  const transferEvent = (event: string, reference: string) => ({ event, data: { reference, amount: 5_000_000, status: event.split('.')[1] } });
  const ok = (r: { status: number }) => expect([200, 201]).toContain(r.status);

  const wallet = (p: Player) => ctx.connection.collection('wallets').findOne({ userId: new Types.ObjectId(p.id) });
  const withdrawalRow = (reference: string) => ctx.connection.collection('transactions').findOne({ reference });
  const returnedRows = (reference: string) => ctx.connection.collection('transactions').countDocuments({ reference: `WITHDRAWAL_RETURNED_${reference}` });

  // A user with ₦100,000 in the wallet and a bank account.
  const withMoney = async (name: string, isOwner: boolean, earnings = 0) => {
    const p = await register(name, isOwner);
    await ctx.agent.get('/i-one/wallet/balance').set('Cookie', p.cookie).expect(200); // creates the wallet
    await ctx.connection.collection('wallets').updateOne({ userId: new Types.ObjectId(p.id) }, { $set: { balance: 10_000_000, earningsAvailable: earnings } });
    const bank = (await ctx.agent.post('/i-one/wallet/bank-accounts').set('Cookie', p.cookie).send({ accountNumber: '0123456789', bankCode: '058', bankName: 'GTB' }).expect(201)).body;
    return { ...p, bankId: bank._id as string };
  };
  const withdraw = (p: Player & { bankId: string }, amount: number, key?: string) => {
    const req = ctx.agent.post('/i-one/wallet/withdraw').set('Cookie', p.cookie);
    return (key ? req.set('Idempotency-Key', key) : req).send({ amount, bankAccountId: p.bankId });
  };
  const withdrawalRows = (p: Player) => ctx.connection.collection('transactions').countDocuments({ userId: new Types.ObjectId(p.id), source: 'WITHDRAWAL' });

  it('Paystack refuses and never created the transfer → 400, the money is back at once', async () => {
    const owner = await withMoney('Owner', true);
    mockPaystackService.initiateTransfer.mockRejectedValueOnce(Object.assign(new Error('Your balance is not enough'), { response: { status: 400 } }));
    mockPaystackService.verifyTransfer.mockResolvedValueOnce(null);
    const res = await withdraw(owner, 5_000_000).expect(400);
    expect(res.body.details).toMatchObject({ code: 'WITHDRAWAL_FAILED' });
    expect((await wallet(owner))?.balance).toBe(10_000_000);
    const { reference } = res.body.details;
    expect(await returnedRows(reference)).toBe(1);
    expect((await withdrawalRow(reference))?.metadata.transferStatus).toBe('FAILED');
  });

  it("Paystack can't be reached → pending; the check job returns it once Paystack says it failed", async () => {
    const owner = await withMoney('Owner2', true);
    mockPaystackService.initiateTransfer.mockRejectedValueOnce(new Error('ETIMEDOUT'));
    mockPaystackService.verifyTransfer.mockRejectedValueOnce(new Error('ETIMEDOUT'));
    const res = (await withdraw(owner, 5_000_000).expect(201)).body;
    expect(res).toMatchObject({ status: 'PENDING' });
    expect((await wallet(owner))?.balance).toBe(5_000_000); // set aside while unknown

    mockPaystackService.verifyTransfer.mockResolvedValue({ status: 'failed' });
    const jobs = ctx.app.get(WithdrawalService);
    await jobs.checkPendingTransfers(new Date(Date.now() + 16 * 60_000));
    await jobs.checkPendingTransfers(new Date(Date.now() + 26 * 60_000)); // again: nothing more
    expect((await wallet(owner))?.balance).toBe(10_000_000);
    expect(await returnedRows(res.reference)).toBe(1);
  });

  it('sent, then reversed by Paystack → returned once, even when the reversal arrives twice', async () => {
    const owner = await withMoney('Owner3', true);
    const res = (await withdraw(owner, 5_000_000).expect(201)).body;
    expect((await withdrawalRow(res.reference))?.metadata.transferStatus).toBe('PENDING');
    await webhook(transferEvent('transfer.success', res.reference)).expect(ok);
    expect((await withdrawalRow(res.reference))?.metadata.transferStatus).toBe('SUCCESS');
    expect((await wallet(owner))?.balance).toBe(5_000_000);

    await Promise.all([webhook(transferEvent('transfer.reversed', res.reference)), webhook(transferEvent('transfer.reversed', res.reference))]);
    expect((await wallet(owner))?.balance).toBe(10_000_000);
    expect(await returnedRows(res.reference)).toBe(1);
    expect((await withdrawalRow(res.reference))?.metadata.transferStatus).toBe('REVERSED');
  });

  it('a failed transfer delivered twice → one refund', async () => {
    const owner = await withMoney('Owner4', true);
    const res = (await withdraw(owner, 3_000_000).expect(201)).body;
    await webhook(transferEvent('transfer.failed', res.reference)).expect(ok);
    await webhook(transferEvent('transfer.failed', res.reference)).expect(ok);
    expect((await wallet(owner))?.balance).toBe(10_000_000);
    expect(await returnedRows(res.reference)).toBe(1);
  });

  describe('double spending and repeated requests', () => {
    it('two withdrawals at once that the balance only covers one of → exactly one goes through', async () => {
      const owner = await withMoney('Racer', true); // ₦100,000
      const results = await Promise.all([withdraw(owner, 8_000_000, 'race-key-one-1'), withdraw(owner, 8_000_000, 'race-key-two-2')]);

      const statuses = results.map((r) => r.status).sort();
      expect(statuses[0]).toBe(201);
      expect([400, 402]).toContain(statuses[1]); // read the new balance first (400), or lost inside the write (402)
      expect((await wallet(owner))?.balance).toBe(2_000_000);
      expect(await withdrawalRows(owner)).toBe(1);
      expect(mockPaystackService.initiateTransfer).toHaveBeenCalledTimes(1);
    });

    it('the same request sent twice at once (one Idempotency-Key) → one debit, one transfer, same answer', async () => {
      const owner = await withMoney('DoubleTap', true);
      const [a, b] = await Promise.all([withdraw(owner, 2_000_000, 'double-tap-key'), withdraw(owner, 2_000_000, 'double-tap-key')]);

      expect(a.status).toBe(201);
      expect(b.status).toBe(201);
      expect(a.body.reference).toBe(b.body.reference);
      expect([a.body.replayed, b.body.replayed].filter(Boolean)).toHaveLength(1);
      expect((await wallet(owner))?.balance).toBe(8_000_000);
      expect(await withdrawalRows(owner)).toBe(1);
      expect(mockPaystackService.initiateTransfer).toHaveBeenCalledTimes(1);
    });

    it('a retry later with the same key → the first withdrawal as it stands, even once the money is gone', async () => {
      const owner = await withMoney('Retrier', true);
      const first = (await withdraw(owner, 10_000_000, 'retry-key-123').expect(201)).body;
      await webhook(transferEvent('transfer.success', first.reference)).expect(ok);

      const again = (await withdraw(owner, 10_000_000, 'retry-key-123').expect(201)).body;
      expect(again).toMatchObject({ reference: first.reference, status: 'SUCCESS', replayed: true });
      expect((await wallet(owner))?.balance).toBe(0);
      expect(mockPaystackService.initiateTransfer).toHaveBeenCalledTimes(1);

      const reused = await withdraw(owner, 5_000_000, 'retry-key-123').expect(409);
      expect(reused.body.details).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    });

    it('a malformed key → 400 and nothing moves', async () => {
      const owner = await withMoney('BadKey', true);
      const res = await withdraw(owner, 1_000_000, 'short').expect(400);
      expect(res.body.details).toMatchObject({ code: 'INVALID_IDEMPOTENCY_KEY' });
      expect((await wallet(owner))?.balance).toBe(10_000_000);
    });

    it("money landing in an owner's wallet during a withdrawal no longer makes it fail", async () => {
      const owner = await withMoney('Busy', true);
      const w = await wallet(owner);
      const posting = ctx.app.get(WalletPostingService);
      const credit = () =>
        posting.post([{ walletId: w!._id as Types.ObjectId, type: TransactionType.CREDIT, amount: 1_000_000, source: TransactionSource.SESSION_PAYMENT, reference: `E2E_CREDIT_${new Types.ObjectId()}` }]);

      const [res] = await Promise.all([withdraw(owner, 3_000_000, 'busy-wallet-key'), credit(), credit()]);

      expect(res.status).toBe(201);
      expect((await wallet(owner))?.balance).toBe(10_000_000 - 3_000_000 + 2_000_000);
    });
  });

  it("an organiser's failed withdrawal gives back the balance and what they can withdraw", async () => {
    const organiser = await withMoney('Organiser', false, 10_000_000);
    const res = (await withdraw(organiser, 6_000_000).expect(201)).body;
    expect(await wallet(organiser)).toMatchObject({ balance: 4_000_000, earningsAvailable: 4_000_000 });
    await webhook(transferEvent('transfer.failed', res.reference)).expect(ok);
    expect(await wallet(organiser)).toMatchObject({ balance: 10_000_000, earningsAvailable: 10_000_000 });
    expect((await ctx.agent.get('/i-one/wallet/balance').set('Cookie', organiser.cookie).expect(200)).body.withdrawable).toBe(10_000_000);
  });
});
