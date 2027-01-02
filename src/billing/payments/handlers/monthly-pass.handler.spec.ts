import { Types } from 'mongoose';
import { MONTHLY_PASS_STATUS, PaymentMethod, PaymentType, Transaction, TransactionSource } from '@app/common';
import { PassAlreadyPaidError } from '../../services/monthly-pass.service';
import { MonthlyPassHandler } from './monthly-pass.handler';

const userId = new Types.ObjectId();
const ownerId = new Types.ObjectId();
const pitchId = new Types.ObjectId();
const ownerWallet = new Types.ObjectId();
const passId = new Types.ObjectId();
const sessionId = new Types.ObjectId();

const pitch = { _id: pitchId, owner: ownerId, name: 'Lakowe Turf', paymentPerPersonMonthly: 2_000_000 };
// ₦20,000 pass: ₦23,000 from the wallet.
const walletPrice = { baseAmount: 2_000_000, commissionPercentage: 15, commissionAmount: 300_000, processingFee: 0, amount: 2_300_000 };
const intent = (method = PaymentMethod.WALLET, holdSessionId?: string) => ({
  type: PaymentType.MONTHLY_PASS,
  method,
  payer: { userId, email: 'p@x.com' },
  amount: 0,
  context: { locationId: pitchId.toString(), ...(holdSessionId && { holdSessionId }) },
});
const payment = (over = {}) => ({ _id: new Types.ObjectId(), reference: 'MONTHLY_PASS_1', metadata: { passId: passId.toString() }, ...over }) as unknown as Transaction;

describe('MonthlyPassHandler', () => {
  const orchestrator = { registerHandler: jest.fn(), expire: jest.fn() };
  const service = {
    sellingPitch: jest.fn(), holdTarget: jest.fn(), priceFor: jest.fn(), placeHold: jest.fn(), cancelPending: jest.fn(),
    checkoutInProgress: jest.fn(() => Object.assign(new Error('Checkout is being prepared'), { status: 409 })),
    findPaidReference: jest.fn(), confirmPass: jest.fn(), activatePaid: jest.fn(), releaseHold: jest.fn(),
    isMonthlyPitch: jest.fn().mockReturnValue(true),
  };
  const passes = { findOpenCheckout: jest.fn(), findById: jest.fn(), create: jest.fn(), transition: jest.fn() };
  const locations = { findOne: jest.fn().mockResolvedValue(pitch) };
  const wallets = { getOrCreateWallet: jest.fn().mockResolvedValue({ _id: ownerWallet }) };
  const handler = new MonthlyPassHandler(orchestrator as never, service as never, passes as never, locations as never, wallets as never);

  beforeEach(() => {
    jest.clearAllMocks();
    service.sellingPitch.mockResolvedValue(pitch);
    service.priceFor.mockResolvedValue(walletPrice);
    service.placeHold.mockResolvedValue(true);
    passes.findOpenCheckout.mockResolvedValue(null);
    passes.create.mockImplementation(async (doc: object) => ({ _id: passId, ...doc }));
  });

  it('registers itself; wallet or card; checkouts held 30 minutes', () => {
    handler.onModuleInit();
    expect(orchestrator.registerHandler).toHaveBeenCalledWith(handler);
    expect(handler.allowedMethods).toEqual([PaymentMethod.WALLET, PaymentMethod.PROVIDER]);
    expect(handler.checkoutTtlMs).toBe(30 * 60 * 1000);
  });

  it('bill: a PENDING pass at the wallet price with the payment reference; the owner is paid at once (not held)', async () => {
    const bill = await handler.bill(intent());
    expect(passes.create).toHaveBeenCalledWith(expect.objectContaining({
      userId, locationId: pitchId, ownerId, baseAmount: 2_000_000, processingFee: 0, amount: 2_300_000,
      status: MONTHLY_PASS_STATUS.PENDING, method: PaymentMethod.WALLET, paymentReference: bill.reference,
    }));
    expect(bill).toMatchObject({
      base: 2_000_000, commission: 300_000, processingFee: 0, total: 2_300_000,
      payeeWalletId: ownerWallet, source: TransactionSource.MONTHLY_PASS, metadata: { passId: passId.toString() },
    });
    expect(bill.hold).toBeUndefined();
    expect(bill.reference).toMatch(/^MONTHLY_PASS_/);
  });

  it('bill: buy-to-join holds the spot; a session that just filled cancels the pass (409 SESSION_FULL)', async () => {
    service.holdTarget.mockResolvedValue({ _id: sessionId });
    await handler.bill(intent(PaymentMethod.PROVIDER, sessionId.toString()));
    expect(service.placeHold).toHaveBeenCalledWith(sessionId, userId, passId, expect.any(Date));
    service.placeHold.mockResolvedValue(false);
    await expect(handler.bill(intent(PaymentMethod.PROVIDER, sessionId.toString()))).rejects.toMatchObject({ response: expect.objectContaining({ details: { code: 'SESSION_FULL' } }) });
    expect(service.cancelPending).toHaveBeenCalledWith(passId);
  });

  it('an earlier unpaid checkout: asked of the provider first — paid after all → already paid, no new pass', async () => {
    passes.findOpenCheckout.mockResolvedValue({ _id: passId, method: PaymentMethod.PROVIDER, paymentReference: 'OLD' });
    orchestrator.expire.mockResolvedValue('CONFIRMED');
    passes.findById.mockResolvedValue({ _id: passId, status: MONTHLY_PASS_STATUS.ACTIVE });
    await expect(handler.bill(intent())).rejects.toBeInstanceOf(PassAlreadyPaidError);
    expect(orchestrator.expire).toHaveBeenCalledWith('OLD');
    expect(passes.create).not.toHaveBeenCalled();
  });

  it('… not paid → expired (cancelled) and a new one opens; still pending (provider unreachable) → 409', async () => {
    passes.findOpenCheckout.mockResolvedValue({ _id: passId, method: PaymentMethod.PROVIDER, paymentReference: 'OLD' });
    orchestrator.expire.mockResolvedValue('EXPIRED');
    passes.findById.mockResolvedValueOnce({ _id: passId, status: MONTHLY_PASS_STATUS.CANCELLED });
    await expect(handler.bill(intent())).resolves.toMatchObject({ total: 2_300_000 });
    orchestrator.expire.mockResolvedValue('SKIPPED');
    passes.findById.mockResolvedValueOnce({ _id: passId, status: MONTHLY_PASS_STATUS.PENDING });
    await expect(handler.bill(intent())).rejects.toMatchObject({ status: 409 });
  });

  it('a legacy (Paystack-direct) unpaid checkout is checked and confirmed or cancelled the old way', async () => {
    const legacy = { _id: passId, paymentReference: 'LEGACY' };
    passes.findOpenCheckout.mockResolvedValue(legacy);
    service.findPaidReference.mockResolvedValue({ reference: 'LEGACY', amount: 2_310_000 });
    service.confirmPass.mockResolvedValue({ ...legacy, status: MONTHLY_PASS_STATUS.ACTIVE });
    await expect(handler.bill(intent())).rejects.toBeInstanceOf(PassAlreadyPaidError);
    service.findPaidReference.mockResolvedValue(null);
    passes.findById.mockResolvedValue({ _id: passId, status: MONTHLY_PASS_STATUS.CANCELLED });
    await handler.bill(intent());
    expect(service.cancelPending).toHaveBeenCalledWith(passId);
  });

  it('refuses a charge for a cancelled checkout, or a pitch that stopped selling', async () => {
    passes.findById.mockResolvedValue({ _id: passId, status: MONTHLY_PASS_STATUS.CANCELLED });
    await expect(handler.refuseReason(payment())).resolves.toMatch(/expired before the payment arrived/);
    passes.findById.mockResolvedValue({ _id: passId, status: MONTHLY_PASS_STATUS.PENDING, locationId: pitchId });
    service.isMonthlyPitch.mockReturnValueOnce(false);
    await expect(handler.refuseReason(payment())).resolves.toMatch(/stopped selling/);
    await expect(handler.refuseReason(payment())).resolves.toBeNull();
  });

  it('onPaid activates a pending pass once; releaseBill cancels it', async () => {
    const pending = { _id: passId, status: MONTHLY_PASS_STATUS.PENDING };
    passes.findById.mockResolvedValueOnce(pending).mockResolvedValueOnce({ ...pending, status: MONTHLY_PASS_STATUS.ACTIVE });
    const paid = payment();
    await handler.onPaid(paid);
    await handler.onPaid(paid);
    expect(service.activatePaid).toHaveBeenCalledTimes(1);
    expect(service.activatePaid).toHaveBeenCalledWith(pending, { reference: 'MONTHLY_PASS_1', transactionId: paid._id });
    await handler.releaseBill({ base: 2_000_000, metadata: { passId: passId.toString() } });
    expect(service.cancelPending).toHaveBeenCalledWith(passId);
  });

  it('a refused charge marks the pass REFUND_PENDING; refund events finish it', async () => {
    passes.findById.mockResolvedValue({ _id: passId });
    passes.transition.mockResolvedValueOnce(null).mockResolvedValueOnce({ _id: passId, status: MONTHLY_PASS_STATUS.REFUND_PENDING });
    await handler.onRefused(payment(), 'the pass checkout had expired');
    expect(passes.transition).toHaveBeenLastCalledWith(passId, MONTHLY_PASS_STATUS.CANCELLED, expect.objectContaining({ status: MONTHLY_PASS_STATUS.REFUND_PENDING, paidReference: 'MONTHLY_PASS_1' }));
    await handler.onRefundEvent(payment(), 'refund.processed');
    expect(passes.transition).toHaveBeenLastCalledWith(passId, MONTHLY_PASS_STATUS.REFUND_PENDING, { status: MONTHLY_PASS_STATUS.REFUNDED, refundedAt: expect.any(Date) });
  });
});
