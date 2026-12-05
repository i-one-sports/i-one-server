import { HttpStatus, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Types } from 'mongoose';
import {
  CustomHttpException,
  Location,
  MONTHLY_PASS_STATUS,
  PaymentMethod,
  PaymentType,
  Transaction,
  TransactionSource,
} from '@app/common';
import { LocationRepository } from 'src/locations/locations.repository';
import { MonthlyPassRepository, MonthlyPassRow } from '../../repositories/monthly-pass.repository';
import { MonthlyPassService, PASS_CHECKOUT_TTL_MS, PassAlreadyPaidError } from '../../services/monthly-pass.service';
import { WalletService } from '../../services/wallet.service';
import { isDuplicateKeyError } from '../../utils/mongo-errors';
import { PaymentOrchestrator } from '../payment.orchestrator';
import { Bill, BillHandler, PaymentIntent } from '../payment.types';

// The bill for a 30-day monthly pass. Example, a ₦20,000 pass with 15%
// commission: ₦23,000 from the wallet, ₦23,547.41 through Paystack. The owner is
// credited ₦20,000 at once (not held), i-One the rest.
//
// The pass row is the feature's record (dates, buy-to-join hold); its
// payment is a Transaction with the same reference. At most one unpaid pass
// per player per pitch (unique index), so an earlier unpaid checkout is
// settled before a new one opens: confirmed if it was paid after all, else
// cancelled (a charge on it later is refunded in full).
@Injectable()
export class MonthlyPassHandler implements BillHandler, OnModuleInit {
  private readonly logger = new Logger(MonthlyPassHandler.name);
  readonly type = PaymentType.MONTHLY_PASS;
  readonly allowedMethods = [PaymentMethod.WALLET, PaymentMethod.PROVIDER];
  readonly checkoutTtlMs = PASS_CHECKOUT_TTL_MS;

  constructor(
    private readonly orchestrator: PaymentOrchestrator,
    private readonly service: MonthlyPassService,
    private readonly passes: MonthlyPassRepository,
    private readonly locations: LocationRepository,
    private readonly wallets: WalletService,
  ) {}

  onModuleInit(): void {
    this.orchestrator.registerHandler(this);
  }

  idempotencyKey(intent: PaymentIntent): string {
    return `monthly-pass:${intent.context?.locationId}:${intent.payer.userId}:${intent.method}`;
  }

  async assertCanPay(intent: PaymentIntent): Promise<void> {
    const pitch = await this.service.sellingPitch(String(intent.context?.locationId));
    if (intent.context?.holdSessionId) await this.service.holdTarget(pitch, intent.context.holdSessionId, intent.payer.userId);
  }

  async bill(intent: PaymentIntent): Promise<Bill> {
    const pitch = await this.service.sellingPitch(String(intent.context?.locationId));
    const user = intent.payer.userId;
    await this.settleEarlierCheckout(user, pitch._id as Types.ObjectId);

    const holdSession = intent.context?.holdSessionId ? await this.service.holdTarget(pitch, intent.context.holdSessionId, user) : null;
    const price = await this.service.priceFor(pitch.paymentPerPersonMonthly as number, intent.method);
    const reference = `MONTHLY_PASS_${randomUUID()}`;
    const expiresAt = new Date(Date.now() + PASS_CHECKOUT_TTL_MS);

    let pass: MonthlyPassRow;
    try {
      pass = (await this.passes.create({
        userId: user,
        locationId: pitch._id as Types.ObjectId,
        ownerId: pitch.owner as Types.ObjectId,
        baseAmount: price.baseAmount,
        commissionAmount: price.commissionAmount,
        commissionPercentage: price.commissionPercentage,
        processingFee: price.processingFee,
        amount: price.amount,
        status: MONTHLY_PASS_STATUS.PENDING,
        method: intent.method,
        paymentReference: reference,
        previousReferences: [],
        expiresAt,
        ...(holdSession && { holdSessionId: holdSession._id }),
      })) as MonthlyPassRow;
    } catch (error) {
      if (isDuplicateKeyError(error)) throw this.service.checkoutInProgress(); // one open checkout per player per pitch
      throw error;
    }

    if (holdSession && !(await this.service.placeHold(holdSession._id, user, pass._id, expiresAt))) {
      await this.service.cancelPending(pass._id);
      throw new CustomHttpException('This session just filled up', HttpStatus.CONFLICT, { code: 'SESSION_FULL' });
    }

    const ownerWallet = await this.wallets.getOrCreateWallet(pitch.owner as Types.ObjectId);
    return {
      type: this.type,
      payerId: user,
      base: price.baseAmount,
      commission: price.commissionAmount,
      processingFee: price.processingFee,
      total: price.amount,
      payeeWalletId: ownerWallet._id as Types.ObjectId,
      source: TransactionSource.MONTHLY_PASS,
      description: `Monthly pass — ${pitch.name ?? 'pitch'}`,
      reference,
      metadata: { passId: pass._id.toString(), locationId: pitch._id.toString() },
    };
  }

  // An unpaid pass of theirs here (another method, or an expired checkout):
  // paid after all → "already paid"; otherwise cancelled so a new one can open.
  private async settleEarlierCheckout(userId: Types.ObjectId, locationId: Types.ObjectId): Promise<void> {
    const open = await this.passes.findOpenCheckout(userId, locationId);
    if (!open) return;

    if (open.method) {
      if ((await this.orchestrator.expire(open.paymentReference)) === 'CONFIRMED') {
        throw new PassAlreadyPaidError((await this.passes.findById(open._id)) ?? open);
      }
    } else {
      // Bought before the orchestrator (Paystack-direct).
      const paid = await this.service.findPaidReference(open);
      if (paid === 'unknown') throw this.service.checkoutInProgress();
      if (paid) {
        const confirmed = await this.service.confirmPass(paid.reference, paid.amount, paid.fees);
        throw new PassAlreadyPaidError(confirmed ?? open);
      }
      await this.service.cancelPending(open._id);
    }

    const still = await this.passes.findById(open._id);
    if (still?.status === MONTHLY_PASS_STATUS.PENDING) throw this.service.checkoutInProgress();
  }

  async releaseBill(bill: { base: number; metadata?: Record<string, unknown> }): Promise<void> {
    const passId = bill.metadata?.passId;
    if (passId) await this.service.cancelPending(new Types.ObjectId(String(passId)));
  }

  // A charge that can't become a pass: its checkout was cancelled, or the
  // pitch stopped selling passes meanwhile.
  async refuseReason(payment: Transaction): Promise<string | null> {
    const pass = await this.passOf(payment);
    if (!pass) return 'pass not found';
    if (pass.status !== MONTHLY_PASS_STATUS.PENDING) {
      return pass.status === MONTHLY_PASS_STATUS.CANCELLED ? 'the pass checkout had expired before the payment arrived' : `pass is ${pass.status}`;
    }
    const pitch = (await this.locations.findOne({ _id: pass.locationId })) as Location | null;
    return this.service.isMonthlyPitch(pitch) ? null : 'the pitch stopped selling monthly passes before the payment arrived';
  }

  async onPaid(payment: Transaction): Promise<void> {
    const pass = await this.passOf(payment);
    if (!pass || pass.status !== MONTHLY_PASS_STATUS.PENDING) return; // already active (safe twice)
    await this.service.activatePaid(pass, { reference: payment.reference, transactionId: payment._id as Types.ObjectId });
  }

  async onRefused(payment: Transaction, reason: string): Promise<void> {
    const pass = await this.passOf(payment);
    if (!pass) return;
    for (const from of [MONTHLY_PASS_STATUS.PENDING, MONTHLY_PASS_STATUS.CANCELLED]) {
      const refunding = await this.passes.transition(pass._id, from, {
        status: MONTHLY_PASS_STATUS.REFUND_PENDING,
        paidReference: payment.reference,
        paidAt: new Date(),
        refundReason: `Refund: ${reason}`,
      });
      if (refunding) {
        await this.service.releaseHold(refunding);
        return;
      }
    }
  }

  async onRefundEvent(payment: Transaction, event: string): Promise<void> {
    const pass = await this.passOf(payment);
    if (!pass) return;
    if (event === 'refund.processed') {
      await this.passes.transition(pass._id, MONTHLY_PASS_STATUS.REFUND_PENDING, { status: MONTHLY_PASS_STATUS.REFUNDED, refundedAt: new Date() });
    } else if (event === 'refund.failed' || event === 'refund.needs-attention') {
      await this.passes.transition(pass._id, MONTHLY_PASS_STATUS.REFUND_PENDING, { status: MONTHLY_PASS_STATUS.REFUND_FAILED });
      this.logger.error(`Refund ${event} for monthly pass ${pass._id} (${payment.reference}) — needs a person to follow up`);
    }
  }

  private passOf(payment: Transaction): Promise<MonthlyPassRow | null> {
    const passId = payment.metadata?.passId;
    return passId ? this.passes.findById(new Types.ObjectId(String(passId))) : Promise.resolve(null);
  }
}
