import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ClientSession, Types } from 'mongoose';
import { PaymentMethod, PaymentType, Transaction, TransactionStatus, TransactionType, WalletBucket } from '@app/common';
import { TransactionRepository } from '../../repositories/transaction.repository';
import { WalletRepository } from '../../repositories/wallet.repository';
import { WalletService } from '../../services/wallet.service';
import { PlatformPostingService } from '../../services/platform-posting.service';
import { WalletPostingService } from '../../services/wallet-posting.service';
import { PaymentProviders } from '../providers/payment-providers';
import { ProviderCallError } from '../providers/payment-provider.interface';
import { Bill, BillPaymentStrategy, PaymentIntent, PaymentOutcome, RefundParts, toQuoteView } from '../payment.types';
import { reversalPostings } from './reversal';

// Pays a bill through the active PaymentProvider (Paystack today; any
// provider behind the PaymentProvider interface).
//
// pay:     writes the payment's transaction — a PENDING credit on the payee's
//          wallet, with the provider's name and every call made — then opens
//          the provider's checkout. Nothing moves yet.
// confirm: the provider confirmed the charge → the transaction is completed
//          in place and the ledger written: payee +base (held if the bill is
//          held), i-One +commission +processing fee −the provider's actual fee.
// refund / sendBack: back to the card/bank, through the provider that took it.
// reverseLedger: payee −entry, i-One −commission (before the money is sent).
@Injectable()
export class ProviderPaymentStrategy implements BillPaymentStrategy {
  readonly method = PaymentMethod.PROVIDER;

  constructor(
    private readonly providers: PaymentProviders,
    private readonly transactions: TransactionRepository,
    private readonly wallets: WalletRepository,
    private readonly walletService: WalletService,
    private readonly platformPosting: PlatformPostingService,
    private readonly posting: WalletPostingService,
  ) {}

  async pay(bill: Bill, payer: PaymentIntent['payer'], reference: string): Promise<PaymentOutcome> {
    const provider = this.providers.active();
    const wallet = await this.wallets.findOne({ _id: bill.payeeWalletId });
    if (!wallet) throw new NotFoundException('Wallet not found');

    const payment = await this.transactions.create({
      walletId: bill.payeeWalletId,
      userId: wallet.userId,
      type: TransactionType.CREDIT,
      amount: bill.base,
      balanceBefore: wallet.balance,
      balanceAfter: wallet.balance, // set to the real balance when confirmed
      status: TransactionStatus.PENDING,
      source: bill.source,
      reference,
      description: bill.description,
      initiatedBy: bill.payerId,
      paymentType: bill.type,
      method: this.method,
      provider: provider.name,
      ...(bill.hold && { holdKey: bill.hold.key, bucket: WalletBucket.HELD }),
      metadata: {
        chargedAmount: bill.total,
        commission: bill.commission,
        processingFee: bill.processingFee,
        ...bill.metadata,
      },
    });

    try {
      const { data, call } = await provider.initialize({
        email: payer.email,
        amount: bill.total,
        reference,
        metadata: { paymentType: bill.type, reference },
      });
      await this.transactions.recordApiCall(payment._id, call);
      return { status: 'PENDING', reference, checkoutUrl: data.checkoutUrl, accessCode: data.accessCode, quote: toQuoteView(bill) };
    } catch (error) {
      if (error instanceof ProviderCallError) await this.transactions.recordApiCall(payment._id, error.call);
      await this.transactions.failPending(payment._id, `Checkout could not be started: ${(error as Error).message}`);
      throw new BadRequestException((error as Error).message || 'Payment could not be started');
    }
  }

  async confirm(payment: Transaction, received: { fees?: number; channel?: string }): Promise<Types.ObjectId[]> {
    // Completes the PENDING row in place; a second run finds it done.
    const [credit] = await this.posting.post([
      {
        walletId: payment.walletId,
        type: TransactionType.CREDIT,
        amount: payment.amount,
        source: payment.source,
        reference: payment.reference,
        bucket: payment.holdKey ? WalletBucket.HELD : WalletBucket.BALANCE,
        holdKey: payment.holdKey,
        description: payment.description,
        metadata: payment.metadata,
        initiatedBy: payment.initiatedBy,
        payment: { paymentType: payment.paymentType as PaymentType, method: this.method, provider: payment.provider, channel: received.channel },
        completes: payment._id as Types.ObjectId,
      },
    ]);
    await this.platformPosting.postPlatformEntries({
      reference: payment.reference,
      commissionAmount: Number(payment.metadata?.commission ?? 0),
      processingFee: Number(payment.metadata?.processingFee ?? 0),
      paystackFee: received.fees,
      meta: { payment: payment.reference, paymentType: String(payment.paymentType) },
      sessionId: payment.sessionId,
    });
    return [credit._id as Types.ObjectId];
  }

  async reverseLedger(payment: Transaction, parts: RefundParts, tx?: ClientSession): Promise<void> {
    const platform = await this.walletService.getPlatformWallet();
    await this.posting.post(reversalPostings(payment, parts, platform._id as Types.ObjectId), tx);
  }

  // Retried by the refund job, so a refund the provider already accepted for
  // this payment (recorded in apiCalls) is never asked for twice.
  async sendBack(payment: Transaction, total: number, reason: string): Promise<void> {
    if (payment.apiCalls?.some((call) => call.action === 'refund' && !call.error)) return;
    await this.refund(payment, total, reason);
  }

  async refund(payment: Transaction, amount: number | undefined, reason: string): Promise<void> {
    const provider = this.providers.get(payment.provider ?? '');
    try {
      const { call } = await provider.refund({ reference: payment.reference, amount, reason });
      await this.transactions.recordApiCall(payment._id, call);
    } catch (error) {
      if (error instanceof ProviderCallError) await this.transactions.recordApiCall(payment._id, error.call);
      throw error;
    }
  }
}
