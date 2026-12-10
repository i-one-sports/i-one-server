import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { SchemaTypes, Types } from 'mongoose';
import { AbstractDocument } from './abstract.schema';
import { PITCH_CITY } from '../types/common';

export enum ClubStatus {
  ACTIVE = 'ACTIVE',
  ARCHIVED = 'ARCHIVED',
}

// Same cap as a tournament squad (squadSize ≤ 30).
export const CLUB_MAX_PLAYERS = 30;

// A team that lives on across tournaments (called a "team" in the app and
// under /teams in the API). Its captain enters it in tournaments; each
// entry is a `Team` document (team.schema.ts) pointing back here with
// `club`. Players join with the invite code, which works for every
// tournament; a player can be in several clubs.
@Schema({ timestamps: true, versionKey: false })
export class Club extends AbstractDocument {
  @Prop({ required: true, trim: true })
  name: string;

  @Prop({ default: '' })
  logo: string;

  // Badge colour, e.g. '#1E88E5'.
  @Prop({ default: '' })
  colour: string;

  @Prop({ type: String, enum: Object.values(PITCH_CITY), required: true })
  city: PITCH_CITY;

  @Prop({ default: '' })
  description: string;

  // The current captain (can be handed over); always one of `players`.
  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  captain: Types.ObjectId;

  @Prop({ type: [{ type: SchemaTypes.ObjectId, ref: 'User' }], default: [] })
  players: Types.ObjectId[];

  // Shared as https://<link-domain>/teams/join/:code. Reset by the captain.
  @Prop({ required: true, unique: true, match: /^[A-Z0-9]+$/ })
  inviteCode: string;

  @Prop({ type: String, enum: Object.values(ClubStatus), default: ClubStatus.ACTIVE })
  status: ClubStatus;

  createdAt?: Date;
  updatedAt?: Date;
}
export const ClubSchema = SchemaFactory.createForClass(Club);
ClubSchema.index({ players: 1, status: 1 });
ClubSchema.index({ captain: 1, status: 1 });
