import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { SchemaTypes, Types } from 'mongoose';
import { AbstractDocument } from './abstract.schema';
import { LOCATION_PRICING_OPTION, MATCH_TYPE, ROTATION_FORMAT, SESSION_PAYMENT_MODE, SESSION_STATUS, WINNING_DECIDER } from '../types/common';

// A member who joined using a monthly pass (snapshot taken at join time).
export interface PassHolder {
  userId: Types.ObjectId;
  passId: Types.ObjectId;
}

// Why a session was cancelled automatically (unset for a manual cancel).
export enum SESSION_CANCEL_REASON {
  // Paid, but not ready (never filled / not fully paid) 10 min after kick-off.
  NOT_READY = 'NOT_READY',
  // Started but never given a date and time, for 24 hours.
  NEVER_CONFIGURED = 'NEVER_CONFIGURED',
  // Fewer than two teams' worth of players when it locked (20 min before kick-off).
  NOT_ENOUGH_PLAYERS = 'NOT_ENOUGH_PLAYERS',
}

// A member who is at the pitch: tapped "I'm here" (SELF) or was ticked by
// the captain or a deputy (CAPTAIN). Only checked-in players get a team.
export const CHECK_IN_METHODS = ['SELF', 'CAPTAIN'] as const;
export type CheckInMethod = (typeof CHECK_IN_METHODS)[number];
export interface CheckIn {
  userId: Types.ObjectId;
  at: Date;
  by: Types.ObjectId;
  method: CheckInMethod;
}

// A spot held for a player who is buying a pass to join (MP-5). Counts
// against capacity until `expiresAt`; released when the checkout lapses.
export interface PassHold extends PassHolder {
  expiresAt: Date;
}

@Schema({ timestamps: true, versionKey: false })
export class Session extends AbstractDocument {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Location' })
  location: string;

  @Prop({ default: 0 })
  playersPerTeam: number;

  @Prop({ default: 0 })
  setNumber: number;

  @Prop({ default: 0 })
  minsPerSet: number;

  @Prop({ default: 0 })
  timeDuration: number;

  @Prop({ default: null })
  startTime: Date;

  @Prop({ default: null })
  stopTime: Date;

  @Prop({ type: String, enum: Object.values(WINNING_DECIDER), default: WINNING_DECIDER.PENALTY })
  winningDecider: WINNING_DECIDER;

  // Sessions created before rotation existed read as WINNER_STAYS via this
  // default. Safe: nothing behaved differently before, and their matches have
  // no `waiting` queue so no new games get generated for them.
  @Prop({ type: String, enum: Object.values(ROTATION_FORMAT), default: ROTATION_FORMAT.WINNER_STAYS })
  rotationFormat: ROTATION_FORMAT;

  @Prop({ default: false })
  inProgress: boolean;

  @Prop({ default: false })
  finished: boolean;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User' })
  captain: string;

  @Prop({ type: [{ type: Types.ObjectId, ref: 'User' }] })
  members: string[];

  @Prop({ default: 0 })
  maxNumber: number;

  @Prop({ default: false })
  isFull: boolean;

  @Prop({ type:String, default: MATCH_TYPE.FRIENDLY })
  matchType: MATCH_TYPE;

  // Kobo — see Wallet.balance for the app-wide currency unit convention.
  @Prop({ type: Number, required: false, min: 0 })
  paymentAmount: number;

  @Prop({ type: Boolean, default: false })
  paymentRequired: boolean;

  @Prop({ type: Boolean, default: false })
  allPaymentsCompleted: boolean;

  @Prop({ type: Date, required: false })
  paymentDeadline: Date;

  @Prop({ type: String, enum: ['NOT_INITIATED', 'PENDING', 'COMPLETED', 'EXPIRED'], default: 'NOT_INITIATED' })
  paymentStatus: string;

  // Lifecycle status — see SESSION_STATUS for what this does and doesn't track.
  // NOTE: existing session documents predate this field and won't have it set.
  // Read paths that branch on `status` should not assume it's always present
  // until the backfill migration (src/helpers/migrate-session-status.ts) has
  // been run; new documents get the default below automatically.
  @Prop({ type: String, enum: Object.values(SESSION_STATUS), default: SESSION_STATUS.OPEN })
  status: SESSION_STATUS;

  @Prop({ type: Boolean, default: false })
  allRefunded: boolean;

  // POOL is the default going forward. NOTE: Mongoose applies this default
  // when hydrating documents that lack the field, so sessions created before
  // pooling MUST be backfilled to PER_PERSON (src/helpers/migrate-pool-payments.ts)
  // before deploying — otherwise they'd be read as POOL mid-payment.
  @Prop({ type: String, enum: Object.values(SESSION_PAYMENT_MODE), default: SESSION_PAYMENT_MODE.POOL })
  paymentMode: SESSION_PAYMENT_MODE;

  // POOL only. Kobo, base (owner's price × hours, before commission).
  @Prop({ type: Number, required: false, min: 0 })
  paymentTarget: number;

  // POOL only. Base kobo of PAID contributions / of contributions currently
  // reserved by an in-flight checkout. These exist as an atomic concurrency
  // guard (so two players can't both pay the last ₦10k) and a fast read for
  // the live snapshot — NOT as a balance. SessionPayment rows + the ledger
  // stay the source of truth; SessionPaymentService.recomputePool rebuilds
  // both from the rows.
  @Prop({ type: Number, default: 0, min: 0 })
  amountPaid: number;

  @Prop({ type: Number, default: 0, min: 0 })
  amountReserved: number;

  // ─── Monthly pitches ───────────────────────────────────────────────────
  // Set when the session was created at a monthly pitch: there is no
  // session bill; every member needs a monthly pass covering startTime.
  // A snapshot — never re-read from the pitch, so a later pricing change
  // doesn't change this session.
  @Prop({ type: Boolean, default: false })
  requiresPass: boolean;

  // The pitch's pricing when the session was created (snapshot).
  @Prop({ type: String, enum: Object.values(LOCATION_PRICING_OPTION), required: false })
  pricingOption?: LOCATION_PRICING_OPTION;

  @Prop({
    type: [{ _id: false, userId: { type: SchemaTypes.ObjectId, ref: 'User' }, passId: { type: SchemaTypes.ObjectId, ref: 'MonthlyPass' } }],
    default: [],
  })
  passHolders: PassHolder[];

  @Prop({
    type: [{ _id: false, userId: { type: SchemaTypes.ObjectId, ref: 'User' }, passId: { type: SchemaTypes.ObjectId, ref: 'MonthlyPass' }, expiresAt: Date }],
    default: [],
  })
  passHolds: PassHold[];

  // Who is at the pitch, in the order they checked in. Empty on sessions
  // from before check-in existed, and when nobody has checked in.
  @Prop({
    type: [{
      _id: false,
      userId: { type: SchemaTypes.ObjectId, ref: 'User' },
      at: Date,
      by: { type: SchemaTypes.ObjectId, ref: 'User' },
      method: { type: String, enum: CHECK_IN_METHODS },
    }],
    default: [],
  })
  checkIns: CheckIn[];

  // Set when the lifecycle job cancelled the session (see SESSION_CANCEL_REASON).
  @Prop({ type: String, enum: Object.values(SESSION_CANCEL_REASON), required: false })
  cancelReason?: SESSION_CANCEL_REASON;

  createdAt?: Date;
}
export const SessionSchema = SchemaFactory.createForClass(Session);
// Indexes to improve query performance for owner dashboard and session lookups
SessionSchema.index({ startTime: 1 });
// Session lifecycle job (SessionLifecycleService): close-out and the paid
// at-risk / auto-cancel sweeps.
SessionSchema.index({ status: 1, stopTime: 1 });
SessionSchema.index({ status: 1, paymentRequired: 1, startTime: 1 });
// "My current session" (SessionRepository.findCurrentForUser).
SessionSchema.index({ members: 1, status: 1, startTime: 1 });
SessionSchema.index({ captain: 1, startTime: 1 });
// The per-minute Player of the Session job looks up recently ended sessions.
SessionSchema.index({ stopTime: 1 });
SessionSchema.index({ location: 1 });
// A pitch's sessions in a time range (availability calendar, clash checks).
SessionSchema.index({ location: 1, startTime: 1 });
SessionSchema.index({ paymentRequired: 1, paymentStatus: 1 });
SessionSchema.index({ allPaymentsCompleted: 1 });
SessionSchema.index({ status: 1 });
