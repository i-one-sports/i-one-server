import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';
import { PaymentMethod, PaymentType, Transaction, TransactionSource, TransactionStatus, TransactionType } from '@app/common';
import { ProviderPaymentStrategy } from './provider-payment.strategy';
import { ProviderCallError } from '../providers/payment-provider.interface';
import { Bill } from '../payment.types';

const userId = new Types.ObjectId();
const walletId = new Types.ObjectId();
const payer = { userId, email: 'ada@example.com' };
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
const call = { action: 'initialize', at: new Date(), durationMs: 5 };

describe('ProviderPaymentStrategy (a BillPaymentStrategy)', () => {
  const provider = { name: 'paystack', initialize: jest.fn(), refund: jest.fn() };
  const providers = { active: jest.fn(() => provider), get: jest.fn(() => provider) };
  const transactions = { create: jest.fn(), recordApiCall: jest.fn(), failPending: jest.fn() };
  const wallets = { findOne: jest.fn() };
  const walletService = { creditWallet: jest.fn() };
  const platformPosting = { postPlatformEntries: jest.fn() };
  const posting = { post: jest.fn() };
  const strategy = new ProviderPaymentStrategy(
    providers as never,
    transactions as never,
    wallets as never,
    walletService as never,
    platformPosting as never,
    posting as never,
  );
  const txId = new Types.ObjectId();

  beforeEach(() => {
    jest.clearAllMocks();
    wallets.findOne.mockResolvedValue({ _id: walletId, userId, balance: 250_000 });
    transactions.create.mockImplementation(async (doc: object) => ({ _id: txId, ...doc }));
    provider.initialize.mockResolvedValue({ data: { checkoutUrl: 'https://checkout/x', accessCode: 'AC', reference: 'R' }, call });
  });

  it('pay: writes the PENDING payment record (provider named), opens the checkout, records the call', async () => {
    await expect(strategy.pay(bill, payer, 'R')).resolves.toEqual({
      status: 'PENDING',
      reference: 'R',
      checkoutUrl: 'https://checkout/x',
      accessCode: 'AC',
      quote: { amount: 1_000_000, commission: 0, processingFee: 29_562, total: 1_029_562 },
    });
    expect(transactions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        walletId,
        type: TransactionType.CREDIT,
        amount: 1_000_000,
        status: TransactionStatus.PENDING,
        reference: 'R',
        paymentType: PaymentType.WALLET_TOPUP,
        method: PaymentMethod.PROVIDER,
        provider: 'paystack',
        initiatedBy: userId,
        metadata: { chargedAmount: 1_029_562, commission: 0, processingFee: 29_562 },
      }),
    );
    expect(provider.initialize).toHaveBeenCalledWith({ email: 'ada@example.com', amount: 1_029_562, reference: 'R', metadata: { paymentType: 'WALLET_TOPUP', reference: 'R' } });
    expect(transactions.recordApiCall).toHaveBeenCalledWith(txId, call);
  });

  it('pay: the provider refusing leaves the record FAILED with the failed call on it, and a 400', async () => {
    const failed = { ...call, error: 'Invalid key', httpStatus: 401 };
    provider.initialize.mockRejectedValue(new ProviderCallError('Invalid key', failed));
    await expect(strategy.pay(bill, payer, 'R')).rejects.toBeInstanceOf(BadRequestException);
    expect(transactions.recordApiCall).toHaveBeenCalledWith(txId, failed);
    expect(transactions.failPending).toHaveBeenCalledWith(txId, 'Checkout could not be started: Invalid key');
  });

  it('confirm: completes the payment record in place and writes the ledger (payee, commission, fees)', async () => {
    const creditId = new Types.ObjectId();
    posting.post.mockResolvedValue([{ _id: creditId }]);
    const payment = {
      _id: txId,
      walletId,
      amount: 1_000_000,
      source: TransactionSource.WALLET_FUNDING,
      reference: 'R',
      paymentType: PaymentType.WALLET_TOPUP,
      initiatedBy: userId,
      metadata: { chargedAmount: 1_029_562, commission: 0, processingFee: 29_562 },
    } as unknown as Transaction;

    await expect(strategy.confirm(payment, { fees: 25_443 })).resolves.toEqual([creditId]);
    expect(posting.post).toHaveBeenCalledWith([
      expect.objectContaining({
        walletId,
        type: TransactionType.CREDIT,
        amount: 1_000_000,
        reference: 'R',
        bucket: 'BALANCE',
        completes: txId,
        payment: { paymentType: PaymentType.WALLET_TOPUP, method: PaymentMethod.PROVIDER, provider: undefined },
      }),
    ]);
    expect(platformPosting.postPlatformEntries).toHaveBeenCalledWith({
      reference: 'R',
      commissionAmount: 0,
      processingFee: 29_562,
      paystackFee: 25_443,
      meta: { payment: 'R', paymentType: 'WALLET_TOPUP' },
      sessionId: undefined,
    });
  });

  it('refund: back through the provider that took the money, call recorded', async () => {
    const refundCall = { action: 'refund', at: new Date(), durationMs: 3 };
    provider.refund.mockResolvedValue({ data: { status: 'pending' }, call: refundCall });
    await strategy.refund({ _id: txId, reference: 'R', provider: 'paystack' } as unknown as Transaction, 500_000, 'Account deleted');
    expect(providers.get).toHaveBeenCalledWith('paystack');
    expect(provider.refund).toHaveBeenCalledWith({ reference: 'R', amount: 500_000, reason: 'Account deleted' });
    expect(transactions.recordApiCall).toHaveBeenCalledWith(txId, refundCall);
  });
});
