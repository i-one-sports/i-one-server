import { HttpStatus } from '@nestjs/common';
import { Types } from 'mongoose';
import {
  IDEMPOTENCY_STATUS,
  PaymentMethod,
  PaymentType,
  Transaction,
  TransactionSource,
  TransactionStatus,
  WebhookOutcome,
} from '@app/common';
import { WALLET_KIND } from '@app/common/schemas/wallet.schema';
import { PaymentOrchestrator } from './payment.orchestrator';
import { Bill, BillHandler, BillPaymentStrategy, PaymentIntent } from './payment.types';
import { ProviderEvent } from './providers/payment-provider.interface';

const userId = new Types.ObjectId();
const walletId = new Types.ObjectId();
const intent: PaymentIntent = {
  type: PaymentType.WALLET_TOPUP,
  method: PaymentMethod.PROVIDER,
  payer: { userId, email: 'ada@example.com' },
  amount: 1_000_000,
};
const bill: Bill = {
  type: PaymentType.WALLET_TOPUP,
  payerId: userId,
  base: 1_000_000,
  commission: 0,
  processingFee: 29_562,
  total: 1_029_562,
  payeeWalletId: walletId,
  source: TransactionSource.WALLET_FUNDING,
  description: 'Wallet top-up',
};

const pendingTx = (over: Partial<Transaction> = {}): Transaction =>
  ({
    _id: new Types.ObjectId(),
    walletId,
    amount: 1_000_000,
    reference: 'WALLET_TOPUP_1',
    status: TransactionStatus.PENDING,
    paymentType: PaymentType.WALLET_TOPUP,
    method: PaymentMethod.PROVIDER,
    provider: 'paystack',
    metadata: { chargedAmount: 1_029_562, processingFee: 29_562, commission: 0 },
    ...over,
  }) as unknown as Transaction;

const charge = (over: Partial<ProviderEvent> = {}): ProviderEvent => ({
  provider: 'paystack',
  event: 'charge.success',
  kind: 'charge.success',
  reference: 'WALLET_TOPUP_1',
  amount: 1_029_562,
  fees: 25_443,
  raw: {},
  ...over,
});

describe('PaymentOrchestrator', () => {
  let handler: { [K in keyof BillHandler]: K extends 'type' | 'allowedMethods' ? BillHandler[K] : jest.Mock };
  let strategy: { method: PaymentMethod; pay: jest.Mock; confirm: jest.Mock; refund: jest.Mock; reverseLedger: jest.Mock; sendBack: jest.Mock };
  let transactions: Record<string, jest.Mock>;
  let idempotencyKeys: Record<string, jest.Mock>;
  let walletRepository: { findOne: jest.Mock };
  let wallets: { debitWallet: jest.Mock; creditWallet: jest.Mock };
  let platformPosting: { postPaystackFee: jest.Mock };
  let providers: { find: jest.Mock; active: jest.Mock };
  let orchestrator: PaymentOrchestrator;

  const build = (handlers: BillHandler[] = [handler as unknown as BillHandler], strategies: BillPaymentStrategy[] = [strategy as unknown as BillPaymentStrategy]) =>
    new PaymentOrchestrator(
      handlers,
      strategies,
      transactions as never,
      idempotencyKeys as never,
      walletRepository as never,
      wallets as never,
      platformPosting as never,
      providers as never,
    );

  beforeEach(() => {
    handler = {
      type: PaymentType.WALLET_TOPUP,
      allowedMethods: [PaymentMethod.PROVIDER],
      idempotencyKey: jest.fn(() => `wallet-topup:${userId}:1000000`),
      assertCanPay: jest.fn().mockResolvedValue(undefined),
      bill: jest.fn().mockResolvedValue(bill),
      refuseReason: jest.fn().mockResolvedValue(null),
      onPaid: jest.fn().mockResolvedValue(undefined),
    };
    strategy = {
      method: PaymentMethod.PROVIDER,
      confirm: jest.fn(async (tx: Transaction) => [tx._id]),
      pay: jest.fn(async (_b: Bill, _p: PaymentIntent['payer'], reference: string) => ({
        status: 'PENDING',
        reference,
        checkoutUrl: 'https://checkout/x',
        accessCode: 'AC',
        quote: { amount: 1_000_000, commission: 0, processingFee: 29_562, total: 1_029_562 },
      })),
      refund: jest.fn().mockResolvedValue(undefined),
      reverseLedger: jest.fn().mockResolvedValue(undefined),
      sendBack: jest.fn().mockResolvedValue(undefined),
    };
    transactions = {
      findPayment: jest.fn().mockResolvedValue(null),
      failPending: jest.fn().mockResolvedValue(true),
      recordChannel: jest.fn().mockResolvedValue(undefined),
      claimRefund: jest.fn().mockResolvedValue(true),
      recordApiCall: jest.fn().mockResolvedValue(undefined),
      findRefundableTopUps: jest.fn().mockResolvedValue([]),
      claimPaymentRefund: jest.fn().mockResolvedValue(true),
      setRefundState: jest.fn().mockResolvedValue(true),
      recordRefundFailure: jest.fn().mockResolvedValue(undefined),
      findUnfinishedRefunds: jest.fn().mockResolvedValue([]),
    };
    idempotencyKeys = {
      findOpen: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ _id: new Types.ObjectId() }),
      complete: jest.fn().mockResolvedValue(undefined),
      close: jest.fn().mockResolvedValue(true),
      closeByReference: jest.fn().mockResolvedValue(undefined),
    };
    walletRepository = { findOne: jest.fn() };
    wallets = { debitWallet: jest.fn().mockResolvedValue({}), creditWallet: jest.fn().mockResolvedValue({}) };
    platformPosting = { postPaystackFee: jest.fn().mockResolvedValue(undefined) };
    providers = { find: jest.fn(), active: jest.fn(() => ({ name: 'paystack' })) };
    orchestrator = build();
  });

  describe('startup', () => {
    it('refuses to start when a PaymentType has no handler', () => {
      // Checked once every module has registered its handlers.
      expect(() => build([]).onApplicationBootstrap()).toThrow(/No payment handler for: WALLET_TOPUP, TOURNAMENT_ENTRY, MONTHLY_PASS/);
      const late = build();
      late.registerHandler({ ...handler, type: PaymentType.TOURNAMENT_ENTRY } as unknown as BillHandler);
      late.registerHandler({ ...handler, type: PaymentType.MONTHLY_PASS } as unknown as BillHandler);
      expect(() => late.onApplicationBootstrap()).not.toThrow();
    });

    it('refuses two handlers or strategies with the same key', () => {
      const h = handler as unknown as BillHandler;
      const s = strategy as unknown as BillPaymentStrategy;
      expect(() => build([h, h])).toThrow(/Two payment handlers/);
      expect(() => build([h], [s, s])).toThrow(/Two payment strategies/);
    });
  });

  describe('pay', () => {
    it('the handler builds the bill, the strategy for the chosen method pays it, one checkout', async () => {
      const outcome = await orchestrator.pay(intent);
      expect(outcome).toMatchObject({ status: 'PENDING', checkoutUrl: 'https://checkout/x', quote: { total: 1_029_562 } });
      expect(handler.assertCanPay).toHaveBeenCalledWith(intent);
      const [passedBill, payer, reference] = strategy.pay.mock.calls[0];
      expect(passedBill).toBe(bill);
      expect(payer).toBe(intent.payer);
      expect(reference).toMatch(/^WALLET_TOPUP_[0-9a-f-]{36}$/);
      expect(idempotencyKeys.complete).toHaveBeenCalledWith(expect.any(Types.ObjectId), expect.objectContaining({ reference }));
    });

    it('a method the purpose does not allow is refused before anything is written', async () => {
      await expect(orchestrator.pay({ ...intent, method: PaymentMethod.WALLET })).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST });
      expect(idempotencyKeys.create).not.toHaveBeenCalled();
      expect(strategy.pay).not.toHaveBeenCalled();
    });

    it('an allowed method with no strategy yet is refused', async () => {
      handler.allowedMethods.push(PaymentMethod.WALLET);
      await expect(orchestrator.pay({ ...intent, method: PaymentMethod.WALLET })).rejects.toMatchObject({
        response: expect.objectContaining({ details: { code: 'METHOD_NOT_AVAILABLE' } }),
      });
    });

    it('a double tap gets the same open checkout back, without a second checkout', async () => {
      idempotencyKeys.findOpen.mockResolvedValue({
        _id: new Types.ObjectId(),
        updatedAt: new Date(),
        response: { authorizationUrl: 'https://checkout/first', accessCode: 'AC1', reference: 'WALLET_TOPUP_1' },
      });
      transactions.findPayment.mockResolvedValue(pendingTx());

      await expect(orchestrator.pay(intent)).resolves.toMatchObject({
        status: 'PENDING',
        reference: 'WALLET_TOPUP_1',
        checkoutUrl: 'https://checkout/first',
        quote: { amount: 1_000_000, processingFee: 29_562, total: 1_029_562 },
      });
      expect(strategy.pay).not.toHaveBeenCalled();
    });

    it('a checkout still being opened → 409; an abandoned one is closed and a new one opened', async () => {
      idempotencyKeys.findOpen.mockResolvedValueOnce({ _id: new Types.ObjectId(), updatedAt: new Date() });
      await expect(orchestrator.pay(intent)).rejects.toMatchObject({ status: HttpStatus.CONFLICT });

      idempotencyKeys.findOpen.mockResolvedValueOnce({ _id: new Types.ObjectId(), updatedAt: new Date(Date.now() - 60 * 60 * 1000), response: { reference: 'OLD' } });
      await orchestrator.pay(intent);
      expect(idempotencyKeys.close).toHaveBeenCalledWith(expect.any(Types.ObjectId), IDEMPOTENCY_STATUS.EXPIRED);
      expect(strategy.pay).toHaveBeenCalledTimes(1);
    });

    it('a failed start frees the key so they can try again', async () => {
      strategy.pay.mockRejectedValue(new Error('provider down'));
      await expect(orchestrator.pay(intent)).rejects.toThrow('provider down');
      expect(idempotencyKeys.close).toHaveBeenCalledWith(expect.any(Types.ObjectId), IDEMPOTENCY_STATUS.FAILED);
    });
  });

  describe('confirm', () => {
    it('not one of ours → not handled (older flows take it)', async () => {
      await expect(orchestrator.confirm(charge())).resolves.toEqual({ handled: false });
    });

    it('decided by OUR record: the strategy writes the transaction + ledger, then the handler does its work', async () => {
      const tx = pendingTx();
      transactions.findPayment.mockResolvedValue(tx);
      const result = await orchestrator.confirm(charge());
      expect(strategy.confirm).toHaveBeenCalledWith(tx, { fees: 25_443 });
      expect(handler.onPaid).toHaveBeenCalledWith(tx);
      expect(strategy.confirm.mock.invocationCallOrder[0]).toBeLessThan(handler.onPaid.mock.invocationCallOrder[0]);
      expect(result).toMatchObject({ handled: true, outcome: WebhookOutcome.CREDITED, transactionIds: [tx._id] });
      expect(idempotencyKeys.closeByReference).toHaveBeenCalledWith('WALLET_TOPUP_1', IDEMPOTENCY_STATUS.PAID);
    });

    it('already confirmed → nothing credited again; the feature work is re-run (safe twice) to finish a stopped delivery', async () => {
      transactions.findPayment.mockResolvedValue(pendingTx({ status: TransactionStatus.SUCCESS }));
      await expect(orchestrator.confirm(charge())).resolves.toMatchObject({ outcome: WebhookOutcome.IGNORED, detail: 'already confirmed' });
      expect(strategy.confirm).not.toHaveBeenCalled();
      expect(handler.onPaid).toHaveBeenCalledTimes(1);
    });

    it('wrong amount → never credited, refunded once, with the reason recorded', async () => {
      const tx = pendingTx();
      transactions.findPayment.mockResolvedValue(tx);
      const result = await orchestrator.confirm(charge({ amount: 1_000_000 }));
      expect(handler.onPaid).not.toHaveBeenCalled();
      expect(transactions.failPending).toHaveBeenCalledWith(tx._id, 'amount mismatch: expected 1029562, got 1000000');
      expect(strategy.refund).toHaveBeenCalledWith(tx, 1_000_000, 'Refund: amount mismatch: expected 1029562, got 1000000');
      expect(platformPosting.postPaystackFee).toHaveBeenCalledWith('WALLET_TOPUP_1', 25_443, expect.any(Object));
      expect(result).toMatchObject({ outcome: WebhookOutcome.REFUNDED, detail: 'amount mismatch: expected 1029562, got 1000000' });
    });

    it('a redelivery after the refund went out does not refund again', async () => {
      transactions.findPayment.mockResolvedValue(pendingTx({ status: TransactionStatus.FAILED }));
      transactions.claimRefund.mockResolvedValue(false); // already claimed by the first attempt
      await orchestrator.confirm(charge());
      expect(strategy.refund).not.toHaveBeenCalled();
    });

    it('if the provider refuses the refund, the claim is released so the retry tries again', async () => {
      const tx = pendingTx();
      transactions.findPayment.mockResolvedValue(tx);
      handler.refuseReason.mockResolvedValue('wallet is CLOSED');
      strategy.refund.mockRejectedValue(new Error('provider down'));
      await expect(orchestrator.confirm(charge())).rejects.toThrow('provider down');
      expect(transactions.claimRefund).toHaveBeenLastCalledWith(tx._id, 1_029_562, -1_029_562);
    });

    it('a charge the handler refuses (closed wallet) is refunded', async () => {
      transactions.findPayment.mockResolvedValue(pendingTx());
      handler.refuseReason.mockResolvedValue('wallet is CLOSED');
      await expect(orchestrator.confirm(charge())).resolves.toMatchObject({ outcome: WebhookOutcome.REFUNDED, detail: 'wallet is CLOSED' });
      expect(handler.onPaid).not.toHaveBeenCalled();
    });

    it('an event from a different provider than the one that took the money is ignored', async () => {
      transactions.findPayment.mockResolvedValue(pendingTx());
      await expect(orchestrator.confirm(charge({ provider: 'other' }))).resolves.toMatchObject({ outcome: WebhookOutcome.IGNORED });
      expect(handler.onPaid).not.toHaveBeenCalled();
    });

    it('refund webhooks are recorded on the payment', async () => {
      const tx = pendingTx({ status: TransactionStatus.SUCCESS });
      transactions.findPayment.mockResolvedValue(tx);
      const result = await orchestrator.confirm(charge({ event: 'refund.failed', kind: 'refund', raw: { status: 'failed' } }));
      expect(transactions.recordApiCall).toHaveBeenCalledWith(tx._id, expect.objectContaining({ action: 'webhook:refund.failed', response: { status: 'failed' } }));
      expect(result).toMatchObject({ outcome: WebhookOutcome.FAILED });
    });
  });

  describe('refundPlayerBalance (account deletion)', () => {
    const topUp = (amount: number, refunded = 0) => pendingTx({ _id: new Types.ObjectId(), amount, status: TransactionStatus.SUCCESS, reference: `T_${amount}`, metadata: { refundedAmount: refunded } as Transaction['metadata'] });

    it('no player wallet, or empty → nothing to do', async () => {
      walletRepository.findOne.mockResolvedValue(null);
      await expect(orchestrator.refundPlayerBalance(userId, 'Account deleted')).resolves.toEqual({ refunded: 0 });
      walletRepository.findOne.mockResolvedValue({ _id: walletId, balance: 0, kind: WALLET_KIND.PLAYER });
      await expect(orchestrator.refundPlayerBalance(userId, 'Account deleted')).resolves.toEqual({ refunded: 0 });
    });

    it('₦4,500 left from a ₦3,000 and a ₦2,000 top-up → ₦3,000 + ₦1,500 back to the cards, newest first, debited first', async () => {
      walletRepository.findOne.mockResolvedValue({ _id: walletId, balance: 450_000, kind: WALLET_KIND.PLAYER });
      const newest = topUp(300_000);
      const older = topUp(200_000);
      transactions.findRefundableTopUps.mockResolvedValue([newest, older]);

      await expect(orchestrator.refundPlayerBalance(userId, 'Account deleted')).resolves.toEqual({ refunded: 450_000 });
      expect(strategy.refund.mock.calls.map(([tx, amount]) => [tx.reference, amount])).toEqual([
        ['T_300000', 300_000],
        ['T_200000', 150_000],
      ]);
      expect(wallets.debitWallet).toHaveBeenCalledWith(walletId, 300_000, TransactionSource.WALLET_REFUND, 'WALLET_REFUND_T_300000_0', expect.any(Object));
      expect(wallets.debitWallet.mock.invocationCallOrder[0]).toBeLessThan(strategy.refund.mock.invocationCallOrder[0]);
    });

    it('if the provider refuses, the money is put back and deletion stops (503)', async () => {
      walletRepository.findOne.mockResolvedValue({ _id: walletId, balance: 100_000, kind: WALLET_KIND.PLAYER });
      transactions.findRefundableTopUps.mockResolvedValue([topUp(300_000)]);
      strategy.refund.mockRejectedValue(new Error('provider down'));

      await expect(orchestrator.refundPlayerBalance(userId, 'Account deleted')).rejects.toMatchObject({ status: HttpStatus.SERVICE_UNAVAILABLE });
      expect(wallets.creditWallet).toHaveBeenCalledWith(walletId, 100_000, TransactionSource.WALLET_REFUND, 'WALLET_REFUND_T_300000_0_REVERSED', expect.any(Object));
    });

    it('a balance that did not come from top-ups can not be sent back automatically', async () => {
      walletRepository.findOne.mockResolvedValue({ _id: walletId, balance: 100_000, kind: WALLET_KIND.PLAYER });
      await expect(orchestrator.refundPlayerBalance(userId, 'Account deleted')).rejects.toThrow(/contact support/);
    });
  });

  describe('pay: a bill set aside but never paid is given back', () => {
    it('strategy refuses (e.g. wallet short) → handler.releaseBill, key closed, error passed on', async () => {
      handler.releaseBill = jest.fn().mockResolvedValue(undefined);
      orchestrator = build();
      strategy.pay.mockRejectedValueOnce(new Error('Not enough in the wallet'));
      await expect(orchestrator.pay(intent)).rejects.toThrow('Not enough in the wallet');
      expect(handler.releaseBill).toHaveBeenCalledWith(bill);
      expect(idempotencyKeys.close).toHaveBeenCalledWith(expect.anything(), IDEMPOTENCY_STATUS.FAILED);
    });

    it('wallet payment → PAID at once and the feature work runs straight away', async () => {
      strategy.pay.mockImplementationOnce(async (_b: Bill, _p: unknown, reference: string) => ({ status: 'PAID', reference, quote: {} }));
      const paid = pendingTx({ status: TransactionStatus.SUCCESS });
      transactions.findPayment.mockResolvedValue(paid);
      await expect(orchestrator.pay(intent)).resolves.toMatchObject({ status: 'PAID' });
      expect(handler.onPaid).toHaveBeenCalledWith(paid);
    });
  });

  describe('refundPayment (a confirmed payment, step by step)', () => {
    const paid = (over: Partial<Transaction> = {}) =>
      pendingTx({ status: TransactionStatus.SUCCESS, amount: 200_000, metadata: { commission: 30_000 }, ...over });

    it('claims once, takes it back in the ledger, then sends it to the payer — in that order', async () => {
      const tx = paid();
      transactions.findPayment.mockResolvedValueOnce(tx).mockResolvedValueOnce({ ...tx, refund: { state: 'CLAIMED', entry: 200_000, commission: 30_000, total: 230_000, reason: 'Tournament cancelled' } });
      await expect(orchestrator.refundPayment(tx.reference, { entry: 200_000, commission: 30_000 }, 'Tournament cancelled')).resolves.toBe(true);
      expect(transactions.claimPaymentRefund).toHaveBeenCalledWith(tx._id, expect.objectContaining({ state: 'CLAIMED', total: 230_000 }));
      expect(strategy.reverseLedger).toHaveBeenCalledWith(expect.objectContaining({ reference: tx.reference }), { entry: 200_000, commission: 30_000 });
      expect(strategy.sendBack).toHaveBeenCalledWith(expect.anything(), 230_000, 'Tournament cancelled');
      expect(strategy.reverseLedger.mock.invocationCallOrder[0]).toBeLessThan(strategy.sendBack.mock.invocationCallOrder[0]);
      expect(transactions.setRefundState).toHaveBeenLastCalledWith(tx._id, 'REVERSED', 'SENT', expect.any(Object));
    });

    it('already claimed by someone else → nothing moves', async () => {
      transactions.findPayment.mockResolvedValue(paid());
      transactions.claimPaymentRefund.mockResolvedValue(false);
      await expect(orchestrator.refundPayment('WALLET_TOPUP_1', { entry: 200_000, commission: 0 }, 'x')).resolves.toBe(false);
      expect(strategy.reverseLedger).not.toHaveBeenCalled();
    });

    it('never more than was paid', async () => {
      transactions.findPayment.mockResolvedValue(paid());
      await expect(orchestrator.refundPayment('WALLET_TOPUP_1', { entry: 200_001, commission: 0 }, 'x')).rejects.toThrow(/more than was paid/);
      await expect(orchestrator.refundPayment('WALLET_TOPUP_1', { entry: 0, commission: 30_001 }, 'x')).rejects.toThrow(/more than was paid/);
    });

    it('provider down after the ledger step → stays REVERSED with the error; the retry job only sends it', async () => {
      const tx = paid({ refund: { state: 'REVERSED', entry: 200_000, commission: 30_000, total: 230_000, reason: 'r' } as never });
      strategy.sendBack.mockRejectedValueOnce(new Error('provider down'));
      transactions.findUnfinishedRefunds.mockResolvedValue([tx]);
      await expect(orchestrator.continueRefunds()).resolves.toBe(0);
      expect(strategy.reverseLedger).not.toHaveBeenCalled();
      expect(transactions.recordRefundFailure).toHaveBeenCalledWith(tx._id, 'provider down');
      await expect(orchestrator.continueRefunds()).resolves.toBe(1);
      expect(transactions.setRefundState).toHaveBeenCalledWith(tx._id, 'REVERSED', 'SENT', expect.any(Object));
    });
  });

  describe('expire (a card checkout past its time)', () => {
    const verify = jest.fn();
    beforeEach(() => {
      providers.find.mockReturnValue({ name: 'paystack', verify });
      handler.releaseBill = jest.fn().mockResolvedValue(undefined);
      orchestrator = build();
    });

    it('asks the provider first: unpaid → FAILED and the bill released', async () => {
      transactions.findPayment.mockResolvedValue(pendingTx());
      verify.mockResolvedValue({ data: { status: 'abandoned', amount: 0 }, call: { action: 'verify', at: new Date(), durationMs: 1 } });
      await expect(orchestrator.expire('WALLET_TOPUP_1')).resolves.toBe('EXPIRED');
      expect(transactions.failPending).toHaveBeenCalled();
      expect(handler.releaseBill).toHaveBeenCalledWith({ base: 1_000_000, metadata: expect.any(Object) });
    });

    it('paid after all → confirmed as normal, nothing released', async () => {
      transactions.findPayment.mockResolvedValue(pendingTx());
      verify.mockResolvedValue({ data: { status: 'success', amount: 1_029_562, fees: 100 }, call: { action: 'verify', at: new Date(), durationMs: 1 } });
      await expect(orchestrator.expire('WALLET_TOPUP_1')).resolves.toBe('CONFIRMED');
      expect(strategy.confirm).toHaveBeenCalled();
      expect(handler.releaseBill).not.toHaveBeenCalled();
    });

    it("can't reach the provider → left for the next run", async () => {
      transactions.findPayment.mockResolvedValue(pendingTx());
      verify.mockRejectedValue(new Error('timeout'));
      await expect(orchestrator.expire('WALLET_TOPUP_1')).resolves.toBe('SKIPPED');
      expect(transactions.failPending).not.toHaveBeenCalled();
    });
  });

  describe('channel (how the payer paid inside the provider)', () => {
    it('reaches the strategy that writes the payment, and is kept on a refused charge too', async () => {
      transactions.findPayment.mockResolvedValue(pendingTx());
      await orchestrator.confirm(charge({ channel: 'bank_transfer' }));
      expect(strategy.confirm).toHaveBeenCalledWith(expect.anything(), { fees: 25_443, channel: 'bank_transfer' });

      transactions.findPayment.mockResolvedValue(pendingTx());
      await orchestrator.confirm(charge({ amount: 1, channel: 'card' }));
      expect(transactions.recordChannel).toHaveBeenCalledWith(expect.any(Types.ObjectId), 'card');
    });

    it('names the active provider for the app', () => {
      expect(orchestrator.providerName()).toBe('paystack');
    });
  });

  it('"checkout in progress" carries its code at the top level (older app builds) and in details', async () => {
    idempotencyKeys.create.mockRejectedValue({ code: 11000 });
    await expect(orchestrator.pay(intent)).rejects.toMatchObject({
      status: HttpStatus.CONFLICT,
      response: { code: 'CHECKOUT_IN_PROGRESS', details: { code: 'CHECKOUT_IN_PROGRESS' } },
    });
  });
});
