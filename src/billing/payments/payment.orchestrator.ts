import { BadRequestException, ConflictException, HttpStatus, Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Types } from 'mongoose';
import {
  CustomHttpException,
  IDEMPOTENCY_STATUS,
  PaymentIdempotencyKey,
  PaymentMethod,
  PaymentRefundState,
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
import { PaymentProviders } from './providers/payment-providers';
import {
  BILL_HANDLERS,
  BILL_PAYMENT_STRATEGIES,
  BillHandler,
  BillPaymentStrategy,
  Bill,
  PaymentIntent,
  PaymentOutcome,
  RefundParts,
} from './payment.types';

// An open checkout is handed back to repeat taps for this long.
const CHECKOUT_TTL_MS = 30 * 60 * 1000;
// A checkout still being created (no provider answer yet) after this long is abandoned.
const CHECKOUT_STUCK_MS = 2 * 60 * 1000;
// A refund step that hasn't moved for this long is picked up by the retry job.
const REFUND_STUCK_MS = 2 * 60 * 1000;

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
// PaymentType has no handler. Handlers outside the billing module (e.g.
// tournaments) register themselves with registerHandler().
@Injectable()
export class PaymentOrchestrator implements OnApplicationBootstrap {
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
    private readonly providers: PaymentProviders,
  ) {
    for (const handler of handlers) this.registerHandler(handler);
    for (const strategy of strategies) {
      if (this.strategies.has(strategy.method)) throw new Error(`Two payment strategies for ${strategy.method}`);
      this.strategies.set(strategy.method, strategy);
    }
  }

  // The provider new PROVIDER payments go through (e.g. 'paystack'), so the
  // app can label the button ("Pay with Paystack") without hard-coding it.
  providerName(): string {
    return this.providers.active().name;
  }

  registerHandler(handler: BillHandler): void {
    if (this.handlers.has(handler.type)) throw new Error(`Two payment handlers for ${handler.type}`);
    this.handlers.set(handler.type, handler);
  }

  // Every module has registered by now: a payment type nobody handles stops
  // the app at deploy, never at a customer's checkout.
  onApplicationBootstrap(): void {
    const missing = Object.values(PaymentType).filter((type) => !this.handlers.has(type));
    if (missing.length) throw new Error(`No payment handler for: ${missing.join(', ')}`);
  }

  private handler(type: PaymentType): BillHandler {
    const handler = this.handlers.get(type);
    if (!handler) throw new Error(`No payment handler for ${type}`);
    return handler;
  }

  private strategyFor(payment: Transaction): BillPaymentStrategy {
    return this.strategies.get(payment.method ?? PaymentMethod.PROVIDER)!;
  }

  // ─── Paying ──────────────────────────────────────────────────────────────
  async pay(intent: PaymentIntent): Promise<PaymentOutcome> {
    const handler = this.handler(intent.type);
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

    let bill: Bill | undefined;
    let outcome: PaymentOutcome;
    try {
      bill = await handler.bill(intent);
      const reference = bill.reference ?? `${intent.type}_${randomUUID()}`;
      outcome = await strategy.pay(bill, intent.payer, reference);
    } catch (error) {
      // Nothing was paid: give back anything the bill set aside.
      if (bill) await handler.releaseBill?.(bill);
      await this.idempotencyKeys.close(record._id, IDEMPOTENCY_STATUS.FAILED); // let them try again
      throw error;
    }

    if (outcome.status === 'PENDING') {
      await this.idempotencyKeys.complete(record._id, {
        authorizationUrl: outcome.checkoutUrl,
        accessCode: outcome.accessCode,
        reference: outcome.reference,
      });
    } else {
      // Paid already (wallet): the feature's own work now.
      await this.idempotencyKeys.close(record._id, IDEMPOTENCY_STATUS.PAID);
      const payment = await this.transactions.findPayment(outcome.reference);
      if (payment) await handler.onPaid(payment);
    }
    return outcome;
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

  // `code` both at the top level (what app builds read before these flows
  // moved onto the orchestrator) and in `details` (like every other error here).
  private checkoutInProgress() {
    return new ConflictException({
      message: 'A checkout for this is already being opened — try again in a moment',
      code: 'CHECKOUT_IN_PROGRESS',
      details: { code: 'CHECKOUT_IN_PROGRESS' },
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
    const handler = this.handler(tx.paymentType);
    if (tx.status === TransactionStatus.SUCCESS) {
      // A redelivery: the feature's work is safe to run again, and finishes
      // it if the first delivery stopped after the ledger was written.
      await handler.onPaid(tx);
      return { ...base, outcome: WebhookOutcome.IGNORED, detail: 'already confirmed', transactionIds: [tx._id] };
    }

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
      await this.transactions.recordChannel(tx._id, event.channel);
      const charged = event.amount ?? expected;
      if (await this.transactions.claimRefund(tx._id, 0, charged)) {
        try {
          await this.strategyFor(tx).refund(tx, charged, `Refund: ${problem}`);
        } catch (error) {
          await this.transactions.claimRefund(tx._id, charged, -charged);
          throw error;
        }
      }
      // The provider's fee on a refunded charge is i-One's cost (idempotent on the reference).
      await this.platformPosting.postPaystackFee(tx.reference, event.fees, { refundedPayment: tx.reference });
      await this.idempotencyKeys.closeByReference(tx.reference, IDEMPOTENCY_STATUS.FAILED);
      await handler.onRefused?.(tx, problem);
      this.logger.warn(`Payment ${tx.reference} refunded: ${problem}`);
      return { ...base, outcome: WebhookOutcome.REFUNDED, detail: problem };
    }

    // The strategy that took the money writes the transaction + ledger; then
    // the feature does its own work.
    const transactionIds = await this.strategyFor(tx).confirm(tx, { fees: event.fees, channel: event.channel });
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
    await this.handler(tx.paymentType!).onRefundEvent?.(tx, event.event);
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
        await this.strategyFor(topUp).refund(topUp, amount, reason);
      } catch (error) {
        // Put the money back exactly as it was.
        await this.wallets.creditWallet(wallet._id, amount, TransactionSource.WALLET_REFUND, `${reference}_REVERSED`, { topUp: topUp.reference });
        await this.transactions.claimRefund(topUp._id, already + amount, -amount);
        throw new CustomHttpException(
          "We couldn't send your wallet balance back the way you paid just now. Please try again in a few minutes.",
          HttpStatus.SERVICE_UNAVAILABLE,
          { code: 'WALLET_REFUND_FAILED' },
        );
      }
      remaining -= amount;
      refunded += amount;
    }

    if (remaining > 0) {
      throw new BadRequestException(
        `₦${(remaining / 100).toLocaleString('en-NG')} of your wallet balance can't be sent back automatically. Please contact support to delete your account.`,
      );
    }
    this.logger.log(`Sent ${refunded} kobo of player ${userId}'s wallet back to their card(s): ${reason}`);
    return { refunded };
  }

  // ─── Checkouts that were never paid ─────────────────────────────────────
  // A provider checkout still PENDING after its time is up. Asks the provider
  // first: paid after all → confirmed as normal; otherwise closed as FAILED
  // and whatever its bill set aside is given back. A charge that still
  // arrives later is refunded in full by confirm() (it's no longer pending).
  async expire(reference: string): Promise<'CONFIRMED' | 'EXPIRED' | 'SKIPPED'> {
    const tx = await this.transactions.findPayment(reference);
    if (!tx || tx.status !== TransactionStatus.PENDING || !tx.provider) return 'SKIPPED';
    const provider = this.providers.find(tx.provider);
    if (provider) {
      try {
        const { data, call } = await provider.verify(reference);
        await this.transactions.recordApiCall(tx._id, call);
        if (data.status === 'success') {
          const result = await this.confirm({
            provider: provider.name,
            event: 'verify:success',
            kind: 'charge.success',
            reference,
            amount: data.amount,
            fees: data.fees,
            channel: data.channel,
            raw: {},
          });
          return result.outcome === WebhookOutcome.CREDITED ? 'CONFIRMED' : 'EXPIRED';
        }
      } catch (error) {
        // Can't tell whether it was paid: leave it for the next run.
        this.logger.warn(`Could not verify ${reference} before expiring it: ${(error as Error).message}`);
        return 'SKIPPED';
      }
    }
    if (!(await this.transactions.failPending(tx._id, 'Checkout expired unpaid'))) return 'SKIPPED';
    await this.handler(tx.paymentType!).releaseBill?.({ base: tx.amount, metadata: tx.metadata });
    await this.idempotencyKeys.closeByReference(reference, IDEMPOTENCY_STATUS.EXPIRED);
    return 'EXPIRED';
  }

  // Every type whose checkouts expire (checkoutTtlMs): unpaid ones past
  // their time are expired. Run by PaymentJobsService every minute.
  async expireStale(now = new Date()): Promise<number> {
    let expired = 0;
    for (const handler of this.handlers.values()) {
      if (!handler.checkoutTtlMs) continue;
      const stale = await this.transactions.findStalePending(handler.type, new Date(now.getTime() - handler.checkoutTtlMs), 50);
      for (const tx of stale) {
        try {
          if ((await this.expire(tx.reference)) !== 'SKIPPED') expired++;
        } catch (error) {
          this.logger.error(`Expiring checkout ${tx.reference} failed: ${(error as Error).message}`);
        }
      }
    }
    return expired;
  }

  // ─── Refunding a confirmed payment ──────────────────────────────────────
  // CLAIMED → REVERSED (payee and i-One give back, in the ledger) → SENT
  // (the payer has it: card refund asked of the provider, or wallet credited).
  // Each step is idempotent and recorded on the payment, so a crash or a
  // provider error is finished later by continueRefunds(), never doubled.
  // Returns false if the payment was already being refunded.
  async refundPayment(reference: string, parts: RefundParts, reason: string): Promise<boolean> {
    const tx = await this.transactions.findPayment(reference);
    if (!tx) throw new Error(`No payment ${reference}`);
    const total = parts.entry + parts.commission;
    if (parts.entry > tx.amount || parts.commission > Number(tx.metadata?.commission ?? 0) || total <= 0) {
      throw new Error(`Refund of ${reference} is more than was paid`);
    }
    const claimed = await this.transactions.claimPaymentRefund(tx._id, {
      state: PaymentRefundState.CLAIMED,
      entry: parts.entry,
      commission: parts.commission,
      total,
      reason,
      claimedAt: new Date(),
      attempts: 0,
    });
    if (!claimed) return false;
    const fresh = await this.transactions.findPayment(reference);
    await this.advanceRefund(fresh!);
    return true;
  }

  // Finishes refunds that stopped part-way (job). Returns how many were moved on.
  async continueRefunds(limit = 50): Promise<number> {
    const stuck = await this.transactions.findUnfinishedRefunds(new Date(Date.now() - REFUND_STUCK_MS), limit);
    let moved = 0;
    for (const tx of stuck) {
      try {
        await this.advanceRefund(tx);
        moved++;
      } catch (error) {
        this.logger.error(`Refund of ${tx.reference} still not finished: ${(error as Error).message}`);
      }
    }
    return moved;
  }

  private async advanceRefund(tx: Transaction): Promise<void> {
    const refund = tx.refund;
    if (!refund) return;
    const strategy = this.strategyFor(tx);
    try {
      if (refund.state === PaymentRefundState.CLAIMED) {
        await strategy.reverseLedger(tx, { entry: refund.entry, commission: refund.commission });
        await this.transactions.setRefundState(tx._id, PaymentRefundState.CLAIMED, PaymentRefundState.REVERSED);
      }
      await strategy.sendBack(tx, refund.total, refund.reason);
      await this.transactions.setRefundState(tx._id, PaymentRefundState.REVERSED, PaymentRefundState.SENT, { sentAt: new Date() });
      this.logger.log(`Refunded ${refund.total} kobo of ${tx.reference} (${refund.reason})`);
    } catch (error) {
      await this.transactions.recordRefundFailure(tx._id, (error as Error).message);
      throw error;
    }
  }
}
