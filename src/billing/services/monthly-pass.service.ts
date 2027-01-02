import { BadRequestException, ConflictException, ForbiddenException, HttpStatus, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Types } from 'mongoose';
import {
  CustomHttpException,
  IDEMPOTENCY_STATUS,
  Location,
  LOCATION_PRICING_OPTION,
  LOCATION_STATUS,
  LOCATION_TIER,
  MONTHLY_PASS_DAYS,
  MONTHLY_PASS_STATUS,
  PaymentMethod,
  PaymentType,
  Session,
  SESSION_STATUS,
} from '@app/common';
import { PaystackService } from '@app/common/providers/paystack.service';
import { TransactionSource } from '@app/common/schemas/transaction.schema';
import { LocationRepository } from 'src/locations/locations.repository';
import { SessionRepository } from 'src/sessions/sessions.repository';
import { MonthlyPassRepository, MonthlyPassRow } from '../repositories/monthly-pass.repository';
import { PaymentIdempotencyKeyRepository } from '../repositories/payment-idempotency-key.repository';
import { isDuplicateKeyError } from '../utils/mongo-errors';
import { PlatformPostingService } from './platform-posting.service';
import { WalletService } from './wallet.service';
import { PaymentOrchestrator } from '../payments/payment.orchestrator';
import { QuoteView } from '../payments/payment.types';

const DAY_MS = 24 * 60 * 60 * 1000;
// An unpaid checkout lapses after this (MP-5: a spot is held this long).
export const PASS_CHECKOUT_TTL_MS = 30 * 60 * 1000;

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const httpStatusOf = (error: unknown): number | undefined =>
  (error as { response?: { status?: number } } | null)?.response?.status;

export type PassState = 'PENDING' | 'QUEUED' | 'ACTIVE' | 'EXPIRED' | 'REFUND_PENDING' | 'REFUNDED' | 'REFUND_FAILED' | 'CANCELLED';

// Card: the checkout to open (the fields app builds before wallets read, plus
// status/checkoutUrl). Wallet: paid at once.
export interface PassCheckout {
  status: 'PENDING';
  checkoutUrl: string;
  passId: string;
  authorizationUrl: string;
  accessCode?: string;
  reference: string;
  amount: number;
  baseAmount: number;
  commissionAmount: number;
  processingFee: number;
  expiresAt: Date;
}

export interface PassPaid {
  status: 'PAID';
  reference: string;
  quote: QuoteView;
  pass: PassView;
}

export interface PassAlreadyPaid {
  alreadyPaid: true;
  status: 'confirmed';
  pass: PassView;
}

export interface PassView {
  _id: string;
  locationId: string;
  pitch: { _id: string; name?: string; address?: string; pitchPhoto?: string } | null;
  state: PassState;
  startsAt: Date | null;
  endsAt: Date | null;
  daysLeft: number | null;
  amount: number;
  baseAmount: number;
  commissionAmount: number;
  processingFee: number;
  paidAt: Date | null;
  method: PaymentMethod | null; // null: bought before wallets
}

type CheckoutUser = { _id: Types.ObjectId; email: string };
export type PassPrice = { baseAmount: number; commissionPercentage: number; commissionAmount: number; processingFee: number; amount: number };
type PaidCharge = { reference: string; amount: number; fees?: number };
type PitchRow = Location & { _id: Types.ObjectId };
type SessionRow = Session & { _id: Types.ObjectId };

// Called after a pass is paid and activated (e.g. to finish a buy-to-join).
// Registered by other modules so billing doesn't depend on them.
export type PassActivatedHandler = (pass: MonthlyPassRow) => Promise<void>;

// What the app needs to offer "buy a pass" (402 PASS_REQUIRED details):
// `price` through Paystack, `walletPrice` from the wallet (no processing fee).
export interface PassOffer {
  locationId: string;
  salesPaused: boolean;
  provider: string; // what `price` is paid through, e.g. 'paystack'
  price: PassPrice | null;
  walletPrice: PassPrice | null;
}

// Thrown while billing when an earlier checkout turns out to be paid: the
// buy request answers "already paid" with that pass.
export class PassAlreadyPaidError extends Error {
  constructor(readonly pass: MonthlyPassRow) {
    super('This monthly pass is already paid');
  }
}

// Monthly passes (one player, one monthly pitch, 30 days). A paid pass lets
// the player join sessions at that pitch whose start time it covers.
//
// Paying goes through the PaymentOrchestrator (MonthlyPassHandler): from the
// wallet (price + commission, active at once) or through Paystack (+ processing fee,
// active on the verified webhook). The owner is credited the price and i-One
// the rest, as ledger rows. A payment that can't become a pass (late, or the
// pitch stopped being monthly) is refunded in full and credited to nobody.
// The Paystack-direct code under LEGACY only finishes checkouts opened before
// passes moved onto the orchestrator.
@Injectable()
export class MonthlyPassService {
  private readonly logger = new Logger(MonthlyPassService.name);
  private readonly activatedHandlers: PassActivatedHandler[] = [];

  constructor(
    private readonly passes: MonthlyPassRepository,
    private readonly locations: LocationRepository,
    private readonly paystack: PaystackService,
    private readonly idempotencyKeys: PaymentIdempotencyKeyRepository,
    private readonly platformPosting: PlatformPostingService,
    private readonly walletService: WalletService,
    private readonly sessions: SessionRepository,
    private readonly orchestrator: PaymentOrchestrator,
  ) {}

  onActivated(handler: PassActivatedHandler): void {
    this.activatedHandlers.push(handler);
  }

  // A paid pass covering `at` for this player at this pitch, if any.
  findCoveringPass(userId: Types.ObjectId, locationId: Types.ObjectId, at: Date): Promise<MonthlyPassRow | null> {
    return this.passes.findCovering(userId, locationId, at);
  }

  // Passes still running (and open checkouts) at a pitch: while any exist the
  // pitch can't switch to hourly (MP-9).
  livePassSummary(locationId: Types.ObjectId) {
    return this.passes.liveAtPitch(locationId, new Date());
  }

  // The "you need a pass" offer for a pitch: its current price (null when it
  // isn't selling passes).
  async passOffer(locationId: Types.ObjectId): Promise<PassOffer> {
    const pitch = (await this.locations.findOne({ _id: locationId })) as PitchRow | null;
    const salesPaused = pitch?.monthlyPassSalesPaused === true;
    const selling = this.isMonthlyPitch(pitch) && !salesPaused;
    return {
      locationId: locationId.toString(),
      salesPaused,
      provider: this.orchestrator.providerName(),
      price: selling ? await this.priceFor(pitch.paymentPerPersonMonthly as number, PaymentMethod.PROVIDER) : null,
      walletPrice: selling ? await this.priceFor(pitch.paymentPerPersonMonthly as number, PaymentMethod.WALLET) : null,
    };
  }

  // What a pass at `base` costs paid this way: through Paystack base + commission +
  // processing fee; from the wallet base + commission.
  async priceFor(base: number, method: PaymentMethod): Promise<PassPrice> {
    const share = await this.platformPosting.priceShare(base);
    return method === PaymentMethod.WALLET
      ? { baseAmount: base, commissionPercentage: share.commissionPercentage, commissionAmount: share.commissionAmount, processingFee: 0, amount: base + share.commissionAmount }
      : { baseAmount: base, commissionPercentage: share.commissionPercentage, commissionAmount: share.commissionAmount, processingFee: share.processingFee, amount: share.amount };
  }

  // ─── Buying ────────────────────────────────────────────────────────────

  // Pays for a 30-day pass through the PaymentOrchestrator. Double taps,
  // retries and second devices get the same card checkout back.
  // `holdSessionId` (buy-to-join): also hold the player's spot in that
  // session while they pay (card: 30 minutes); they're added to it once paid.
  async buy(
    locationId: string,
    user: CheckoutUser,
    method: PaymentMethod = PaymentMethod.PROVIDER,
    holdSessionId?: string,
  ): Promise<PassCheckout | PassPaid | PassAlreadyPaid> {
    let outcome;
    try {
      outcome = await this.orchestrator.pay({
        type: PaymentType.MONTHLY_PASS,
        method,
        payer: { userId: user._id, email: user.email },
        amount: 0, // priced by the handler from the pitch
        context: { locationId, ...(holdSessionId && { holdSessionId }) },
      });
    } catch (error) {
      if (error instanceof PassAlreadyPaidError) return { alreadyPaid: true, status: 'confirmed', pass: this.toView(error.pass) };
      throw error;
    }
    const pass = await this.passes.findByReference(outcome.reference);
    if (!pass) throw new NotFoundException('Pass not found');
    if (outcome.status === 'PAID') return { status: 'PAID', reference: outcome.reference, quote: outcome.quote, pass: this.toView(pass) };
    return {
      status: 'PENDING',
      checkoutUrl: outcome.checkoutUrl,
      passId: pass._id.toString(),
      authorizationUrl: outcome.checkoutUrl,
      accessCode: outcome.accessCode,
      reference: outcome.reference,
      amount: pass.amount,
      baseAmount: pass.baseAmount,
      commissionAmount: pass.commissionAmount,
      processingFee: pass.processingFee,
      expiresAt: pass.expiresAt,
    };
  }

  // A paid pass: dated (starts now, or when the player's current pass here
  // ends — MP-3), linked to its payment, buy-to-join finished. Only one
  // checkout per player per pitch can be open (unique index), so no other
  // pass of theirs can be activating at the same time. Null if it wasn't
  // PENDING any more (already activated: safe to call twice).
  async activatePaid(pass: MonthlyPassRow, payment: { reference: string; transactionId: Types.ObjectId }): Promise<MonthlyPassRow | null> {
    const now = new Date();
    const latest = await this.passes.latestEndsAt(pass.userId, pass.locationId);
    const startsAt = latest && latest > now ? latest : now;
    const endsAt = new Date(startsAt.getTime() + MONTHLY_PASS_DAYS * DAY_MS);
    const activated = await this.passes.transition(pass._id, MONTHLY_PASS_STATUS.PENDING, {
      status: MONTHLY_PASS_STATUS.ACTIVE,
      startsAt,
      endsAt,
      paidReference: payment.reference,
      paidAt: now,
      transactionId: payment.transactionId,
    });
    if (!activated) return null;
    this.logger.log(`Monthly pass ${activated._id} active ${startsAt.toISOString()} → ${endsAt.toISOString()}`);
    await this.runActivatedHandlers(activated);
    return activated;
  }

  // An unpaid checkout that will never be paid: cancelled, spot released.
  async cancelPending(passId: Types.ObjectId): Promise<void> {
    const cancelled = await this.passes.transition(passId, MONTHLY_PASS_STATUS.PENDING, { status: MONTHLY_PASS_STATUS.CANCELLED });
    if (cancelled) await this.releaseHold(cancelled);
  }

  // A pitch that is selling passes right now, or a clear error.
  async sellingPitch(locationId: string): Promise<PitchRow> {
    const pitch = Types.ObjectId.isValid(locationId)
      ? ((await this.locations.findOne({ _id: new Types.ObjectId(locationId) })) as PitchRow | null)
      : null;
    if (!pitch || (pitch.status && pitch.status !== LOCATION_STATUS.ACTIVE)) {
      throw new NotFoundException('Pitch not found');
    }
    if (!this.isMonthlyPitch(pitch)) {
      throw new CustomHttpException('This pitch does not sell monthly passes', HttpStatus.BAD_REQUEST, { code: 'NOT_A_MONTHLY_PITCH' });
    }
    if (pitch.monthlyPassSalesPaused) {
      throw new CustomHttpException(
        "This pitch isn't selling monthly passes right now",
        HttpStatus.CONFLICT,
        { code: 'PASS_SALES_PAUSED' },
      );
    }
    return pitch;
  }

  // The session a buy-to-join checkout would hold a spot in, or a clear error.
  async holdTarget(pitch: PitchRow, sessionId: string, userId: Types.ObjectId): Promise<SessionRow> {
    const refuse = (message: string, code: string, status = HttpStatus.CONFLICT) =>
      new CustomHttpException(message, status, { code });
    const session = Types.ObjectId.isValid(sessionId)
      ? ((await this.sessions.findOne({ _id: new Types.ObjectId(sessionId) })) as SessionRow | null)
      : null;
    if (!session) throw new NotFoundException('Session not found');
    if (session.location?.toString() !== pitch._id.toString()) {
      throw refuse('That session is at a different pitch', 'SESSION_NOT_AT_PITCH', HttpStatus.BAD_REQUEST);
    }
    if (!session.requiresPass) throw refuse("That session doesn't need a pass", 'SESSION_DOES_NOT_NEED_PASS', HttpStatus.BAD_REQUEST);
    const now = new Date();
    if (session.status !== SESSION_STATUS.OPEN || session.finished || !session.startTime || new Date(session.startTime) <= now) {
      throw refuse('That session is no longer open to join', 'SESSION_CLOSED');
    }
    if ((session.members ?? []).some((member) => member.toString() === userId.toString())) {
      throw refuse("You're already in this session", 'ALREADY_IN_SESSION');
    }
    const startTime = new Date(session.startTime);
    if (await this.passes.findCovering(userId, pitch._id, startTime)) {
      throw refuse('You already have a pass for this session — join it directly', 'ALREADY_HAS_PASS');
    }
    // A pass bought now starts now, or when their current pass here ends.
    const latest = await this.passes.latestEndsAt(userId, pitch._id);
    const startsAt = latest && latest > now ? latest : now;
    if (startTime.getTime() >= startsAt.getTime() + MONTHLY_PASS_DAYS * DAY_MS) {
      throw refuse('A pass bought now would end before this session starts', 'PASS_WOULD_NOT_COVER');
    }
    return session;
  }

  // Buy-to-join: holds the player's spot until `until`; false if it just filled up.
  placeHold(sessionId: Types.ObjectId, userId: Types.ObjectId, passId: Types.ObjectId, until: Date): Promise<boolean> {
    return this.sessions.placePassHold(sessionId, userId, passId, until);
  }

  async releaseHold(pass: MonthlyPassRow): Promise<void> {
    if (pass.holdSessionId) await this.sessions.releasePassHold(pass.holdSessionId, pass._id);
  }

  isMonthlyPitch(pitch: Location | null): pitch is Location {
    return (
      !!pitch &&
      !!pitch.owner &&
      pitch.tier === LOCATION_TIER.PAID &&
      pitch.pricingOption === LOCATION_PRICING_OPTION.MONTHLY &&
      (pitch.paymentPerPersonMonthly ?? 0) > 0
    );
  }

  checkoutInProgress() {
    return new ConflictException({ message: 'Checkout is being prepared — try again', code: 'CHECKOUT_IN_PROGRESS', details: { code: 'CHECKOUT_IN_PROGRESS' } });
  }

  // ─── LEGACY: checkouts opened before passes moved onto the orchestrator ─
  // Paystack-direct (webhook metadata.type MONTHLY_PASS). Only finishes those
  // in flight at deploy (30 minutes); remove in a later cleanup.

  // Idempotent: safe to call again for the same reference.
  async confirmPass(reference: string, amount: number, paystackFee?: number): Promise<MonthlyPassRow | null> {
    const pass = await this.passes.findByReference(reference);
    if (!pass) {
      this.logger.warn(`charge.success for unknown monthly pass reference ${reference}`);
      return null;
    }
    if (pass.duplicateOf) return pass; // an extra charge, already being refunded

    switch (pass.status) {
      case MONTHLY_PASS_STATUS.PENDING:
        return this.activate(pass, reference, amount, paystackFee);
      case MONTHLY_PASS_STATUS.ACTIVE:
        if (pass.paidReference === reference) {
          await this.postLedger(pass, paystackFee); // redelivery: finish anything that didn't land
          return pass;
        }
        return this.refundExtraCharge(pass, reference, amount, paystackFee);
      case MONTHLY_PASS_STATUS.CANCELLED:
        return this.refundUnusedPayment(pass, MONTHLY_PASS_STATUS.CANCELLED, reference, amount, paystackFee,
          'Refund: your monthly pass checkout had expired before the payment arrived');
      default: // already being refunded
        return pass.paidReference === reference ? pass : this.refundExtraCharge(pass, reference, amount, paystackFee);
    }
  }

  private async activate(pass: MonthlyPassRow, reference: string, amount: number, paystackFee?: number) {
    if (amount !== pass.amount) {
      // Left PENDING and the webhook fails, so it's retried and visible:
      // the charge doesn't match what we priced. Needs a person to look.
      throw new BadRequestException(`Amount mismatch on monthly pass ${pass._id}: expected ${pass.amount}, got ${amount}`);
    }

    const pitch = (await this.locations.findOne({ _id: pass.locationId })) as Location | null;
    if (!this.isMonthlyPitch(pitch)) {
      return this.refundUnusedPayment(pass, MONTHLY_PASS_STATUS.PENDING, reference, amount, paystackFee,
        'Refund: this pitch stopped selling monthly passes before your payment arrived');
    }

    // Starts now, or when the player's current pass ends (MP-3). Only one
    // checkout per player per pitch can be open (unique index), so no other
    // pass of theirs can be activating at the same time.
    const now = new Date();
    const latest = await this.passes.latestEndsAt(pass.userId, pass.locationId);
    const startsAt = latest && latest > now ? latest : now;
    const endsAt = new Date(startsAt.getTime() + MONTHLY_PASS_DAYS * DAY_MS);

    const activated = await this.passes.transition(pass._id, MONTHLY_PASS_STATUS.PENDING, {
      status: MONTHLY_PASS_STATUS.ACTIVE,
      startsAt,
      endsAt,
      paidReference: reference,
      paidAt: now,
      ...(paystackFee !== undefined && Number.isFinite(paystackFee) && { paystackFee }),
    });
    if (!activated) return this.confirmPass(reference, amount, paystackFee); // settled by another caller just now

    await this.postLedger(activated, paystackFee);
    await this.idempotencyKeys.closeByReference(activated.paymentReference, IDEMPOTENCY_STATUS.PAID);
    if (reference !== activated.paymentReference) await this.idempotencyKeys.closeByReference(reference, IDEMPOTENCY_STATUS.PAID);

    this.logger.log(`Monthly pass ${activated._id} active ${startsAt.toISOString()} → ${endsAt.toISOString()}`);
    await this.runActivatedHandlers(activated);
    return activated;
  }

  // The pass is paid and credited whatever happens here, so a failing
  // handler (e.g. the held session filled up) is logged, never thrown.
  async runActivatedHandlers(pass: MonthlyPassRow): Promise<void> {
    for (const handler of this.activatedHandlers) {
      try {
        await handler(pass);
      } catch (error: unknown) {
        this.logger.error(`After-activation step failed for monthly pass ${pass._id}: ${errorMessage(error)}`);
      }
    }
    if (pass.holdSessionId) await this.releaseHold(pass); // joined or not, the hold is done
  }

  // Owner + platform ledger rows for a paid pass. Every posting is keyed on
  // the paid reference, so re-running posts nothing twice. Throws on failure
  // so the webhook is redelivered.
  private async postLedger(pass: MonthlyPassRow, paystackFee?: number) {
    const reference = pass.paidReference as string;
    const meta = { passId: pass._id.toString(), userId: pass.userId.toString(), locationId: pass.locationId.toString() };

    const ownerWallet = await this.walletService.getWalletByUserId(pass.ownerId.toString());
    const credit = await this.walletService.creditWallet(
      ownerWallet._id,
      pass.baseAmount,
      TransactionSource.MONTHLY_PASS,
      reference,
      { ...meta, chargedAmount: pass.amount, commissionAmount: pass.commissionAmount },
    );

    await this.platformPosting.postPlatformEntries({
      reference,
      commissionAmount: pass.commissionAmount,
      processingFee: pass.processingFee,
      paystackFee: paystackFee ?? pass.paystackFee,
      meta,
    });

    if (!pass.transactionId && credit?._id) {
      await this.passes.findOneAndUpdate({ _id: pass._id }, { transactionId: credit._id });
    }
  }

  // ─── Refunds (charges that can't become a pass) ────────────────────────

  // A pass that was never activated (checkout lapsed, or the pitch stopped
  // selling) was paid after all: refund it in full. Nothing was credited.
  private async refundUnusedPayment(
    pass: MonthlyPassRow,
    from: MONTHLY_PASS_STATUS,
    reference: string,
    amount: number,
    paystackFee: number | undefined,
    reason: string,
  ) {
    const claimed = await this.passes.transition(pass._id, from, {
      status: MONTHLY_PASS_STATUS.REFUND_PENDING,
      paidReference: reference,
      paidAt: new Date(),
      refundReason: reason,
    });
    if (!claimed) return this.confirmPass(reference, amount, paystackFee); // settled by another caller just now
    await this.releaseHold(claimed);
    await this.platformPosting.postPaystackFee(reference, paystackFee, { passId: claimed._id.toString(), refund: 'true' });
    return this.requestRefund(claimed, reference, amount, reason);
  }

  // A second charge for a pass that's already paid: recorded on its own row
  // and refunded in full. Never credited to anyone.
  private async refundExtraCharge(original: MonthlyPassRow, reference: string, amount: number, paystackFee?: number) {
    const reason = 'Refund: this monthly pass was already paid';
    let extra: MonthlyPassRow;
    try {
      extra = (await this.passes.create({
        userId: original.userId,
        locationId: original.locationId,
        ownerId: original.ownerId,
        baseAmount: 0,
        commissionAmount: 0,
        commissionPercentage: 0,
        processingFee: 0,
        amount,
        status: MONTHLY_PASS_STATUS.REFUND_PENDING,
        paymentReference: `EXTRA_${reference}`,
        previousReferences: [],
        paidReference: reference,
        paidAt: new Date(),
        expiresAt: new Date(),
        duplicateOf: original._id,
        refundReason: reason,
      })) as MonthlyPassRow;
    } catch (error: unknown) {
      if (isDuplicateKeyError(error)) return this.passes.findByReference(`EXTRA_${reference}`); // redelivery
      throw error;
    }
    this.logger.warn(`Extra charge ${reference} (${amount} kobo) on monthly pass ${original._id} — refunding in full`);
    await this.platformPosting.postPaystackFee(reference, paystackFee, { passId: extra._id.toString(), duplicateOf: original._id.toString() });
    return this.requestRefund(extra, reference, amount, reason);
  }

  private async requestRefund(row: MonthlyPassRow, reference: string, amount: number, reason: string) {
    try {
      const refund = await this.paystack.refundTransaction(reference, amount, reason);
      return this.passes.findOneAndUpdate({ _id: row._id }, { refundReference: refund?.id?.toString() }) as Promise<MonthlyPassRow | null>;
    } catch (error: unknown) {
      this.logger.error(`CRITICAL: refund request for monthly pass payment ${reference} failed (${errorMessage(error)}) — needs manual follow-up`);
      return this.passes.findOneAndUpdate({ _id: row._id }, { status: MONTHLY_PASS_STATUS.REFUND_FAILED }) as Promise<MonthlyPassRow | null>;
    }
  }

  // refund.* webhooks. A no-op for references that aren't monthly passes.
  async handleRefundWebhookEvent(event: string, transactionReference: string | undefined): Promise<void> {
    if (!transactionReference) return;
    const row = await this.passes.findRefundByPaidReference(transactionReference);
    if (!row) return;

    if (event === 'refund.processed') {
      await this.passes.findOneAndUpdate({ _id: row._id }, { status: MONTHLY_PASS_STATUS.REFUNDED, refundedAt: new Date() });
      this.logger.log(`Monthly pass payment ${transactionReference} refunded`);
    } else if (event === 'refund.failed' || event === 'refund.needs-attention') {
      await this.passes.findOneAndUpdate({ _id: row._id }, { status: MONTHLY_PASS_STATUS.REFUND_FAILED });
      this.logger.error(`Refund ${event} for monthly pass payment ${transactionReference} (row ${row._id}) — needs manual follow-up`);
    }
  }

  // ─── Lapsed checkouts ──────────────────────────────────────────────────

  // Every minute: a checkout unpaid after 30 minutes is checked with Paystack
  // (confirmed if it was paid after all) and otherwise cancelled.
  @Cron(CronExpression.EVERY_MINUTE, { name: 'expire-monthly-pass-checkouts' })
  async expireLapsedCheckouts(): Promise<void> {
    const lapsed = await this.passes.findLapsedLegacyCheckouts(new Date());
    for (const pass of lapsed) {
      try {
        const paid = await this.findPaidReference(pass);
        if (paid === 'unknown') continue; // Paystack unreachable: try next minute
        if (paid) {
          await this.confirmPass(paid.reference, paid.amount, paid.fees);
          continue;
        }
        const cancelled = await this.passes.transition(pass._id, MONTHLY_PASS_STATUS.PENDING, { status: MONTHLY_PASS_STATUS.CANCELLED });
        if (cancelled) {
          await this.releaseHold(cancelled);
          await this.idempotencyKeys.closeByReference(cancelled.paymentReference, IDEMPOTENCY_STATUS.EXPIRED);
        }
      } catch (error: unknown) {
        this.logger.error(`Failed to settle lapsed monthly pass checkout ${pass._id}: ${errorMessage(error)}`);
      }
    }
  }

  // Asks Paystack about every reference this checkout used: the paid one,
  // null if none was paid, or 'unknown' if Paystack couldn't be reached.
  async findPaidReference(pass: MonthlyPassRow): Promise<PaidCharge | null | 'unknown'> {
    let unknown = false;
    for (const reference of [pass.paymentReference, ...(pass.previousReferences ?? [])]) {
      try {
        const tx = await this.paystack.verifyTransaction(reference);
        if (tx?.status === 'success') return { reference, amount: tx.amount, fees: tx.fees };
      } catch (error: unknown) {
        const status = httpStatusOf(error);
        // 4xx = Paystack has no successful record of it. Else we don't know.
        if (!status || status >= 500) unknown = true;
      }
    }
    return unknown ? 'unknown' : null;
  }

  // ─── Reading ───────────────────────────────────────────────────────────

  async myPasses(userId: Types.ObjectId): Promise<PassView[]> {
    const rows = await this.passes.findForUser(userId);
    return rows.map((row) => this.toView(row));
  }

  // The pass screen for one pitch: the price, and the player's current and
  // queued passes there.
  async myPassAtPitch(locationId: string, userId: Types.ObjectId) {
    if (!Types.ObjectId.isValid(locationId)) throw new NotFoundException('Pitch not found');
    const pitch = (await this.locations.findOne({ _id: new Types.ObjectId(locationId) })) as PitchRow | null;
    if (!pitch) throw new NotFoundException('Pitch not found');

    const selling = this.isMonthlyPitch(pitch) && !pitch.monthlyPassSalesPaused;
    const now = new Date();
    const passes = (await this.passes.findUnexpiredAtPitch(pitch._id, now, userId)).map((row) => this.toView(row, now));

    return {
      locationId: pitch._id.toString(),
      isMonthlyPitch: this.isMonthlyPitch(pitch),
      salesPaused: pitch.monthlyPassSalesPaused === true,
      provider: this.orchestrator.providerName(),
      // What a new pass costs now (kobo), when the pitch is selling: through Paystack / from the wallet.
      price: selling ? await this.priceFor(pitch.paymentPerPersonMonthly as number, PaymentMethod.PROVIDER) : null,
      walletPrice: selling ? await this.priceFor(pitch.paymentPerPersonMonthly as number, PaymentMethod.WALLET) : null,
      current: passes.find((p) => p.state === 'ACTIVE') ?? null,
      queued: passes.filter((p) => p.state === 'QUEUED'),
    };
  }

  // Owner view (M01): who holds a pass now or queued, and pass income.
  async ownerOverview(locationId: string, ownerId: Types.ObjectId) {
    if (!Types.ObjectId.isValid(locationId)) throw new NotFoundException('Pitch not found');
    const pitch = (await this.locations.findOne({ _id: new Types.ObjectId(locationId) })) as PitchRow | null;
    if (!pitch) throw new NotFoundException('Pitch not found');
    if (pitch.owner?.toString() !== ownerId.toString()) throw new ForbiddenException('You do not own this pitch');

    const now = new Date();
    const rows = await this.passes.findUnexpiredAtPitch(pitch._id, now);
    const holders = rows.map((row) => ({ ...this.toView(row, now), player: row.userId }));
    return {
      locationId: pitch._id.toString(),
      activeCount: holders.filter((h) => h.state === 'ACTIVE').length,
      queuedCount: holders.filter((h) => h.state === 'QUEUED').length,
      revenue: await this.passes.revenueAtPitch(pitch._id), // kobo credited to the owner, all time
      salesPaused: pitch.monthlyPassSalesPaused === true,
      passes: holders,
    };
  }

  toView(row: MonthlyPassRow, now = new Date()): PassView {
    const location = row.locationId as unknown;
    const populated = typeof location === 'object' && location !== null && 'name' in location
      ? (location as { _id: Types.ObjectId; name?: string; address?: string; pitchPhoto?: string })
      : null;
    return {
      _id: row._id.toString(),
      locationId: (populated?._id ?? row.locationId).toString(),
      pitch: populated
        ? { _id: populated._id.toString(), name: populated.name, address: populated.address, pitchPhoto: populated.pitchPhoto }
        : null,
      state: this.stateOf(row, now),
      startsAt: row.startsAt ?? null,
      endsAt: row.endsAt ?? null,
      daysLeft: row.status === MONTHLY_PASS_STATUS.ACTIVE && row.endsAt && row.endsAt > now
        ? Math.ceil((row.endsAt.getTime() - now.getTime()) / DAY_MS)
        : null,
      amount: row.amount,
      baseAmount: row.baseAmount,
      commissionAmount: row.commissionAmount,
      processingFee: row.processingFee,
      paidAt: row.paidAt ?? null,
      method: row.method ?? null,
    };
  }

  private stateOf(row: MonthlyPassRow, now: Date): PassState {
    if (row.status !== MONTHLY_PASS_STATUS.ACTIVE) return row.status;
    if (row.startsAt && row.startsAt > now) return 'QUEUED';
    if (row.endsAt && row.endsAt <= now) return 'EXPIRED';
    return 'ACTIVE';
  }
}
