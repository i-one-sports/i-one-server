import { Types } from 'mongoose';
import { PaymentMethod, PaymentType, Transaction, TransactionSource } from '@app/common';
import { WalletTopUpHandler } from './wallet-topup.handler';

const userId = new Types.ObjectId();
const walletId = new Types.ObjectId();
const intent = (amount: number) => ({
  type: PaymentType.WALLET_TOPUP,
  method: PaymentMethod.PROVIDER,
  payer: { userId, email: 'ada@example.com' },
  amount,
});

describe('WalletTopUpHandler', () => {
  const wallets = { getOrCreateWallet: jest.fn() };
  const walletRepository = { findOne: jest.fn() };
  // Production defaults: 1.9% + ₦100 (waived under ₦2,500), capped at ₦2,000.
  const settings = { getProcessingFeeConfig: jest.fn().mockResolvedValue({ percent: 1.9, flat: 10_000, flatWaivedBelow: 250_000, cap: 200_000 }) };
  const handler = new WalletTopUpHandler(wallets as never, walletRepository as never, settings as never);

  beforeEach(() => {
    jest.clearAllMocks();
    wallets.getOrCreateWallet.mockResolvedValue({ _id: walletId, status: 'ACTIVE' });
  });

  it('is paid by card only — a top-up can not be paid from the wallet it fills', () => {
    expect(handler.allowedMethods).toEqual([PaymentMethod.PROVIDER]);
  });

  it('the payer covers the fee on top; the wallet gets exactly the amount', async () => {
    await expect(handler.bill(intent(1_000_000))).resolves.toMatchObject({
      base: 1_000_000, // ₦10,000 into the wallet
      processingFee: 29_562,
      total: 1_029_562, // ₦10,295.62 charged
      commission: 0,
      payeeWalletId: walletId,
      source: TransactionSource.WALLET_FUNDING,
    });
    await expect(handler.bill(intent(10_000))).resolves.toMatchObject({ total: 10_194 }); // ₦100 → ₦101.94 (flat fee waived)
    await expect(handler.bill(intent(20_000_000))).resolves.toMatchObject({ processingFee: 200_000 }); // capped at ₦2,000
  });

  it('the smallest top-up is ₦100, and the wallet must be active', async () => {
    await expect(handler.assertCanPay(intent(9_999))).rejects.toMatchObject({ response: expect.objectContaining({ details: { code: 'TOPUP_TOO_SMALL' } }) });
    wallets.getOrCreateWallet.mockResolvedValue({ _id: walletId, status: 'CLOSED' });
    await expect(handler.assertCanPay(intent(10_000))).rejects.toMatchObject({ response: expect.objectContaining({ details: { code: 'WALLET_INACTIVE' } }) });
  });

  it('same user + same amount = same checkout key', () => {
    expect(handler.idempotencyKey(intent(1_000_000))).toBe(`wallet-topup:${userId}:1000000`);
  });

  it('a top-up paid after the wallet closed is refused (the orchestrator refunds it)', async () => {
    walletRepository.findOne.mockResolvedValue({ status: 'CLOSED' });
    await expect(handler.refuseReason({ walletId } as Transaction)).resolves.toBe('wallet is CLOSED');
    walletRepository.findOne.mockResolvedValue({ status: 'ACTIVE' });
    await expect(handler.refuseReason({ walletId } as Transaction)).resolves.toBeNull();
  });

  it('describes the bill only: paying it, the transaction and the ledger are the strategy\'s job', async () => {
    await expect(handler.bill(intent(1_000_000))).resolves.toMatchObject({ type: PaymentType.WALLET_TOPUP, payerId: userId });
    await expect(handler.onPaid()).resolves.toBeUndefined();
  });
});
