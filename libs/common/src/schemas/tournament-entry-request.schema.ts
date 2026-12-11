import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { SchemaTypes, Types } from 'mongoose';
import { AbstractDocument } from './abstract.schema';

// OPEN: waiting for the captain. DONE: the team entered the tournament.
// DECLINED: the captain said "not this time".
export enum TournamentEntryRequestStatus {
  OPEN = 'OPEN',
  DONE = 'DONE',
  DECLINED = 'DECLINED',
}

// Players of a club ask its captain to enter the club in a tournament (only
// the captain can enter). One OPEN request per club per tournament: more
// players asking are added to `askedBy`.
@Schema({ timestamps: true, versionKey: false })
export class TournamentEntryRequest extends AbstractDocument {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Tournament', required: true })
  tournamentId: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Club', required: true })
  club: Types.ObjectId;

  @Prop({ type: [{ type: SchemaTypes.ObjectId, ref: 'User' }], default: [] })
  askedBy: Types.ObjectId[];

  // The first asker's note, if any.
  @Prop({ default: '' })
  note: string;

  @Prop({ type: String, enum: Object.values(TournamentEntryRequestStatus), default: TournamentEntryRequestStatus.OPEN })
  status: TournamentEntryRequestStatus;

  @Prop({ type: Date })
  closedAt?: Date;

  createdAt?: Date;
  updatedAt?: Date;
}
export const TournamentEntryRequestSchema = SchemaFactory.createForClass(TournamentEntryRequest);
TournamentEntryRequestSchema.index(
  { tournamentId: 1, club: 1 },
  { unique: true, partialFilterExpression: { status: TournamentEntryRequestStatus.OPEN }, name: 'one_open_request_per_club' },
);
TournamentEntryRequestSchema.index({ club: 1, status: 1 });
