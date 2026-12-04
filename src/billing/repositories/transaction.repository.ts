import { Injectable, Logger } from '@nestjs/common';
import { AbstractRepository } from '@app/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Transaction, TransactionSource, TransactionStatus } from '@app/common/schemas/transaction.schema';
import { ApiCall, PaymentType } from '@app/common';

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
}
