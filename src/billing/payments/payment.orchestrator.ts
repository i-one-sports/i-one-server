import { BadRequestException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Types } from 'mongoose';
import {
  CustomHttpException,
  IDEMPOTENCY_STATUS,
  PaymentIdempotencyKey,
  PaymentMethod,
  PaymentType,
  Transaction,
  TransactionSource,
  TransactionStatus,
  WebhookOutcome,
} from '@app/common';
import { WALLET_KIND } from '@app/common/schemas/wallet.schema';
import { TransactionRepository } from '../repositories/transaction.repository';
import { PaymentIdempotencyKeyRepository } from '../repositories/payment-idempotency-key.repository';
import { WalletRepository } from '../repositories/wallet.repository';
import { WalletService } from '../services/wallet.service';
import { PlatformPostingService } from '../services/platform-posting.service';
import { ProviderEvent } from './providers/payment-provider.interface';
import {
  BILL_HANDLERS,
  BILL_PAYMENT_STRATEGIES,
  BillHandler,
  BillPaymentStrategy,
  PaymentIntent,
  PaymentOutcome,
} from './payment.types';

// An open checkout is handed back to repeat taps for this long.
const CHECKOUT_TTL_MS = 30 * 60 * 1000;
// A checkout still being created (no provider answer yet) after this long is abandoned.
const CHECKOUT_STUCK_MS = 2 * 60 * 1000;

export interface ConfirmResult {
  // false: not a payment made through the orchestrator (older flows handle it).
  handled: boolean;
  outcome?: WebhookOutcome;
  detail?: string;
  paymentType?: PaymentType;
  transactionIds?: Types.ObjectId[];
}

const isDuplicateKey = (error: unknown) => (error as { code?: number })?.code === 11000;

// The context of the payment strategies, and the only entry point for money:
//   Controller → PaymentOrchestrator → BillPaymentStrategy (→ PaymentProvider)
//   pay(intent)     → the BillHandler builds the bill (WHAT it's for); the
//                     strategy for the chosen method pays it (wallet or provider)
//   confirm(event)  → the provider says it was paid; checked against OUR
//                     record; the strategy writes the transaction + ledger,
//                     then the handler does the feature's own work
//   refund…         → the strategy sends it back the way it came
// Handlers and strategies are looked up by their own key (PaymentType /
// PaymentMethod) in maps built at startup; the app refuses to start if any
// PaymentType has no handler.
@Injectable()
export class PaymentOrchestrator {
  private readonly logger = new Logger(PaymentOrchestrator.name);
  private readonly handlers = new Map<PaymentType, BillHandler>();
  private readonly strategies = new Map<PaymentMethod, BillPaymentStrategy>();

  constructor(
    @Inject(BILL_HANDLERS) handlers: BillHandler[],
    @Inject(BILL_PAYMENT_STRATEGIES) strategies: BillPaymentStrategy[],
    private readonly transactions: TransactionRepository,
    private readonly idempotencyKeys: PaymentIdempotencyKeyRepository,
    private readonly walletRepository: WalletRepository,
    private readonly wallets: WalletService,
    private readonly platformPosting: PlatformPostingService,
  ) {
    for (const handler of handlers) {
      if (this.handlers.has(handler.type)) throw new Error(`Two payment handlers for ${handler.type}`);
      this.handlers.set(handler.type, handler);
    }
    for (const strategy of strategies) {
      if (this.strategies.has(strategy.method)) throw new Error(`Two payment strategies for ${strategy.method}`);
      this.strategies.set(strategy.method, strategy);
    }
    const missing = Object.values(PaymentType).filter((type) => !this.handlers.has(type));
    if (missing.length) throw new Error(`No payment handler for: ${missing.join(', ')}`);
  }

  // ─── Paying ──────────────────────────────────────────────────────────────
  async pay(intent: PaymentIntent): Promise<PaymentOutcome> {
    const handler = this.handlers.get(intent.type)!;
    if (!handler.allowedMethods.includes(intent.method)) {
      throw new CustomHttpException(`This can't be paid by ${intent.method}`, HttpStatus.BAD_REQUEST, { code: 'METHOD_NOT_ALLOWED' });
    }
    const strategy = this.strategies.get(intent.method);
    if (!strategy) {
      throw new CustomHttpException(`Paying by ${intent.method} isn't available yet`, HttpStatus.BAD_REQUEST, { code: 'METHOD_NOT_AVAILABLE' });
    }
    await handler.assertCanPay(intent);

    // One open checkout per thing being paid for: double taps, retries and
    // second devices get the same checkout back.
    const key = handler.idempotencyKey(intent);
    const open = await this.idempotencyKeys.findOpen(key);
    if (open) {
      const same = await this.sameCheckout(open);
      if (same) return same;
    }

    let record: PaymentIdempotencyKey;
    try {
      record = await this.idempotencyKeys.create({ key, status: IDEMPOTENCY_STATUS.STARTED });
    } catch (error) {
      if (isDuplicateKey(error)) throw this.checkoutInProgress();
      throw error;
    }

    try {
      const bill = await handler.bill(intent);
      const reference = `${intent.type}_${randomUUID()}`;
      const outcome = await strategy.pay(bill, intent.payer, reference);
      if (outcome.status === 'PENDING') {
        await this.idempotencyKeys.complete(record._id, {
          authorizationUrl: outcome.checkoutUrl,
          accessCode: outcome.accessCode,
          reference: outcome.reference,
        });
      } else {
        await this.idempotencyKeys.close(record._id, IDEMPOTENCY_STATUS.PAID);
      }
      return outcome;
    } catch (error) {
      await this.idempotencyKeys.close(record._id, IDEMPOTENCY_STATUS.FAILED); // let them try again
      throw error;
    }
  }

  // The open checkout for a repeat tap, or null (and the key closed) if it's
  // abandoned or already settled.
  private async sameCheckout(open: PaymentIdempotencyKey): Promise<PaymentOutcome | null> {
    const age = Date.now() - new Date(open.updatedAt ?? open.createdAt ?? 0).getTime();
    if (!open.response) {
      if (age <= CHECKOUT_STUCK_MS) throw this.checkoutInProgress();
    } else if (age <= CHECKOUT_TTL_MS) {
      const tx = await this.transactions.findPayment(open.response.reference);
      if (tx && tx.status === TransactionStatus.PENDING) {
        const meta = tx.metadata ?? {};
        return {
          status: 'PENDING',
          reference: tx.reference,
          checkoutUrl: open.response.authorizationUrl,
          accessCode: open.response.accessCode,
          quote: {
            amount: tx.amount,
            commission: Number(meta.commission ?? 0),
            processingFee: Number(meta.processingFee ?? 0),
            total: Number(meta.chargedAmount ?? tx.amount),
          },
        };
      }
    }
    await this.idempotencyKeys.close(open._id, IDEMPOTENCY_STATUS.EXPIRED);
    return null;
  }

  private checkoutInProgress() {
    return new CustomHttpException('A checkout for this is already being opened — try again in a moment', HttpStatus.CONFLICT, {
      code: 'CHECKOUT_IN_PROGRESS',
    });
  }

  // ─── Confirming ──────────────────────────────────────────────────────────
  // The provider says a charge succeeded. Where the money goes is decided by
  // OUR transaction for that reference — never by the webhook's metadata.
  async confirm(event: ProviderEvent): Promise<ConfirmResult> {
    if (!event.reference) return { handled: false };
    const tx = await this.transactions.findPayment(event.reference);
    if (!tx || !tx.paymentType) return { handled: false };
    const base = { handled: true, paymentType: tx.paymentType };

    if (tx.provider && tx.provider !== event.provider) {
      return { ...base, outcome: WebhookOutcome.IGNORED, detail: `payment belongs to ${tx.provider}, event came from ${event.provider}` };
    }
    if (event.kind === 'refund') return { ...base, ...(await this.recordRefundEvent(tx, event)) };
    if (event.kind !== 'charge.success') {
      return { ...base, outcome: WebhookOutcome.IGNORED, detail: `${event.event} needs no action` };
    }
    if (tx.status === TransactionStatus.SUCCESS) {
      return { ...base, outcome: WebhookOutcome.IGNORED, detail: 'already confirmed', transactionIds: [tx._id] };
    }

    const handler = this.handlers.get(tx.paymentType)!;
    const expected = Number(tx.metadata?.chargedAmount ?? tx.amount);
    const problem =
      tx.status !== TransactionStatus.PENDING
        ? `payment was already ${tx.status}`
        : event.amount !== expected
          ? `amount mismatch: expected ${expected}, got ${event.amount}`
          : await handler.refuseReason(tx);

    if (problem) {
      // Never credited: the charge goes straight back. Claimed before asking
      // the provider, so a redelivery after a later step failed can't refund
      // twice; released if the provider refuses, so the retry tries again.
      await this.transactions.failPending(tx._id, problem);
      const charged = event.amount ?? expected;
      if (await this.transactions.claimRefund(tx._id, 0, charged)) {
        try {
          await this.strategies.get(tx.method ?? PaymentMethod.PROVIDER)!.refund(tx, charged, `Refund: ${problem}`);
        } catch (error) {
          await this.transactions.claimRefund(tx._id, charged, -charged);
          throw error;
        }
      }
      // The provider's fee on a refunded charge is i-One's cost (idempotent on the reference).
      await this.platformPosting.postPaystackFee(tx.reference, event.fees, { refundedPayment: tx.reference });
      await this.idempotencyKeys.closeByReference(tx.reference, IDEMPOTENCY_STATUS.FAILED);
      this.logger.warn(`Payment ${tx.reference} refunded: ${problem}`);
      return { ...base, outcome: WebhookOutcome.REFUNDED, detail: problem };
    }

    // The strategy that took the money writes the transaction + ledger; then
    // the feature does its own work.
    const transactionIds = await this.strategies.get(tx.method ?? PaymentMethod.PROVIDER)!.confirm(tx, { fees: event.fees });
    await handler.onPaid(tx);
    await this.idempotencyKeys.closeByReference(tx.reference, IDEMPOTENCY_STATUS.PAID);
    return { ...base, outcome: WebhookOutcome.CREDITED, detail: `${tx.paymentType} ${tx.amount} credited`, transactionIds };
  }

  // A refund we asked for has moved on (processed / failed / needs
  // attention): recorded on the payment so it can be followed in the DB.
  private async recordRefundEvent(tx: Transaction, event: ProviderEvent): Promise<Omit<ConfirmResult, 'handled'>> {
    await this.transactions.recordApiCall(tx._id, {
      action: `webhook:${event.event}`,
      response: event.raw,
      at: new Date(),
      durationMs: 0,
    });
    const failed = event.event === 'refund.failed' || event.event === 'refund.needs-attention';
    return {
      outcome: failed ? WebhookOutcome.FAILED : WebhookOutcome.HANDLED,
      detail: `${event.event} for ${tx.paymentType} ${tx.reference}${failed ? ' — needs a person to follow up' : ''}`,
    };
  }

  // ─── Sending a player's balance back (account deletion) ──────────────────
  // A player can't withdraw, so on account deletion their balance goes back
  // to the cards it came from: newest top-ups first, at most what each top-up
  // put in (the processing fee is not returned). Each part is claimed and
  // debited before the refund is asked for, so a retry can never refund twice;
  // if the provider refuses, that part is put back and deletion stops.
  async refundPlayerBalance(userId: Types.ObjectId, reason: string): Promise<{ refunded: number }> {
    const wallet = await this.walletRepository.findOne({ userId, kind: WALLET_KIND.PLAYER });
    if (!wallet || wallet.balance <= 0) return { refunded: 0 };

    let remaining = wallet.balance;
    let refunded = 0;
    for (const topUp of await this.transactions.findRefundableTopUps(wallet._id)) {
      if (remaining <= 0) break;
      const already = Number(topUp.metadata?.refundedAmount ?? 0);
      const amount = Math.min(remaining, topUp.amount - already);
      if (amount <= 0) continue;
      if (!(await this.transactions.claimRefund(topUp._id, already, amount))) continue; // someone else is refunding it

      const reference = `WALLET_REFUND_${topUp.reference}_${already}`;
      await this.wallets.debitWallet(wallet._id, amount, TransactionSource.WALLET_REFUND, reference, { topUp: topUp.reference, reason });
      try {
        await this.strategies.get(topUp.method ?? PaymentMethod.PROVIDER)!.refund(topUp, amount, reason);
      } catch (error) {
        // Put the money back exactly as it was.
        await this.wallets.creditWallet(wallet._id, amount, TransactionSource.WALLET_REFUND, `${reference}_REVERSED`, { topUp: topUp.reference });
        await this.transactions.claimRefund(topUp._id, already + amount, -amount);
        throw new CustomHttpException(
          "We couldn't send your wallet balance back to your card just now. Please try again in a few minutes.",
          HttpStatus.SERVICE_UNAVAILABLE,
          { code: 'WALLET_REFUND_FAILED' },
        );
      }
      remaining -= amount;
      refunded += amount;
    }

    if (remaining > 0) {
      throw new BadRequestException(
        `₦${(remaining / 100).toLocaleString('en-NG')} of your wallet balance can't be sent back to a card automatically. Please contact support to delete your account.`,
      );
    }
    this.logger.log(`Sent ${refunded} kobo of player ${userId}'s wallet back to their card(s): ${reason}`);
    return { refunded };
  }
}
