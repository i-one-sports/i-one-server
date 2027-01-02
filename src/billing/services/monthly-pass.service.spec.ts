import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';
import { LOCATION_PRICING_OPTION, LOCATION_STATUS, LOCATION_TIER, MONTHLY_PASS_STATUS, PaymentMethod, PaymentType } from '@app/common';
import { TransactionSource } from '@app/common/schemas/transaction.schema';
import { PaystackService } from '@app/common/providers/paystack.service';
import { LocationRepository } from 'src/locations/locations.repository';
import { MonthlyPassRepository, MonthlyPassRow } from '../repositories/monthly-pass.repository';
import { PaymentIdempotencyKeyRepository } from '../repositories/payment-idempotency-key.repository';
import { MonthlyPassService, PassAlreadyPaidError } from './monthly-pass.service';
import { PlatformPostingService } from './platform-posting.service';
import { WalletService } from './wallet.service';
import { SessionRepository } from 'src/sessions/sessions.repository';

const DAY = 24 * 60 * 60 * 1000;

describe('MonthlyPassService', () => {
  const userId = new Types.ObjectId();
  const ownerId = new Types.ObjectId();
  const pitchId = new Types.ObjectId();
  const ownerWalletId = new Types.ObjectId();

  // ₦20,000 pass, 15% commission, ₦100 processing fee → player pays ₦23,100.
  const monthlyPitch = () => ({
    _id: pitchId, owner: ownerId, status: LOCATION_STATUS.ACTIVE, tier: LOCATION_TIER.PAID,
    pricingOption: LOCATION_PRICING_OPTION.MONTHLY, paymentPerPersonMonthly: 2_000_000, monthlyPassSalesPaused: false,
  });
  const pendingPass = (over: Partial<MonthlyPassRow> = {}): MonthlyPassRow => ({
    _id: new Types.ObjectId(), userId, locationId: pitchId, ownerId,
    baseAmount: 2_000_000, commissionAmount: 300_000, commissionPercentage: 15, processingFee: 10_000, amount: 2_310_000,
    status: MONTHLY_PASS_STATUS.PENDING, paymentReference: 'REF_1', previousReferences: [], expiresAt: new Date(Date.now() + 60_000),
    ...over,
  });

  let passes: Record<string, jest.Mock>;
  let locations: { findOne: jest.Mock };
  let paystack: Record<string, jest.Mock>;
  let keys: Record<string, jest.Mock>;
  let posting: Record<string, jest.Mock>;
  let wallets: Record<string, jest.Mock>;
  let sessions: Record<string, jest.Mock>;
  let orchestrator: { pay: jest.Mock; providerName: jest.Mock };
  let service: MonthlyPassService;

  beforeEach(() => {
    passes = {
      findByReference: jest.fn(),
      findOpenCheckout: jest.fn().mockResolvedValue(null),
      latestEndsAt: jest.fn().mockResolvedValue(null),
      transition: jest.fn(),
      create: jest.fn(),
      findOneAndUpdate: jest.fn().mockImplementation((_q, u) => Promise.resolve(u)),
      findRefundByPaidReference: jest.fn(),
      findLapsedLegacyCheckouts: jest.fn().mockResolvedValue([]),
    };
    locations = { findOne: jest.fn().mockResolvedValue(monthlyPitch()) };
    paystack = {
      initializeTransaction: jest.fn().mockResolvedValue({ authorization_url: 'https://pay/x', access_code: 'ac', reference: 'NEW' }),
      verifyTransaction: jest.fn().mockRejectedValue({ response: { status: 400 } }),
      refundTransaction: jest.fn().mockResolvedValue({ id: 77 }),
    };
    keys = {
      findOpen: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ _id: new Types.ObjectId() }),
      complete: jest.fn(), close: jest.fn(), closeByReference: jest.fn(),
    };
    posting = {
      priceShare: jest.fn().mockResolvedValue({ commissionPercentage: 15, commissionAmount: 300_000, processingFee: 10_000, amount: 2_310_000 }),
      postPlatformEntries: jest.fn(), postPaystackFee: jest.fn(),
    };
    wallets = {
      getWalletByUserId: jest.fn().mockResolvedValue({ _id: ownerWalletId }),
      creditWallet: jest.fn().mockResolvedValue({ _id: new Types.ObjectId() }),
    };
    sessions = { findOne: jest.fn(), placePassHold: jest.fn().mockResolvedValue(true), releasePassHold: jest.fn() };
    orchestrator = { pay: jest.fn(), providerName: jest.fn(() => 'paystack') } as never;
    service = new MonthlyPassService(
      passes as unknown as MonthlyPassRepository,
      locations as unknown as LocationRepository,
      paystack as unknown as PaystackService,
      keys as unknown as PaymentIdempotencyKeyRepository,
      posting as unknown as PlatformPostingService,
      wallets as unknown as WalletService,
      sessions as unknown as SessionRepository,
      orchestrator as never,
    );
  });

  const errorCode = async (promise: Promise<unknown>) =>
    promise.then(() => null, (e: { getResponse: () => { details?: { code?: string } } }) => e.getResponse().details?.code);

  describe('buy (through the PaymentOrchestrator)', () => {
    const user = { _id: userId, email: 'p@x.com' };
    const quote = { amount: 2_000_000, commission: 300_000, processingFee: 0, total: 2_300_000 };

    it('asks the orchestrator for a MONTHLY_PASS paid the chosen way (card by default)', async () => {
      orchestrator.pay.mockResolvedValue({ status: 'PENDING', reference: 'REF_1', checkoutUrl: 'https://pay/x', accessCode: 'ac', quote });
      passes.findByReference.mockResolvedValue(pendingPass());
      await service.buy(pitchId.toString(), user);
      expect(orchestrator.pay).toHaveBeenCalledWith({
        type: PaymentType.MONTHLY_PASS,
        method: PaymentMethod.PROVIDER,
        payer: { userId, email: 'p@x.com' },
        amount: 0,
        context: { locationId: pitchId.toString() },
      });
      await service.buy(pitchId.toString(), user, PaymentMethod.WALLET, 'S1');
      expect(orchestrator.pay).toHaveBeenLastCalledWith(expect.objectContaining({ method: PaymentMethod.WALLET, context: { locationId: pitchId.toString(), holdSessionId: 'S1' } }));
    });

    it('card: the checkout with the fields app builds before wallets read', async () => {
      orchestrator.pay.mockResolvedValue({ status: 'PENDING', reference: 'REF_1', checkoutUrl: 'https://pay/x', accessCode: 'ac', quote });
      const pass = pendingPass();
      passes.findByReference.mockResolvedValue(pass);
      await expect(service.buy(pitchId.toString(), user)).resolves.toEqual({
        status: 'PENDING', checkoutUrl: 'https://pay/x', authorizationUrl: 'https://pay/x', accessCode: 'ac', reference: 'REF_1',
        passId: pass._id.toString(), amount: 2_310_000, baseAmount: 2_000_000, commissionAmount: 300_000, processingFee: 10_000, expiresAt: pass.expiresAt,
      });
    });

    it('wallet: PAID with the pass', async () => {
      orchestrator.pay.mockResolvedValue({ status: 'PAID', reference: 'REF_1', quote });
      passes.findByReference.mockResolvedValue(pendingPass({ status: MONTHLY_PASS_STATUS.ACTIVE, method: PaymentMethod.WALLET }));
      await expect(service.buy(pitchId.toString(), user, PaymentMethod.WALLET)).resolves.toMatchObject({
        status: 'PAID', reference: 'REF_1', quote, pass: { state: 'ACTIVE', method: PaymentMethod.WALLET },
      });
    });

    it('an earlier checkout that turned out paid → "already paid" with that pass', async () => {
      orchestrator.pay.mockRejectedValue(new PassAlreadyPaidError(pendingPass({ status: MONTHLY_PASS_STATUS.ACTIVE })));
      await expect(service.buy(pitchId.toString(), user)).resolves.toMatchObject({ alreadyPaid: true, status: 'confirmed', pass: { state: 'ACTIVE' } });
    });

    it('prices: card adds the processing fee, the wallet does not', async () => {
      await expect(service.priceFor(2_000_000, PaymentMethod.PROVIDER)).resolves.toEqual({ baseAmount: 2_000_000, commissionPercentage: 15, commissionAmount: 300_000, processingFee: 10_000, amount: 2_310_000 });
      await expect(service.priceFor(2_000_000, PaymentMethod.WALLET)).resolves.toEqual({ baseAmount: 2_000_000, commissionPercentage: 15, commissionAmount: 300_000, processingFee: 0, amount: 2_300_000 });
    });

    it('refuses a pitch that is not monthly, and one with sales paused', async () => {
      locations.findOne.mockResolvedValue({ ...monthlyPitch(), pricingOption: LOCATION_PRICING_OPTION.HOURLY });
      expect(await errorCode(service.sellingPitch(pitchId.toString()))).toBe('NOT_A_MONTHLY_PITCH');
      locations.findOne.mockResolvedValue({ ...monthlyPitch(), monthlyPassSalesPaused: true });
      expect(await errorCode(service.sellingPitch(pitchId.toString()))).toBe('PASS_SALES_PAUSED');
    });

    it('activatePaid: dated 30 days, linked to its payment, once', async () => {
      const pass = pendingPass();
      const txId = new Types.ObjectId();
      passes.transition.mockImplementationOnce((_id, _from, update) => Promise.resolve({ ...pass, ...update })).mockResolvedValueOnce(null);
      const active = await service.activatePaid(pass, { reference: 'REF_1', transactionId: txId });
      expect(active).toMatchObject({ status: MONTHLY_PASS_STATUS.ACTIVE, paidReference: 'REF_1', transactionId: txId });
      expect(active!.endsAt!.getTime() - active!.startsAt!.getTime()).toBe(30 * DAY);
      await expect(service.activatePaid(pass, { reference: 'REF_1', transactionId: txId })).resolves.toBeNull();
    });
  });

  describe('confirmPass (webhook)', () => {
    it('activates for 30 days from now and posts the owner credit + platform entries', async () => {
      const pass = pendingPass();
      passes.findByReference.mockResolvedValue(pass);
      passes.transition.mockImplementation((_id, _from, update) => Promise.resolve({ ...pass, ...update }));

      const active = await service.confirmPass('REF_1', 2_310_000, 44_650);

      const update = passes.transition.mock.calls[0][2];
      expect(update.status).toBe(MONTHLY_PASS_STATUS.ACTIVE);
      expect(update.endsAt.getTime() - update.startsAt.getTime()).toBe(30 * DAY);
      expect(Math.abs(update.startsAt.getTime() - Date.now())).toBeLessThan(5_000);
      expect(wallets.creditWallet).toHaveBeenCalledWith(ownerWalletId, 2_000_000, TransactionSource.MONTHLY_PASS, 'REF_1', expect.any(Object));
      expect(posting.postPlatformEntries).toHaveBeenCalledWith(expect.objectContaining({ reference: 'REF_1', commissionAmount: 300_000, processingFee: 10_000, paystackFee: 44_650 }));
      expect(keys.closeByReference).toHaveBeenCalledWith('REF_1', 'PAID');
      expect(active?.status).toBe(MONTHLY_PASS_STATUS.ACTIVE);
    });

    it('renewing early queues the new pass after the current one (no lost days)', async () => {
      const currentEnds = new Date(Date.now() + 10 * DAY);
      passes.latestEndsAt.mockResolvedValue(currentEnds);
      const pass = pendingPass();
      passes.findByReference.mockResolvedValue(pass);
      passes.transition.mockImplementation((_id, _from, update) => Promise.resolve({ ...pass, ...update }));

      await service.confirmPass('REF_1', 2_310_000);
      const update = passes.transition.mock.calls[0][2];
      expect(update.startsAt).toEqual(currentEnds);
      expect(update.endsAt.getTime()).toBe(currentEnds.getTime() + 30 * DAY);
    });

    it('a redelivered webhook re-runs the (idempotent) postings and changes nothing else', async () => {
      passes.findByReference.mockResolvedValue(pendingPass({ status: MONTHLY_PASS_STATUS.ACTIVE, paidReference: 'REF_1' }));
      await service.confirmPass('REF_1', 2_310_000);
      expect(passes.transition).not.toHaveBeenCalled();
      expect(wallets.creditWallet).toHaveBeenCalledTimes(1);
      expect(paystack.refundTransaction).not.toHaveBeenCalled();
    });

    it('a second charge for a paid pass is recorded and refunded in full, never credited', async () => {
      const paid = pendingPass({ status: MONTHLY_PASS_STATUS.ACTIVE, paidReference: 'REF_OLD', paymentReference: 'REF_1' });
      passes.findByReference.mockResolvedValue(paid);
      passes.create.mockImplementation((doc) => Promise.resolve({ _id: new Types.ObjectId(), ...doc }));

      await service.confirmPass('REF_1', 2_310_000, 44_650);

      expect(passes.create.mock.calls[0][0]).toMatchObject({ duplicateOf: paid._id, paidReference: 'REF_1', paymentReference: 'EXTRA_REF_1', status: MONTHLY_PASS_STATUS.REFUND_PENDING });
      expect(paystack.refundTransaction).toHaveBeenCalledWith('REF_1', 2_310_000, expect.any(String));
      expect(posting.postPaystackFee).toHaveBeenCalledWith('REF_1', 44_650, expect.any(Object));
      expect(wallets.creditWallet).not.toHaveBeenCalled();
    });

    it('a payment landing after the checkout lapsed is refunded in full', async () => {
      const cancelled = pendingPass({ status: MONTHLY_PASS_STATUS.CANCELLED });
      passes.findByReference.mockResolvedValue(cancelled);
      passes.transition.mockImplementation((_id, _from, update) => Promise.resolve({ ...cancelled, ...update }));

      await service.confirmPass('REF_1', 2_310_000);
      expect(passes.transition).toHaveBeenCalledWith(cancelled._id, MONTHLY_PASS_STATUS.CANCELLED, expect.objectContaining({ status: MONTHLY_PASS_STATUS.REFUND_PENDING, paidReference: 'REF_1' }));
      expect(paystack.refundTransaction).toHaveBeenCalledWith('REF_1', 2_310_000, expect.any(String));
      expect(wallets.creditWallet).not.toHaveBeenCalled();
    });

    it('if the pitch stopped selling passes before the payment arrived, it is refunded', async () => {
      const pass = pendingPass();
      passes.findByReference.mockResolvedValue(pass);
      locations.findOne.mockResolvedValue({ ...monthlyPitch(), tier: LOCATION_TIER.FREE });
      passes.transition.mockImplementation((_id, _from, update) => Promise.resolve({ ...pass, ...update }));

      await service.confirmPass('REF_1', 2_310_000);
      expect(passes.transition.mock.calls[0][2].status).toBe(MONTHLY_PASS_STATUS.REFUND_PENDING);
      expect(paystack.refundTransaction).toHaveBeenCalled();
      expect(wallets.creditWallet).not.toHaveBeenCalled();
    });

    it('an amount that does not match is not activated (webhook fails, for a person to look at)', async () => {
      passes.findByReference.mockResolvedValue(pendingPass());
      await expect(service.confirmPass('REF_1', 100)).rejects.toBeInstanceOf(BadRequestException);
      expect(passes.transition).not.toHaveBeenCalled();
      expect(wallets.creditWallet).not.toHaveBeenCalled();
    });

    it('a refund request Paystack rejects is marked REFUND_FAILED', async () => {
      const cancelled = pendingPass({ status: MONTHLY_PASS_STATUS.CANCELLED });
      passes.findByReference.mockResolvedValue(cancelled);
      passes.transition.mockImplementation((_id, _from, update) => Promise.resolve({ ...cancelled, ...update }));
      paystack.refundTransaction.mockRejectedValue(new Error('nope'));
      await service.confirmPass('REF_1', 2_310_000);
      expect(passes.findOneAndUpdate).toHaveBeenCalledWith({ _id: cancelled._id }, { status: MONTHLY_PASS_STATUS.REFUND_FAILED });
    });
  });

  describe('refund webhooks', () => {
    it('refund.processed marks the row REFUNDED; unknown references are ignored', async () => {
      const row = pendingPass({ status: MONTHLY_PASS_STATUS.REFUND_PENDING, paidReference: 'REF_1' });
      passes.findRefundByPaidReference.mockResolvedValueOnce(row).mockResolvedValueOnce(null);
      await service.handleRefundWebhookEvent('refund.processed', 'REF_1');
      expect(passes.findOneAndUpdate).toHaveBeenCalledWith({ _id: row._id }, { status: MONTHLY_PASS_STATUS.REFUNDED, refundedAt: expect.any(Date) });
      await service.handleRefundWebhookEvent('refund.processed', 'SESSION_REF');
      expect(passes.findOneAndUpdate).toHaveBeenCalledTimes(1);
    });
  });

  describe('expiry job (legacy checkouts only)', () => {
    it('cancels a lapsed checkout Paystack has no payment for', async () => {
      const lapsed = pendingPass();
      passes.findLapsedLegacyCheckouts.mockResolvedValue([lapsed]);
      passes.transition.mockResolvedValue({ ...lapsed, status: MONTHLY_PASS_STATUS.CANCELLED });
      await service.expireLapsedCheckouts();
      expect(passes.transition).toHaveBeenCalledWith(lapsed._id, MONTHLY_PASS_STATUS.PENDING, { status: MONTHLY_PASS_STATUS.CANCELLED });
      expect(keys.closeByReference).toHaveBeenCalledWith('REF_1', 'EXPIRED');
    });

    it('leaves it for next minute when Paystack is unreachable', async () => {
      passes.findLapsedLegacyCheckouts.mockResolvedValue([pendingPass()]);
      paystack.verifyTransaction.mockRejectedValue(new Error('ETIMEDOUT'));
      await service.expireLapsedCheckouts();
      expect(passes.transition).not.toHaveBeenCalled();
    });
  });

  describe('buy-to-join (holdSessionId)', () => {
    const user = { _id: userId, email: 'p@x.com' };
    const sessionId = new Types.ObjectId();
    const openSession = (over: Record<string, unknown> = {}) => ({
      _id: sessionId, location: pitchId, requiresPass: true, status: 'OPEN', finished: false,
      startTime: new Date(Date.now() + 2 * DAY), members: [new Types.ObjectId()], ...over,
    });

    beforeEach(() => {
      passes.create.mockImplementation((doc) => Promise.resolve({ _id: new Types.ObjectId(), ...doc }));
      passes.findCovering = jest.fn().mockResolvedValue(null);
    });

    const pitch = () => monthlyPitch() as never;

    it.each([
      ['a session at another pitch', { location: new Types.ObjectId() }, 'SESSION_NOT_AT_PITCH'],
      ['a session that needs no pass', { requiresPass: false }, 'SESSION_DOES_NOT_NEED_PASS'],
      ['a session that has started', { startTime: new Date(Date.now() - 60_000) }, 'SESSION_CLOSED'],
      ['a session they are already in', { members: [userId] }, 'ALREADY_IN_SESSION'],
      ['a session beyond what a new pass would cover', { startTime: new Date(Date.now() + 31 * DAY) }, 'PASS_WOULD_NOT_COVER'],
    ])('refuses %s', async (_label, over, code) => {
      sessions.findOne.mockResolvedValue(openSession(over));
      expect(await errorCode(service.holdTarget(pitch(), sessionId.toString(), user._id))).toBe(code);
    });

    it('refuses when they already hold a pass covering it (join directly)', async () => {
      sessions.findOne.mockResolvedValue(openSession());
      passes.findCovering.mockResolvedValue(pendingPass({ status: MONTHLY_PASS_STATUS.ACTIVE }));
      expect(await errorCode(service.holdTarget(pitch(), sessionId.toString(), user._id))).toBe('ALREADY_HAS_PASS');
    });

    it('on payment: runs the join hook, then releases the hold; a failing hook never fails the payment', async () => {
      const pass = pendingPass({ holdSessionId: sessionId });
      passes.findByReference.mockResolvedValue(pass);
      passes.transition.mockImplementation((_id, _from, update) => Promise.resolve({ ...pass, ...update }));
      const hook = jest.fn().mockRejectedValue(new Error('session full'));
      service.onActivated(hook);

      const active = await service.confirmPass('REF_1', 2_310_000);

      expect(hook).toHaveBeenCalledWith(expect.objectContaining({ holdSessionId: sessionId, status: MONTHLY_PASS_STATUS.ACTIVE }));
      expect(active?.status).toBe(MONTHLY_PASS_STATUS.ACTIVE);
      expect(sessions.releasePassHold).toHaveBeenCalledWith(sessionId, pass._id);
    });

    it('a lapsed checkout releases its hold', async () => {
      const lapsed = pendingPass({ holdSessionId: sessionId });
      passes.findLapsedLegacyCheckouts.mockResolvedValue([lapsed]);
      passes.transition.mockResolvedValue({ ...lapsed, status: MONTHLY_PASS_STATUS.CANCELLED });
      await service.expireLapsedCheckouts();
      expect(sessions.releasePassHold).toHaveBeenCalledWith(sessionId, lapsed._id);
    });
  });
});
