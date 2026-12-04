import { Types } from 'mongoose';
import { PaymentMethod, PaymentType, Transaction, TransactionSource, TransactionType, WalletBucket } from '@app/common';
import { WalletPaymentStrategy } from './wallet-payment.strategy';
import { Bill } from '../payment.types';

const payerId = new Types.ObjectId();
const payerWalletId = new Types.ObjectId();
const organiserWalletId = new Types.ObjectId();
const platformWalletId = new Types.ObjectId();

// ₦2,000 share of a team's entry, 15% commission, from the wallet: ₦2,300.
const bill: Bill = {
  type: PaymentType.TOURNAMENT_ENTRY,
  payerId,
  base: 200_000,
  commission: 30_000,
  processingFee: 0,
  total: 230_000,
  payeeWalletId: organiserWalletId,
  source: TransactionSource.TOURNAMENT_ENTRY,
  description: 'Lekki Cup — Lions entry',
  hold: { key: 'tournament:t1' },
  metadata: { tournamentId: 't1', teamId: 'team1' },
};

describe('WalletPaymentStrategy (a BillPaymentStrategy)', () => {
  const wallets = {
    getOrCreateWallet: jest.fn(),
    getPlatformWallet: jest.fn().mockResolvedValue({ _id: platformWalletId }),
  };
  const posting = { post: jest.fn().mockResolvedValue([]) };
  const strategy = new WalletPaymentStrategy(wallets as never, posting as never);

  beforeEach(() => {
    jest.clearAllMocks();
    wallets.getOrCreateWallet.mockResolvedValue({ _id: payerWalletId, status: 'ACTIVE' });
  });

  it('pay: ONE posting set — payer −₦2,300, organiser +₦2,000 held, i-One +₦300 — and PAID at once', async () => {
    await expect(strategy.pay(bill, { userId: payerId, email: 'a@b.c' }, 'REF')).resolves.toEqual({
      status: 'PAID',
      reference: 'REF',
      quote: { amount: 200_000, commission: 30_000, processingFee: 0, total: 230_000 },
    });
    expect(posting.post).toHaveBeenCalledTimes(1);
    const [postings] = posting.post.mock.calls[0];
    expect(postings).toEqual([
      expect.objectContaining({ walletId: payerWalletId, type: TransactionType.DEBIT, amount: 230_000, reference: 'REF_PAY' }),
      expect.objectContaining({
        walletId: organiserWalletId,
        type: TransactionType.CREDIT,
        amount: 200_000,
        reference: 'REF', // the payment's record
        bucket: WalletBucket.HELD,
        holdKey: 'tournament:t1',
        payment: { paymentType: PaymentType.TOURNAMENT_ENTRY, method: PaymentMethod.WALLET },
        metadata: expect.objectContaining({ chargedAmount: 230_000, commission: 30_000, processingFee: 0, payerWalletId: String(payerWalletId), teamId: 'team1' }),
      }),
      expect.objectContaining({ walletId: platformWalletId, type: TransactionType.CREDIT, amount: 30_000, reference: 'COMMISSION_REF' }),
    ]);
  });

  it('pay: not enough in the wallet → the posting fails as a whole (nothing written) and the 402 reaches the caller', async () => {
    const short = Object.assign(new Error('Not enough in the wallet: ₦1,200 short'), { status: 402 });
    posting.post.mockRejectedValueOnce(short);
    await expect(strategy.pay(bill, { userId: payerId, email: 'a@b.c' }, 'REF')).rejects.toBe(short);
  });

  it('pay: refuses a bill with a processing fee, an inactive wallet, or paying yourself', async () => {
    await expect(strategy.pay({ ...bill, processingFee: 4_455, total: 234_455 }, { userId: payerId, email: '' }, 'R')).rejects.toThrow(/no processing fee/);
    wallets.getOrCreateWallet.mockResolvedValueOnce({ _id: payerWalletId, status: 'CLOSED' });
    await expect(strategy.pay(bill, { userId: payerId, email: '' }, 'R')).rejects.toMatchObject({ response: expect.objectContaining({ details: { code: 'WALLET_INACTIVE' } }) });
    wallets.getOrCreateWallet.mockResolvedValueOnce({ _id: organiserWalletId, status: 'ACTIVE' });
    await expect(strategy.pay(bill, { userId: payerId, email: '' }, 'R')).rejects.toMatchObject({ response: expect.objectContaining({ details: { code: 'SAME_WALLET' } }) });
    expect(posting.post).not.toHaveBeenCalled();
  });

  it('reverseLedger: organiser −entry from held, i-One −commission, payer +both — in one posting set', async () => {
    const payment = {
      _id: new Types.ObjectId(),
      walletId: organiserWalletId,
      reference: 'REF',
      amount: 200_000,
      holdKey: 'tournament:t1',
      paymentType: PaymentType.TOURNAMENT_ENTRY,
      metadata: { payerWalletId: String(payerWalletId), commission: 30_000 },
    } as unknown as Transaction;
    await strategy.reverseLedger(payment, { entry: 200_000, commission: 30_000 });
    const [postings] = posting.post.mock.calls[0];
    expect(postings).toEqual([
      expect.objectContaining({ walletId: organiserWalletId, type: TransactionType.DEBIT, amount: 200_000, bucket: WalletBucket.HELD, reference: 'REFUND_REF' }),
      expect.objectContaining({ walletId: platformWalletId, type: TransactionType.DEBIT, amount: 30_000, reference: 'COMMISSION_REVERSAL_REF' }),
      expect.objectContaining({ walletId: payerWalletId, type: TransactionType.CREDIT, amount: 230_000, reference: 'REFUND_TO_WALLET_REF' }),
    ]);
  });

  it('reverseLedger: entry only (team withdrew) → i-One keeps its commission', async () => {
    const payment = {
      walletId: organiserWalletId,
      reference: 'REF',
      holdKey: 'tournament:t1',
      metadata: { payerWalletId: String(payerWalletId) },
    } as unknown as Transaction;
    await strategy.reverseLedger(payment, { entry: 200_000, commission: 0 });
    const [postings] = posting.post.mock.calls[0];
    expect(postings).toHaveLength(2);
    expect(postings[1]).toMatchObject({ walletId: payerWalletId, amount: 200_000 });
  });
});
