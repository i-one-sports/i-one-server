import { HttpStatus, Injectable } from '@nestjs/common';
import { ClientSession, Types } from 'mongoose';
import { CustomHttpException, PaymentMethod, Transaction, TransactionSource, TransactionType, WalletBucket } from '@app/common';
import { WalletService } from '../../services/wallet.service';
import { Posting, WalletPostingService } from '../../services/wallet-posting.service';
import { Bill, BillPaymentStrategy, PaymentIntent, PaymentOutcome, RefundParts, toQuoteView } from '../payment.types';
import { reversalPostings } from './reversal';

// Pays a bill from the payer's i-One wallet balance, instantly, in ONE
// MongoDB transaction:
//   payer −(base + commission) · payee +base (held if the bill is held) ·
//   i-One +commission
// The payer's balance is checked inside that write, so two payments racing
// for the last ₦2,300 can't both succeed (the loser gets 402 with the
// shortfall). No processing fee: no provider is involved.
//
// The payment's record is the payee's credit row (reference = the payment
// reference), as with the provider strategy, so confirming and refunding find
// it the same way.
@Injectable()
export class WalletPaymentStrategy implements BillPaymentStrategy {
  readonly method = PaymentMethod.WALLET;

  constructor(
    private readonly wallets: WalletService,
    private readonly posting: WalletPostingService,
  ) {}

  async pay(bill: Bill, payer: PaymentIntent['payer'], reference: string): Promise<PaymentOutcome> {
    if (bill.processingFee !== 0 || bill.total !== bill.base + bill.commission) {
      throw new Error(`Wallet bill ${reference} must have no processing fee`);
    }
    const payerWallet = await this.wallets.getOrCreateWallet(payer.userId);
    if (payerWallet.status !== 'ACTIVE') {
      throw new CustomHttpException('Your wallet is not active', HttpStatus.BAD_REQUEST, { code: 'WALLET_INACTIVE' });
    }
    if ((payerWallet._id as Types.ObjectId).equals(bill.payeeWalletId)) {
      throw new CustomHttpException("You can't pay yourself from your own wallet", HttpStatus.BAD_REQUEST, { code: 'SAME_WALLET' });
    }
    const platform = await this.wallets.getPlatformWallet();
    const meta = { payment: reference, paymentType: String(bill.type) };

    const postings: Posting[] = [
      {
        walletId: payerWallet._id as Types.ObjectId,
        type: TransactionType.DEBIT,
        amount: bill.total,
        source: bill.source,
        reference: `${reference}_PAY`,
        description: bill.description,
        metadata: meta,
        initiatedBy: payer.userId,
      },
      {
        walletId: bill.payeeWalletId,
        type: TransactionType.CREDIT,
        amount: bill.base,
        source: bill.source,
        reference,
        bucket: bill.hold ? WalletBucket.HELD : WalletBucket.BALANCE,
        holdKey: bill.hold?.key,
        description: bill.description,
        initiatedBy: payer.userId,
        payment: { paymentType: bill.type, method: this.method },
        metadata: {
          chargedAmount: bill.total,
          commission: bill.commission,
          processingFee: 0,
          payerWalletId: String(payerWallet._id),
          ...bill.metadata,
        },
      },
    ];
    if (bill.commission > 0) {
      postings.push({
        walletId: platform._id as Types.ObjectId,
        type: TransactionType.CREDIT,
        amount: bill.commission,
        source: TransactionSource.PLATFORM_COMMISSION,
        reference: `COMMISSION_${reference}`,
        metadata: meta,
      });
    }
    await this.posting.post(postings);
    return { status: 'PAID', reference, quote: toQuoteView(bill) };
  }

  // Paid in pay(); nothing arrives later.
  async confirm(payment: Transaction): Promise<Types.ObjectId[]> {
    return [payment._id as Types.ObjectId];
  }

  // Back into the payer's wallet (for a payment that was never credited).
  async refund(payment: Transaction, amount: number | undefined, reason: string): Promise<void> {
    const total = amount ?? Number(payment.metadata?.chargedAmount ?? payment.amount);
    await this.posting.post([this.payerCredit(payment, total, reason)]);
  }

  // Payee and i-One give back, payer gets it — all in one transaction, so
  // there is nothing left for sendBack to do.
  async reverseLedger(payment: Transaction, parts: RefundParts, tx?: ClientSession): Promise<void> {
    const platform = await this.wallets.getPlatformWallet();
    await this.posting.post(
      [
        ...reversalPostings(payment, parts, platform._id as Types.ObjectId),
        this.payerCredit(payment, parts.entry + parts.commission, 'Refund'),
      ],
      tx,
    );
  }

  async sendBack(): Promise<void> {
    return;
  }

  private payerCredit(payment: Transaction, amount: number, reason: string): Posting {
    const payerWalletId = payment.metadata?.payerWalletId;
    if (!payerWalletId) throw new Error(`Wallet payment ${payment.reference} has no payer wallet`);
    return {
      walletId: new Types.ObjectId(String(payerWalletId)),
      type: TransactionType.CREDIT,
      amount,
      source: TransactionSource.TOURNAMENT_REFUND,
      reference: `REFUND_TO_WALLET_${payment.reference}`,
      description: `${reason}: ${payment.description ?? payment.reference}`,
      metadata: { payment: payment.reference, paymentType: String(payment.paymentType) },
    };
  }
}
