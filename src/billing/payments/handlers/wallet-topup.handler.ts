import { HttpStatus, Injectable } from '@nestjs/common';
import { Types } from 'mongoose';
import { CustomHttpException, PaymentMethod, PaymentType, Transaction, TransactionSource } from '@app/common';
import { SettingsService } from 'src/settings/settings.service';
import { WalletService } from '../../services/wallet.service';
import { WalletRepository } from '../../repositories/wallet.repository';
import { grossUp } from '../../utils/processing-fee';
import { Bill, BillHandler, PaymentIntent } from '../payment.types';

// Kobo. Smallest top-up (₦100): below that the processing fee is most of it.
export const MIN_TOPUP = 10_000;

// The bill for topping up your own wallet (owners and players). The payer
// covers the provider's fee on top, so the wallet gets exactly the amount
// asked for: top up ₦10,000 → pay ₦10,295.62 → wallet +₦10,000. The strategy
// that pays it writes the transaction and ledger; nothing else to do once paid.
@Injectable()
export class WalletTopUpHandler implements BillHandler {
  readonly type = PaymentType.WALLET_TOPUP;
  // A top-up can't be paid from the wallet it fills.
  readonly allowedMethods = [PaymentMethod.PROVIDER];

  constructor(
    private readonly wallets: WalletService,
    private readonly walletRepository: WalletRepository,
    private readonly settings: SettingsService,
  ) {}

  // Same amount from the same user = the same open checkout.
  idempotencyKey(intent: PaymentIntent): string {
    return `wallet-topup:${intent.payer.userId}:${intent.amount}`;
  }

  async assertCanPay(intent: PaymentIntent): Promise<void> {
    if (!Number.isInteger(intent.amount) || intent.amount < MIN_TOPUP) {
      throw new CustomHttpException('The smallest top-up is ₦100', HttpStatus.BAD_REQUEST, { code: 'TOPUP_TOO_SMALL' });
    }
    const wallet = await this.wallets.getOrCreateWallet(intent.payer.userId);
    if (wallet.status !== 'ACTIVE') {
      throw new CustomHttpException('This wallet is not active', HttpStatus.BAD_REQUEST, { code: 'WALLET_INACTIVE' });
    }
  }

  async bill(intent: PaymentIntent): Promise<Bill> {
    const wallet = await this.wallets.getOrCreateWallet(intent.payer.userId);
    const { total, processingFee } = grossUp(intent.amount, await this.settings.getProcessingFeeConfig());
    return {
      type: this.type,
      payerId: intent.payer.userId,
      base: intent.amount,
      commission: 0,
      processingFee,
      total,
      payeeWalletId: wallet._id as Types.ObjectId,
      source: TransactionSource.WALLET_FUNDING,
      description: 'Wallet top-up',
    };
  }

  // For the app's "you'll pay ₦10,295.62" line before checkout.
  async quoteView(userId: Types.ObjectId, amount: number) {
    const intent = { type: this.type, method: PaymentMethod.PROVIDER, payer: { userId, email: '' }, amount };
    await this.assertCanPay(intent);
    const bill = await this.bill(intent);
    return { amount: bill.base, processingFee: bill.processingFee, total: bill.total };
  }

  // A top-up paid after the wallet was closed (account deleted) is sent back.
  async refuseReason(payment: Transaction): Promise<string | null> {
    const wallet = await this.walletRepository.findOne({ _id: payment.walletId });
    if (!wallet) return 'wallet no longer exists';
    return wallet.status === 'ACTIVE' ? null : `wallet is ${wallet.status}`;
  }

  // The credit is the whole point of a top-up, and the strategy wrote it.
  async onPaid(): Promise<void> {
    return;
  }
}
