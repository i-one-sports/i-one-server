import { Injectable, Logger, BadRequestException, NotFoundException } from '@nestjs/common';
import { WebhookOutcome } from '@app/common';
import { PaymentProviders } from '../payments/providers/payment-providers';
import { PaymentOrchestrator } from '../payments/payment.orchestrator';
import { ProviderEvent } from '../payments/providers/payment-provider.interface';
import { sanitize } from '../payments/providers/sanitize';
import { WalletService } from './wallet.service';
import { SessionPaymentService } from './session-payment.service';
import { MonthlyPassService } from './monthly-pass.service';
import { WebhookEventRepository } from '../repositories/webhook-event.repository';
import { TransactionRepository } from '../repositories/transaction.repository';
import { WalletRepository } from '../repositories/wallet.repository';
import { Types } from 'mongoose';
import { TransactionSource, TransactionStatus } from '@app/common/schemas/transaction.schema';
import { randomUUID } from 'crypto';

// An unprocessed event is only reclaimed once its last attempt is this old.
const WEBHOOK_REPROCESS_AFTER_MS = 2 * 60 * 1000;

// The provider's `data` object as the not-yet-migrated handlers read it.
interface ProviderData {
  [key: string]: unknown;
  reference?: string;
  amount?: number;
  fees?: number;
  metadata?: Record<string, string>;
  transaction_reference?: string;
  transaction?: { reference?: string };
}

// What processing an event did, stored on its webhook row.
interface Processed {
  outcome: WebhookOutcome;
  detail: string;
  paymentType?: string;
  transactionIds?: Types.ObjectId[];
}

@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);

  constructor(
    private readonly providers: PaymentProviders,
    private readonly orchestrator: PaymentOrchestrator,
    private readonly walletService: WalletService,
    private readonly sessionPaymentService: SessionPaymentService,
    private readonly webhookEventRepository: WebhookEventRepository,
    private readonly transactionRepository: TransactionRepository,
    private readonly walletRepository: WalletRepository,
    private readonly monthlyPassService: MonthlyPassService,
  ) {}

  // Every delivery from a provider is stored (sanitised) BEFORE processing,
  // and its row records what processing did — outcome, reason, error, the
  // ledger rows it created, how many times it was delivered — so a payment can
  // be debugged from the database alone. Deliveries with a bad signature are
  // stored too (kept 30 days) and refused.
  async handleWebhook(providerName: string, headers: Record<string, string | string[] | undefined>, body: unknown, rawBody: string) {
    const provider = this.providers.find(providerName);
    if (!provider) throw new NotFoundException(`Unknown payment provider "${providerName}"`);

    if (!provider.verifyWebhook(headers, rawBody)) {
      this.logger.error(`Invalid ${provider.name} webhook signature`);
      await this.webhookEventRepository
        .create({
          provider: provider.name,
          event: typeof (body as { event?: unknown })?.event === 'string' ? String((body as { event: string }).event) : 'unknown',
          eventId: `rejected:${randomUUID()}`,
          payload: sanitize(body),
          processed: false,
          signatureValid: false,
          outcome: WebhookOutcome.REJECTED,
          outcomeDetail: 'signature did not match',
        })
        .catch((err: Error) => this.logger.error(`Could not store rejected webhook: ${err.message}`));
      throw new BadRequestException('Invalid webhook signature');
    }

    const parsed = provider.parseEvent(body);
    const { event } = parsed;
    // Legacy handlers below still read the provider's raw shape in memory;
    // only the stored copy is sanitised.
    const data: ProviderData = ((body ?? {}) as { data?: ProviderData }).data ?? {};
    this.logger.log(`Received webhook event: ${event} | ref: ${parsed.reference}`);

    // One row per event. charge/transfer events are keyed by their reference;
    // refund events by event + the refunded charge's reference.
    const eventId =
      parsed.kind === 'refund'
        ? `${event}_${parsed.reference ?? randomUUID()}`
        : (parsed.reference ?? `${event}_${randomUUID()}`);

    // Store BEFORE processing. The unique index on eventId means only one row
    // ever exists per event, even under concurrent deliveries. A repeat
    // delivery is counted and returns — unless the earlier attempt failed
    // part-way (processed: false), in which case it's reprocessed. That's safe
    // because every step behind it is idempotent.
    const now = new Date();
    try {
      await this.webhookEventRepository.create({
        provider: provider.name,
        event,
        eventId,
        payload: parsed.raw,
        reference: parsed.reference,
        processed: false,
        processingStartedAt: now,
        attempts: 1,
        deliveries: 1,
        lastDeliveredAt: now,
        signatureValid: true,
      });
    } catch (err: any) {
      if (err?.code !== 11000) throw err;

      await this.webhookEventRepository
        .findRaw()
        .updateOne({ eventId }, { $inc: { deliveries: 1 }, $set: { lastDeliveredAt: now } });
      const reclaimed = await this.claimForReprocessing(eventId);
      if (!reclaimed) {
        this.logger.warn(`Duplicate webhook ignored: ${eventId}`);
        return { status: 'duplicate' };
      }
      this.logger.warn(`Reprocessing webhook ${eventId} (attempt ${reclaimed.attempts}) — earlier attempt did not finish`);
    }

    try {
      const result = await this.process(provider.name, parsed, data);
      await this.webhookEventRepository.findRaw().updateOne(
        { eventId },
        {
          $set: {
            processed: true,
            processedAt: new Date(),
            outcome: result.outcome,
            outcomeDetail: result.detail,
            ...(result.paymentType && { paymentType: result.paymentType }),
            ...(result.transactionIds?.length && { transactionIds: result.transactionIds }),
          },
          $unset: { error: '' },
        },
      );
    } catch (err: any) {
      // Left processed: false. Rethrowing returns a non-2xx so the provider
      // redelivers, and the redelivery reclaims it (claimForReprocessing).
      this.logger.error(`Webhook processing failed for event ${event} (${eventId}): ${err.message}`);
      await this.webhookEventRepository
        .findRaw()
        .updateOne(
          { eventId },
          { $set: { outcome: WebhookOutcome.FAILED, outcomeDetail: 'processing threw — will retry', error: { message: String(err?.message ?? err), at: new Date() } } },
        )
        .catch(() => undefined);
      throw err;
    }

    return { status: 'success' };
  }

  // Payments made through the orchestrator are confirmed there (matched on
  // our own record, never on the webhook's metadata). Everything else goes to
  // the flows that haven't moved onto the orchestrator yet.
  private async process(providerName: string, parsed: ProviderEvent, data: ProviderData): Promise<Processed> {
    const confirmed = await this.orchestrator.confirm(parsed);
    if (confirmed.handled) {
      return {
        outcome: confirmed.outcome ?? WebhookOutcome.HANDLED,
        detail: confirmed.detail ?? '',
        paymentType: confirmed.paymentType,
        transactionIds: confirmed.transactionIds,
      };
    }
    if (providerName !== 'paystack') {
      return { outcome: WebhookOutcome.IGNORED, detail: `no payment with reference ${parsed.reference}` };
    }

    const event = parsed.event;
    switch (event) {
      case 'charge.success':
        return this.handleChargeSuccess(data);
      case 'transfer.success':
        await this.handleTransferSuccess(data);
        return { outcome: WebhookOutcome.HANDLED, detail: 'withdrawal transfer succeeded' };
      case 'transfer.failed':
        await this.handleTransferFailed(data);
        return { outcome: WebhookOutcome.HANDLED, detail: 'withdrawal transfer failed → wallet refunded' };
      case 'transfer.reversed':
        await this.handleTransferReversed(data);
        return { outcome: WebhookOutcome.HANDLED, detail: 'withdrawal transfer reversed → wallet refunded' };
      case 'refund.processed':
      case 'refund.failed':
      case 'refund.needs-attention':
      case 'refund.pending':
      case 'refund.processing':
        await this.sessionPaymentService.handleRefundWebhookEvent(event, data);
        // No-op unless the refund is for a monthly pass payment.
        await this.monthlyPassService.handleRefundWebhookEvent(
          event,
          data?.transaction_reference || data?.transaction?.reference,
        );
        return { outcome: WebhookOutcome.HANDLED, detail: `${event} (session / monthly pass refund)` };
      default:
        this.logger.log(`Unhandled webhook event: ${event}`);
        return { outcome: WebhookOutcome.IGNORED, detail: `${event} is not handled` };
    }
  }

  // Atomically claims an unprocessed event for another attempt. The stale
  // window stops two overlapping deliveries both reprocessing while the
  // first one is still running.
  private async claimForReprocessing(eventId: string) {
    const staleBefore = new Date(Date.now() - WEBHOOK_REPROCESS_AFTER_MS);
    return this.webhookEventRepository.findRaw().findOneAndUpdate(
      {
        eventId,
        processed: false,
        $or: [{ processingStartedAt: { $exists: false } }, { processingStartedAt: { $lt: staleBefore } }],
      },
      { $set: { processingStartedAt: new Date() }, $inc: { attempts: 1 } },
      { new: true, lean: true },
    );
  }

  private async handleChargeSuccess(data: ProviderData): Promise<Processed> {
    this.logger.log(`Processing charge.success: ${data.reference}`);

    const metadata = data.metadata || {};
    const amount = data.amount; // kobo, same unit we store everywhere — no conversion

    // Branch 1: Session payment — user paid for a specific session via Paystack checkout
    if (metadata.sessionId && metadata.userId) {
      const confirmed = await this.sessionPaymentService.confirmSessionPayment(
        new Types.ObjectId(metadata.sessionId),
        new Types.ObjectId(metadata.userId),
        data.reference,
        amount,
        data.fees, // what Paystack charged us — posted to the platform wallet
      );
      if (confirmed) {
        this.logger.log(`Session payment confirmed: ${data.reference}`);
      }
      return { outcome: WebhookOutcome.HANDLED, detail: `session payment (session ${metadata.sessionId})` };
    }

    // Branch 2: legacy v1 tournament registration. v1 was removed unused; a
    // late charge from an old checkout page must not be silently dropped.
    if (metadata.type === 'TOURNAMENT_REGISTRATION') {
      this.logger.error(
        `CRITICAL: legacy v1 tournament registration charge ${data.reference} (${amount} kobo) — ` +
        'no longer handled; refund it manually',
      );
      return { outcome: WebhookOutcome.FAILED, detail: 'legacy v1 tournament registration — no longer handled; refund it manually' };
    }

    // Branch 2b: Monthly pass (30-day pass at a monthly pitch)
    if (metadata.type === 'MONTHLY_PASS') {
      await this.monthlyPassService.confirmPass(data.reference, amount, data.fees);
      this.logger.log(`Monthly pass payment processed: ref ${data.reference}`);
      return { outcome: WebhookOutcome.HANDLED, detail: 'monthly pass' };
    }

    // Branch 3: Wallet funding — owner topped up their wallet via Paystack
    if (metadata.type === 'WALLET_FUNDING' && metadata.walletId) {
      const wallet = await this.walletRepository.findOne({
        _id: new Types.ObjectId(metadata.walletId),
      });

      if (!wallet) {
        this.logger.error(`Wallet not found for funding: ${metadata.walletId}`);
        return { outcome: WebhookOutcome.FAILED, detail: `legacy top-up: wallet ${metadata.walletId} not found — refund manually` };
      }

      // creditWallet finds the PENDING transaction row created at checkout
      // time (initializeWalletFunding) and completes it in place — with the
      // real post-credit balance, not a value computed from a stale read.
      await this.walletService.creditWallet(
        wallet._id,
        amount,
        TransactionSource.WALLET_FUNDING,
        data.reference,
        { paystackData: sanitize(data) },
      );

      // The owner is credited the full amount; Paystack's fee on this charge
      // is i-One's cost, recorded on the platform wallet so the books stay
      // complete (idempotent on the reference).
      if (Number.isFinite(data.fees) && data.fees > 0) {
        const platform = await this.walletService.getPlatformWallet();
        await this.walletService.debitWallet(
          platform._id,
          data.fees,
          TransactionSource.PAYSTACK_FEE,
          `FEE_OUT_${data.reference}`,
          { walletFunding: metadata.walletId },
        );
      }

      this.logger.log(`Wallet funded: ${metadata.walletId}, amount: ${amount}`);
      return { outcome: WebhookOutcome.CREDITED, detail: `legacy top-up of wallet ${metadata.walletId}` };
    }

    this.logger.warn(`charge.success with unrecognized metadata — ref: ${data.reference}`);
    return { outcome: WebhookOutcome.IGNORED, detail: 'charge with no matching payment and unrecognised metadata — check it' };
  }

  private async handleTransferSuccess(data: any) {
    this.logger.log(`Transfer successful: ${data.reference}`);

    await this.transactionRepository.findOneAndUpdate(
      { reference: data.reference, source: TransactionSource.WITHDRAWAL },
      { status: TransactionStatus.SUCCESS },
    );
  }

  private async handleTransferFailed(data: any) {
    this.logger.error(`Transfer failed: ${data.reference}`);
    await this.refundWithdrawal(data, 'Withdrawal failed');
  }

  private async handleTransferReversed(data: any) {
    this.logger.warn(`Transfer reversed: ${data.reference}`);
    await this.refundWithdrawal(data, 'Withdrawal reversed by Paystack');
  }

  private async refundWithdrawal(data: any, reason: string) {
    const transaction = await this.transactionRepository.findOne({
      reference: data.reference,
      source: TransactionSource.WITHDRAWAL,
    });

    if (!transaction) return;

    try {
      await this.walletService.creditWallet(
        transaction.walletId,
        transaction.amount,
        TransactionSource.REFUND,
        `REFUND_${randomUUID()}`,
        { originalReference: data.reference, reason, paystackData: data },
      );
      this.logger.log(`Refunded withdrawal: ${data.reference}`);
    } catch (error: any) {
      this.logger.error(`Failed to refund withdrawal ${data.reference}: ${error.message}`);
    }
  }
}
