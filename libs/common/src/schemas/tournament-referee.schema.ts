import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { SchemaTypes, Types } from 'mongoose';
import { AbstractDocument } from './abstract.schema';
import { REFEREE_MODE, REFEREE_STATUS } from '../types/common';

// A tournament's referee roster, per pitch — the same shape and rules as a
// session's (SessionReferee): an i-One user refereeing on their own phone, or
// a guest refereeing on the organiser's or a captain's phone. A pitch's
// referees cover its matches (TournamentMatch.referee).
@Schema({ timestamps: true, versionKey: false })
export class TournamentReferee extends AbstractDocument {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Tournament', required: true })
  tournament: Types.ObjectId;

  // The pitch booking (Tournament.pitches[]._id) they referee on.
  @Prop({ type: SchemaTypes.ObjectId, required: true })
  bookingId: Types.ObjectId;

  // Set for OWN_PHONE, and for CAPTAIN_DEVICE when the guest's phone number
  // belongs to an i-One account.
  @Prop({ type: SchemaTypes.ObjectId, ref: 'User' })
  user?: Types.ObjectId;

  // CAPTAIN_DEVICE only.
  @Prop({ type: String, trim: true })
  guestName?: string;

  // CAPTAIN_DEVICE only, +234… Never returned. Deleted 30 days after the
  // tournament ends (NDPR).
  @Prop({ type: String })
  guestPhone?: string;

  @Prop({ type: String, enum: Object.values(REFEREE_MODE), required: true })
  mode: REFEREE_MODE;

  // CAPTAIN_DEVICE only: the organiser or captain whose login the referee's
  // requests arrive with.
  @Prop({ type: SchemaTypes.ObjectId, ref: 'User' })
  deviceOwner?: Types.ObjectId;

  @Prop({ type: String, enum: Object.values(REFEREE_STATUS), required: true })
  status: REFEREE_STATUS;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  invitedBy: Types.ObjectId;

  @Prop({ type: Date })
  respondedAt?: Date;

  createdAt?: Date;
  updatedAt?: Date;
}

export const TournamentRefereeSchema = SchemaFactory.createForClass(TournamentReferee);
// One roster entry per account, and per guest phone, per tournament pitch.
TournamentRefereeSchema.index(
  { tournament: 1, bookingId: 1, user: 1 },
  { unique: true, partialFilterExpression: { user: { $exists: true } } },
);
TournamentRefereeSchema.index(
  { tournament: 1, bookingId: 1, guestPhone: 1 },
  { unique: true, partialFilterExpression: { guestPhone: { $exists: true } } },
);
TournamentRefereeSchema.index({ user: 1 });
// GET /tournament-referees/mine: guests refereeing on your phone.
TournamentRefereeSchema.index({ deviceOwner: 1 }, { partialFilterExpression: { deviceOwner: { $exists: true } } });
TournamentRefereeSchema.index({ tournament: 1, status: 1 });
