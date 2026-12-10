import { Injectable, Logger } from '@nestjs/common';
import { AbstractRepository } from '@app/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  PaymentRefund,
  PaymentRefundState,
  Transaction,
  TransactionSource,
  TransactionStatus,
} from '@app/common/schemas/transaction.schema';
import { ApiCall, PaymentMethod, PaymentType } from '@app/common';

// Calls kept per transaction (oldest dropped first).
const MAX_API_CALLS = 20;

@Injectable()
export class TransactionRepository extends AbstractRepository<Transaction> {
  protected readonly logger = new Logger(TransactionRepository.name);

  constructor(@InjectModel(Transaction.name) transactionModel: Model<Transaction>) {
    super(transactionModel);
  }

  // Records a provider call on the payment it belongs to: appended to
  // apiCalls (capped) and shown as the latest apiRequest / apiResponse.
  async recordApiCall(transactionId: Types.ObjectId, call: ApiCall): Promise<void> {
    await this.model
      .updateOne(
        { _id: transactionId },
        {
          $push: { apiCalls: { $each: [call], $slice: -MAX_API_CALLS } },
          $set: { apiRequest: call.request ?? null, apiResponse: call.response ?? (call.error ? { error: call.error } : null) },
        },
      )
      .exec();
  }

  // A payment made through the PaymentOrchestrator, by its reference.
  findPayment(reference: string): Promise<Transaction | null> {
    return this.model.findOne({ reference, paymentType: { $exists: true } }).lean<Transaction>().exec();
  }

  // How the payer paid inside the provider (card, bank_transfer…), on a
  // payment that was refused and sent back (a credited one gets it when posted).
  async recordChannel(transactionId: Types.ObjectId, channel: string | undefined): Promise<void> {
    if (!channel) return;
    await this.model.updateOne({ _id: transactionId }, { $set: { channel } }).exec();
  }

  // PENDING → FAILED with the reason (no money moved). False if it wasn't pending.
  async failPending(transactionId: Types.ObjectId, reason: string): Promise<boolean> {
    const res = await this.model
      .updateOne(
        { _id: transactionId, status: TransactionStatus.PENDING },
        { $set: { status: TransactionStatus.FAILED, 'metadata.failureReason': reason } },
      )
      .exec();
    return res.modifiedCount === 1;
  }

  // Confirmed top-ups on this wallet, newest first (for sending a balance back).
  findRefundableTopUps(walletId: Types.ObjectId): Promise<Transaction[]> {
    return this.model
      .find({ walletId, paymentType: PaymentType.WALLET_TOPUP, status: TransactionStatus.SUCCESS })
      .sort({ createdAt: -1 })
      .lean<Transaction[]>()
      .exec();
  }

  // Claims `amount` of a top-up for refunding, only if nobody else claimed it
  // meanwhile (refundedAmount still `expected`). Stops a double refund.
  async claimRefund(transactionId: Types.ObjectId, expected: number, amount: number): Promise<boolean> {
    const res = await this.model
      .updateOne(
        {
          _id: transactionId,
          $or: [{ 'metadata.refundedAmount': expected }, ...(expected === 0 ? [{ 'metadata.refundedAmount': { $exists: false } }] : [])],
        },
        { $set: { 'metadata.refundedAmount': expected + amount } },
      )
      .exec();
    return res.modifiedCount === 1;
  }

  // Withdrawals from this wallet started on or after `since`.
  async findWithdrawalsSince(walletId: Types.ObjectId, since: Date): Promise<Array<{ reference: string; amount: number }>> {
    return this.model
      .find({ walletId, source: TransactionSource.WITHDRAWAL, createdAt: { $gte: since } })
      .select('reference amount')
      .lean<Array<{ reference: string; amount: number }>>();
  }

  // ─── Refunds of confirmed payments (see PaymentRefundState) ─────────────
  // Claims a confirmed payment for refunding; false if already claimed.
  async claimPaymentRefund(transactionId: Types.ObjectId, refund: PaymentRefund): Promise<boolean> {
    const res = await this.model
      .updateOne({ _id: transactionId, status: TransactionStatus.SUCCESS, refund: { $exists: false } }, { $set: { refund } })
      .exec();
    return res.modifiedCount === 1;
  }

  async setRefundState(
    transactionId: Types.ObjectId,
    from: PaymentRefundState,
    to: PaymentRefundState,
    extra: Partial<Pick<PaymentRefund, 'sentAt' | 'lastError'>> = {},
  ): Promise<boolean> {
    const set: Record<string, unknown> = { 'refund.state': to };
    for (const [k, v] of Object.entries(extra)) set[`refund.${k}`] = v;
    const res = await this.model.updateOne({ _id: transactionId, 'refund.state': from }, { $set: set }).exec();
    return res.modifiedCount === 1;
  }

  async recordRefundFailure(transactionId: Types.ObjectId, error: string): Promise<void> {
    await this.model
      .updateOne({ _id: transactionId }, { $set: { 'refund.lastError': error.slice(0, 500) }, $inc: { 'refund.attempts': 1 } })
      .exec();
  }

  // Refunds not finished: claimed before `claimedBefore` (a crash between
  // steps) and not SENT yet, fewest attempts first.
  findUnfinishedRefunds(claimedBefore: Date, limit: number): Promise<Transaction[]> {
    return this.model
      .find({ 'refund.state': { $in: [PaymentRefundState.CLAIMED, PaymentRefundState.REVERSED] }, 'refund.claimedAt': { $lt: claimedBefore } })
      .sort({ 'refund.attempts': 1, 'refund.claimedAt': 1 })
      .limit(limit)
      .lean<Transaction[]>()
      .exec();
  }

  // Provider checkouts of this type still PENDING since before `startedBefore`.
  findStalePending(paymentType: PaymentType, startedBefore: Date, limit: number): Promise<Transaction[]> {
    return this.model
      .find({ paymentType, method: PaymentMethod.PROVIDER, status: TransactionStatus.PENDING, createdAt: { $lt: startedBefore } })
      .sort({ createdAt: 1 })
      .limit(limit)
      .lean<Transaction[]>()
      .exec();
  }

  // Confirmed, not yet refunded tournament entry payments of a team.
  findRefundableTeamPayments(teamId: string, limit: number): Promise<Transaction[]> {
    return this.model
      .find({
        paymentType: PaymentType.TOURNAMENT_ENTRY,
        'metadata.teamId': teamId,
        status: TransactionStatus.SUCCESS,
        refund: { $exists: false },
      })
      .limit(limit)
      .lean<Transaction[]>()
      .exec();
  }

  // Does this team still have card checkouts open or refunds unfinished?
  async teamHasOpenPayments(teamId: string): Promise<boolean> {
    const open = await this.model
      .exists({
        paymentType: PaymentType.TOURNAMENT_ENTRY,
        'metadata.teamId': teamId,
        $or: [
          { status: TransactionStatus.PENDING },
          { 'refund.state': { $in: [PaymentRefundState.CLAIMED, PaymentRefundState.REVERSED] } },
        ],
      })
      .exec();
    return open !== null;
  }

  // How much of a team's fee each player has paid (confirmed, not refunded).
  async paidByPlayer(teamId: string): Promise<Map<string, number>> {
    const rows = await this.model.aggregate<{ _id: Types.ObjectId; paid: number }>([
      {
        $match: {
          paymentType: PaymentType.TOURNAMENT_ENTRY,
          'metadata.teamId': teamId,
          status: TransactionStatus.SUCCESS,
          refund: { $exists: false },
        },
      },
      { $group: { _id: '$initiatedBy', paid: { $sum: '$amount' } } },
    ]);
    return new Map(rows.map((r) => [String(r._id), r.paid]));
  }

  // Withdrawals whose bank transfer is still on its way, started before `before`.
  findPendingWithdrawals(before: Date, limit: number): Promise<Transaction[]> {
    return this.model
      .find({ source: TransactionSource.WITHDRAWAL, 'metadata.transferStatus': 'PENDING', createdAt: { $lt: before } })
      .sort({ createdAt: 1 })
      .limit(limit)
      .lean<Transaction[]>()
      .exec();
  }
}
