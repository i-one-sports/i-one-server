import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { SchemaTypes, Types } from 'mongoose';
import { AbstractDocument } from './abstract.schema';
import { ApiCall, PaymentMethod, PaymentType } from '../types/payments';

export enum TransactionType {
  CREDIT = 'CREDIT',
  DEBIT = 'DEBIT',
}

export enum TransactionStatus {
  PENDING = 'PENDING',
  SUCCESS = 'SUCCESS',
  FAILED = 'FAILED',
  REVERSED = 'REVERSED',
}

export enum TransactionSource {
  SESSION_PAYMENT = 'SESSION_PAYMENT',
  WALLET_FUNDING = 'WALLET_FUNDING',
  TOURNAMENT_REGISTRATION = 'TOURNAMENT_REGISTRATION',
  MONTHLY_PASS = 'MONTHLY_PASS',
  ADMIN_FUNDING = 'ADMIN_FUNDING',
  WITHDRAWAL = 'WITHDRAWAL',
  TRANSFER = 'TRANSFER',
  REFUND = 'REFUND',
  // PLATFORM wallet movements
  PLATFORM_COMMISSION = 'PLATFORM_COMMISSION',
  COMMISSION_REVERSAL = 'COMMISSION_REVERSAL',
  PROCESSING_FEE_COLLECTED = 'PROCESSING_FEE_COLLECTED',
  PAYSTACK_FEE = 'PAYSTACK_FEE',
  // A player's wallet balance sent back to their card (account deletion).
  WALLET_REFUND = 'WALLET_REFUND',
  // Tournament entry fees (team pools): the payer's wallet debit / the
  // organiser's held credit, their refund, and held money released to the
  // organiser once teams are confirmed (or taken back to held to refund).
  TOURNAMENT_ENTRY = 'TOURNAMENT_ENTRY',
  TOURNAMENT_REFUND = 'TOURNAMENT_REFUND',
  HELD_RELEASED = 'HELD_RELEASED',
  HELD_RETURNED = 'HELD_RETURNED',
}

// Which part of a wallet a transaction moved: the spendable `balance`, or
// `held` (credited but not released yet — not spendable or withdrawable).
export enum WalletBucket {
  BALANCE = 'BALANCE',
  HELD = 'HELD',
}

// Refund of a confirmed payment, step by step, so a crash or a provider
// error part-way is picked up again and nothing is refunded twice:
// CLAIMED (nobody else may refund it) → REVERSED (the payee's and i-One's
// share taken back in the ledger) → SENT (the provider / payer wallet has it).
export enum PaymentRefundState {
  CLAIMED = 'CLAIMED',
  REVERSED = 'REVERSED',
  SENT = 'SENT',
}

export interface PaymentRefund {
  state: PaymentRefundState;
  entry: number; // kobo taken back from the payee
  commission: number; // kobo taken back from i-One
  total: number; // kobo sent back to the payer
  reason: string;
  claimedAt: Date;
  sentAt?: Date;
  attempts: number;
  lastError?: string;
}

@Schema({ timestamps: true, versionKey: false })
export class Transaction extends AbstractDocument {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Wallet', required: true })
  walletId: Types.ObjectId;

  // Owner of the wallet; absent on PLATFORM wallet transactions.
  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: false })
  userId: Types.ObjectId;

  @Prop({ type: String, enum: Object.values(TransactionType), required: true })
  type: TransactionType;

  // Kobo — see Wallet.balance for the app-wide currency unit convention.
  @Prop({ type: Number, required: true, min: 0 })
  amount: number;

  @Prop({ type: Number, required: true })
  balanceBefore: number;

  @Prop({ type: Number, required: true })
  balanceAfter: number;

  @Prop({ type: String, enum: Object.values(TransactionStatus), default: TransactionStatus.PENDING })
  status: TransactionStatus;

  @Prop({ type: String, enum: Object.values(TransactionSource), required: true })
  source: TransactionSource;

  @Prop({ type: String, required: true })
  reference: string;

  @Prop({ type: String, required: false })
  paystackReference: string;

  @Prop({ type: String, required: false })
  description: string;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Session', required: false })
  sessionId: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: false })
  initiatedBy: Types.ObjectId;

  @Prop({ type: Object, required: false })
  metadata: Record<string, any>;

  // ─── Payments made through the PaymentOrchestrator ──────────────────────
  // The transaction IS the payment record: PENDING when the payment starts,
  // completed in place when the provider confirms it. Older rows have none
  // of these.
  @Prop({ type: String, enum: Object.values(PaymentType), required: false })
  paymentType?: PaymentType;

  @Prop({ type: String, enum: Object.values(PaymentMethod), required: false })
  method?: PaymentMethod;

  // The provider that took the money (e.g. 'paystack'); its confirmation and
  // refund always go back to this provider.
  @Prop({ type: String, required: false })
  provider?: string;

  // How the payer paid inside the provider, from its confirmation: 'card',
  // 'bank_transfer', 'ussd', 'bank'… (Paystack's `channel`). Absent for
  // wallet payments and payments made before this was recorded.
  @Prop({ type: String, required: false })
  channel?: string;

  // Every call made to the provider for this payment, oldest first, capped at
  // 20. Sanitised: no card tokens, signatures or contact details.
  @Prop({ type: [Object], default: undefined })
  apiCalls?: ApiCall[];

  // The latest call's request and response, for a quick look.
  @Prop({ type: Object, required: false })
  apiRequest?: Record<string, unknown>;

  @Prop({ type: Object, required: false })
  apiResponse?: Record<string, unknown>;

  // ─── Held money and refunds ─────────────────────────────────────────────
  // Absent = BALANCE (every older row). balanceBefore/After are this bucket's.
  @Prop({ type: String, enum: Object.values(WalletBucket), required: false })
  bucket?: WalletBucket;

  // What the held money is for (e.g. `tournament:<id>`): released or
  // returned to held together.
  @Prop({ type: String, required: false })
  holdKey?: string;

  // Set once a confirmed payment is being refunded (see PaymentRefundState).
  @Prop({ type: Object, required: false })
  refund?: PaymentRefund;

  createdAt?: Date;
  updatedAt?: Date;
}

export const TransactionSchema = SchemaFactory.createForClass(Transaction);

// Indexes for O(1) or O(log n) performance
TransactionSchema.index({ walletId: 1, createdAt: -1 });
TransactionSchema.index({ userId: 1, createdAt: -1 });
TransactionSchema.index({ reference: 1 }, { unique: true });
TransactionSchema.index({ paystackReference: 1 }, { sparse: true });
TransactionSchema.index({ sessionId: 1 });
TransactionSchema.index({ status: 1, createdAt: -1 });
TransactionSchema.index({ source: 1, createdAt: -1 });
TransactionSchema.index({ walletId: 1, paymentType: 1, status: 1, createdAt: -1 }, { sparse: true });
// Held money per purpose (release / return to held sums these).
TransactionSchema.index({ walletId: 1, holdKey: 1 }, { partialFilterExpression: { holdKey: { $exists: true } } });
// Refunds that still need a step (retry job).
TransactionSchema.index({ 'refund.state': 1, 'refund.claimedAt': 1 }, { partialFilterExpression: { 'refund.state': { $exists: true } } });
// Tournament entry payments per team (pool, refunds, expiry).
TransactionSchema.index(
  { 'metadata.teamId': 1, status: 1 },
  { partialFilterExpression: { paymentType: 'TOURNAMENT_ENTRY' } },
);
