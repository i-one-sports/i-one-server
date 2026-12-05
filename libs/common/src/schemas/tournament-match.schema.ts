import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { SchemaTypes, Types } from 'mongoose';
import { AbstractDocument } from './abstract.schema';
import { MATCH_DECIDED_BY, MATCH_RESULT_STATUS, MATCH_STATUS } from '../types/common';

// Which part of the tournament a match belongs to.
export enum TOURNAMENT_STAGE {
  GROUP = 'GROUP',
  LEAGUE = 'LEAGUE',
  R32 = 'R32',
  R16 = 'R16',
  QF = 'QF',
  SF = 'SF',
  THIRD = 'THIRD',
  FINAL = 'FINAL',
}

export enum FEEDER_RESULT {
  WINNER = 'WINNER',
  LOSER = 'LOSER',
}

// Where a side's team comes from while it isn't known yet: the winner/loser
// of an earlier match, or a place in a group (`groupKey` + `place`).
@Schema({ _id: false })
export class TeamSource {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'TournamentMatch' })
  match?: Types.ObjectId;

  @Prop({ type: String, enum: Object.values(FEEDER_RESULT) })
  result?: FEEDER_RESULT;

  @Prop({ type: String })
  groupKey?: string;

  @Prop({ type: Number, min: 1 })
  place?: number;
}
export const TeamSourceSchema = SchemaFactory.createForClass(TeamSource);

// One row per referee change on a match (as the session Match's RefereeChange).
@Schema({ _id: false })
export class TournamentRefereeChange {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'TournamentReferee', default: null })
  referee: Types.ObjectId | null;

  @Prop({ type: Date, required: true })
  at: Date;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  by: Types.ObjectId;
}
export const TournamentRefereeChangeSchema = SchemaFactory.createForClass(TournamentRefereeChange);

// One match of a tournament. Its own collection (session matches stay in
// `matches`), but field names follow the session Match so the referee
// screen and the recording contract are the same.
@Schema({ timestamps: true, versionKey: false })
export class TournamentMatch extends AbstractDocument {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Tournament', required: true })
  tournament: Types.ObjectId;

  @Prop({ type: String, enum: Object.values(TOURNAMENT_STAGE), required: true })
  stage: TOURNAMENT_STAGE;

  // 1-based within the stage (group/league matchday, knockout round).
  @Prop({ type: Number, required: true, min: 1 })
  round: number;

  // Position within the round (bracket order for knockouts).
  @Prop({ type: Number, required: true, min: 1 })
  order: number;

  // "Quarter-final 1 · 1 v 8", "Group A · Matchday 2".
  @Prop({ type: String, required: true })
  label: string;

  @Prop({ type: String })
  groupKey?: string;

  // Null until decided (a knockout match waiting for its feeders).
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Team', default: null })
  teamOne: Types.ObjectId | null;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Team', default: null })
  teamTwo: Types.ObjectId | null;

  @Prop({ type: TeamSourceSchema })
  teamOneFrom?: TeamSource;

  @Prop({ type: TeamSourceSchema })
  teamTwoFrom?: TeamSource;

  // Seeds of the teams known at generation (bracket display).
  @Prop({ type: Number })
  teamOneSeed?: number;

  @Prop({ type: Number })
  teamTwoSeed?: number;

  // The pitch booking (Tournament.pitches[]._id) it's played on.
  @Prop({ type: SchemaTypes.ObjectId, required: true })
  bookingId: Types.ObjectId;

  @Prop({ type: Date, required: true })
  slotStart: Date;

  @Prop({ type: Date, required: true })
  slotEnd: Date;

  @Prop({ type: String, enum: Object.values(MATCH_STATUS), default: MATCH_STATUS.SCHEDULED })
  status: MATCH_STATUS;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'TournamentReferee', default: null })
  referee: Types.ObjectId | null;

  @Prop({ type: [TournamentRefereeChangeSchema], default: [] })
  refereeHistory: TournamentRefereeChange[];

  // ─── Result (recorded in PR 3b, names as on the session Match) ─────────
  @Prop({ type: Number, default: 0 })
  teamOneScore: number;

  @Prop({ type: Number, default: 0 })
  teamTwoScore: number;

  @Prop({ type: Number, default: 0 })
  scoreVersion: number;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Team', default: null })
  winner: Types.ObjectId | null;

  @Prop({ type: String, enum: Object.values(MATCH_DECIDED_BY) })
  decidedBy?: MATCH_DECIDED_BY;

  @Prop({ type: String, enum: ['teamOne', 'teamTwo'] })
  penaltyWinner?: 'teamOne' | 'teamTwo';

  @Prop({ type: String, enum: Object.values(MATCH_RESULT_STATUS) })
  resultStatus?: MATCH_RESULT_STATUS;

  @Prop({ type: Date })
  startedAt?: Date;

  @Prop({ type: Date })
  endedAt?: Date;

  createdAt?: Date;
  updatedAt?: Date;
}

export const TournamentMatchSchema = SchemaFactory.createForClass(TournamentMatch);
TournamentMatchSchema.index({ tournament: 1, slotStart: 1 });
TournamentMatchSchema.index({ tournament: 1, stage: 1, round: 1, order: 1 });
TournamentMatchSchema.index({ bookingId: 1, slotStart: 1 });
TournamentMatchSchema.index({ referee: 1, status: 1 });
