import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { SchemaTypes, Types } from 'mongoose';
import { AbstractDocument } from './abstract.schema';
import {
  TournamentFeeMode,
  TournamentFormat,
  TournamentPitchDayStatus,
  TournamentPitchStatus,
  TournamentPrizeType,
  TournamentStatus,
} from '../typings/global.interface';
import { PITCH_CITY } from '../types/common';

// One playing day. A tournament has 1..n days, not necessarily consecutive.
// date/startTime/mustFinishBy are what the organiser typed (Lagos wall clock);
// startsAt/endsAt are the same window as instants, derived on save. A finish
// time at or before the start time means the window runs past midnight.
@Schema({ _id: false })
export class TournamentDay {
  @Prop({ type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ })
  date: string;

  @Prop({ type: String, required: true, match: /^\d{2}:\d{2}$/ })
  startTime: string;

  @Prop({ type: String, required: true, match: /^\d{2}:\d{2}$/ })
  mustFinishBy: string;

  @Prop({ type: Date, required: true })
  startsAt: Date;

  @Prop({ type: Date, required: true })
  endsAt: Date;
}
export const TournamentDaySchema = SchemaFactory.createForClass(TournamentDay);

// One day of a pitch booking, decided by the owner on its own.
// startTime/mustFinishBy/startsAt/endsAt are the hours HELD now: what the
// organiser asked, what the owner suggested instead, or what was agreed.
// PENDING, APPROVED and SUGGESTED days hold the pitch; DECLINED ones don't.
@Schema({ _id: false })
export class TournamentPitchDay {
  @Prop({ type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ })
  date: string;

  @Prop({ type: String, required: true, match: /^\d{2}:\d{2}$/ })
  startTime: string;

  @Prop({ type: String, required: true, match: /^\d{2}:\d{2}$/ })
  mustFinishBy: string;

  @Prop({ type: Date, required: true })
  startsAt: Date;

  @Prop({ type: Date, required: true })
  endsAt: Date;

  // What the organiser asked, kept once the owner suggests other hours.
  @Prop({ type: String, match: /^\d{2}:\d{2}$/ })
  askedStartTime?: string;

  @Prop({ type: String, match: /^\d{2}:\d{2}$/ })
  askedMustFinishBy?: string;

  @Prop({ type: String, enum: Object.values(TournamentPitchDayStatus), default: TournamentPitchDayStatus.PENDING })
  status: TournamentPitchDayStatus;

  @Prop({ type: String, trim: true })
  declineReason?: string;

  @Prop({ type: Date })
  decidedAt?: Date;
}
export const TournamentPitchDaySchema = SchemaFactory.createForClass(TournamentPitchDay);

// A booking request for one listed pitch, for the days the organiser picked
// at it (each decided on its own). Any listed pitch can be picked, as for
// sessions. The hire price is display-only — the organiser pays the owner
// directly — snapshotted at submit so a later price change doesn't move it;
// null when the owner hasn't set one. A pitch with no owner has nobody to ask
// and is approved at once.
@Schema()
export class TournamentPitch {
  _id: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Location', required: true })
  location: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User' })
  owner?: Types.ObjectId;

  @Prop({ type: String, required: true })
  name: string;

  // Kobo per hour, copied from Location.tournamentHirePerHour (null: not set).
  @Prop({ type: Number, min: 0, default: null })
  hirePerHour: number | null;

  // Kobo: this booking's held hours × hirePerHour. Shown, never charged.
  @Prop({ type: Number, min: 0, default: null })
  hireTotal: number | null;

  @Prop({ type: [TournamentPitchDaySchema], default: [] })
  days: TournamentPitchDay[];

  // Summary of `days`, kept in step on every write (bookingStatus):
  // DECLINED when no day is held, PENDING while any day awaits an answer,
  // otherwise APPROVED.
  @Prop({ type: String, enum: Object.values(TournamentPitchStatus), default: TournamentPitchStatus.PENDING })
  status: TournamentPitchStatus;

  @Prop({ type: Date })
  decidedAt?: Date;

  @Prop({ type: String, trim: true })
  declineReason?: string;
}
export const TournamentPitchSchema = SchemaFactory.createForClass(TournamentPitch);

@Schema({ _id: false })
export class TournamentEntry {
  @Prop({ type: String, enum: Object.values(TournamentFeeMode), required: true })
  mode: TournamentFeeMode;

  // Kobo per team (0 when FREE). i-One's commission and the processing fee
  // are added on top of each contribution at checkout, like sessions.
  @Prop({ type: Number, required: true, min: 0 })
  amount: number;

  @Prop({ type: Date, required: true })
  closesAt: Date;
}
export const TournamentEntrySchema = SchemaFactory.createForClass(TournamentEntry);

@Schema({ _id: false })
export class TournamentPrizePlace {
  @Prop({ type: Number, required: true, enum: [1, 2, 3] })
  place: number;

  // Kobo. Display only — prizes are handed out offline.
  @Prop({ type: Number, required: true, min: 1 })
  amount: number;
}
export const TournamentPrizePlaceSchema = SchemaFactory.createForClass(TournamentPrizePlace);

// What the organiser promises the winners. Shown to players; the app never
// holds or pays it.
@Schema({ _id: false })
export class TournamentPrize {
  @Prop({ type: String, enum: Object.values(TournamentPrizeType), required: true })
  type: TournamentPrizeType;

  @Prop({ type: [TournamentPrizePlaceSchema], default: [] })
  places: TournamentPrizePlace[];

  @Prop({ type: String, trim: true })
  description?: string;
}
export const TournamentPrizeSchema = SchemaFactory.createForClass(TournamentPrize);

@Schema({ _id: false })
export class TournamentGroups {
  @Prop({ type: Number, required: true, min: 2 })
  count: number;

  @Prop({ type: Number, required: true, min: 1 })
  advancePerGroup: number;
}
export const TournamentGroupsSchema = SchemaFactory.createForClass(TournamentGroups);

@Schema({ timestamps: true })
export class Tournament extends AbstractDocument {
  @Prop({ type: String, required: true, trim: true })
  name: string;

  @Prop({ type: String, default: '' })
  description: string;

  // The organiser's own rules, as they type them (fix #6). '' = none.
  @Prop({ type: String, default: '' })
  rules: string;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  organizer: Types.ObjectId;

  @Prop({ type: String, enum: Object.values(TournamentFormat), required: true })
  format: TournamentFormat;

  @Prop({ type: Number, required: true, min: 2, max: 32 })
  teamCount: number;

  // Deprecated: squads have no fixed size (up to a team's 30 players). Kept
  // for older tournaments and apps; never enforced.
  @Prop({ type: Number, min: 1 })
  squadSize?: number;

  @Prop({ type: Number, required: true, min: 1 })
  playersPerSide: number;

  // Whole match, e.g. 30 for 2 × 15.
  @Prop({ type: Number, required: true, min: 1 })
  matchLengthMin: number;

  @Prop({ type: Number, default: 10, min: 0 })
  changeoverMin: number;

  // GROUPS_KNOCKOUT only.
  @Prop({ type: TournamentGroupsSchema })
  groups?: TournamentGroups;

  @Prop({ type: Boolean, default: false })
  thirdPlaceMatch: boolean;

  // Derived from the pitch bookings (deriveDays): per date, the earliest
  // start to the latest finish across pitches. Read for listing by date,
  // labels and result lookups; clash checks read each booking's own days.
  @Prop({ type: [TournamentDaySchema], default: [] })
  days: TournamentDay[];

  // First day's start and last day's end, for listing and time checks.
  @Prop({ type: Date, required: true })
  startsAt: Date;

  @Prop({ type: Date, required: true })
  endsAt: Date;

  @Prop({ type: [TournamentPitchSchema], default: [] })
  pitches: TournamentPitch[];

  // Chosen by the organiser; players browse by city. Any picked pitch that
  // has a city must be in this one.
  @Prop({ type: String, enum: Object.values(PITCH_CITY), required: true })
  city: PITCH_CITY;

  @Prop({ type: TournamentEntrySchema, required: true })
  entry: TournamentEntry;

  @Prop({ type: TournamentPrizeSchema, required: true })
  prize: TournamentPrize;

  @Prop({ type: String, enum: Object.values(TournamentStatus), default: TournamentStatus.DRAFT })
  status: TournamentStatus;

  @Prop({ type: Date })
  statusChangedAt?: Date;

  @Prop({ type: Date })
  submittedAt?: Date;

  // AWAITING_DECISION only: auto-cancel if the organiser hasn't chosen by then.
  @Prop({ type: Date })
  decisionDeadline?: Date;

  // Set when the organiser confirms teams; entry money credited to them
  // becomes withdrawable from then on.
  @Prop({ type: Date })
  fundsReleasedAt?: Date;

  // When fixtures were last generated (regenerated freely until the schedule
  // is published, i.e. the tournament moves to SCHEDULED).
  @Prop({ type: Date })
  fixturesGeneratedAt?: Date;

  @Prop({ type: String, trim: true })
  cancelledReason?: string;

  @Prop({ type: [{ type: SchemaTypes.ObjectId, ref: 'Team' }], default: [] })
  registeredTeams: Types.ObjectId[];

  createdAt?: Date;
  updatedAt?: Date;
}

export const TournamentSchema = SchemaFactory.createForClass(Tournament);
TournamentSchema.index({ status: 1, startsAt: 1 });
TournamentSchema.index({ city: 1, status: 1, startsAt: 1 });
TournamentSchema.index({ organizer: 1, status: 1 });
TournamentSchema.index({ 'pitches.location': 1, status: 1 });
TournamentSchema.index({ 'pitches.owner': 1, 'pitches.status': 1 });
// Owner approve/decline find the tournament by booking id.
TournamentSchema.index({ 'pitches._id': 1 });
// Jobs: entries closing, organiser decision overdue.
TournamentSchema.index({ status: 1, 'entry.closesAt': 1 });
TournamentSchema.index({ status: 1, decisionDeadline: 1 }, { partialFilterExpression: { decisionDeadline: { $exists: true } } });
