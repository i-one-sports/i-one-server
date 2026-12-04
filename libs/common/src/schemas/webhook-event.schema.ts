import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { SchemaTypes, Types } from 'mongoose';
import { AbstractDocument } from './abstract.schema';
import { PaymentType, WebhookOutcome } from '../types/payments';

// Every incoming webhook is stored here BEFORE processing.
// The unique index on eventId means if Paystack sends the same event twice,
// the second insert fails — the handler never runs twice on the same payment.
// This is the primary guard against double-credits on wallet funding.
@Schema({ timestamps: true, versionKey: false })
export class WebhookEvent extends AbstractDocument {
  @Prop({ type: String, required: true })
  provider: string; // 'paystack'

  @Prop({ type: String, required: true })
  event: string; // 'charge.success', 'transfer.success', etc.

  @Prop({ type: String, required: true, unique: true })
  eventId: string; // Paystack payment reference — unique per transaction

  // What the provider sent, sanitised (no card tokens, signatures or contact
  // details). Rows saved before sanitising existed are cleaned by
  // scripts: sanitize-webhook-payloads.
  @Prop({ type: Object, required: true })
  payload: Record<string, any>;

  // ─── Debugging from the database ───────────────────────────────────────
  // The payment reference it was about (charge/transfer reference, or the
  // refunded charge's reference).
  @Prop({ type: String })
  reference?: string;

  // Set when the reference belongs to a payment made through the orchestrator.
  @Prop({ type: String, enum: Object.values(PaymentType) })
  paymentType?: PaymentType;

  // What processing did, and why ("amount mismatch: expected 1029562, got 1000000").
  @Prop({ type: String, enum: Object.values(WebhookOutcome) })
  outcome?: WebhookOutcome;

  @Prop({ type: String })
  outcomeDetail?: string;

  // Why the last processing attempt failed (the provider retries).
  @Prop({ type: Object })
  error?: { message: string; at: Date };

  // Ledger rows this event created.
  @Prop({ type: [SchemaTypes.ObjectId], default: undefined })
  transactionIds?: Types.ObjectId[];

  // How many times the provider delivered it (duplicates included).
  @Prop({ type: Number, default: 1 })
  deliveries?: number;

  @Prop({ type: Date })
  lastDeliveredAt?: Date;

  // false: the signature didn't match. Kept for 30 days, then deleted.
  @Prop({ type: Boolean, default: true })
  signatureValid?: boolean;

  @Prop({ type: Boolean, default: false })
  processed: boolean;

  @Prop({ type: Date })
  processedAt?: Date;

  // Set when a delivery claims this event for processing. If processing
  // threw, `processed` stays false; a later redelivery reclaims it once this
  // is stale (see WebhookService.claimForReprocessing) instead of being
  // dropped as a duplicate.
  @Prop({ type: Date })
  processingStartedAt?: Date;

  @Prop({ type: Number, default: 1 })
  attempts?: number;

  createdAt?: Date;
}

export const WebhookEventSchema = SchemaFactory.createForClass(WebhookEvent);

WebhookEventSchema.index({ processed: 1, createdAt: -1 });
WebhookEventSchema.index({ provider: 1, event: 1 });
WebhookEventSchema.index({ reference: 1 }, { sparse: true });
WebhookEventSchema.index({ outcome: 1, createdAt: -1 });
// Deliveries with a bad signature are only kept for 30 days.
WebhookEventSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: 30 * 24 * 60 * 60, partialFilterExpression: { signatureValid: false }, name: 'rejected_ttl' },
);
