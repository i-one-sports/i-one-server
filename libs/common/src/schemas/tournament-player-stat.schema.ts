import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { SchemaTypes, Types } from 'mongoose';
import { AbstractDocument } from './abstract.schema';
import { MATCH_OUTCOME, PLAYER_POSITION } from '../types/common';

// One row per player per counted tournament match — PlayerMatchStat's
// fields, in its own collection (session stats are keyed by session
// everywhere and stay untouched). Kept in step with the match's result by
// TournamentStatsService.sync: a disputed result voids its rows until the
// organiser settles it; a corrected score updates them.
@Schema({ timestamps: true, versionKey: false })
export class TournamentPlayerStat extends AbstractDocument {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  user: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Tournament', required: true })
  tournament: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'TournamentMatch', required: true })
  match: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Team', required: true })
  team: Types.ObjectId;

  @Prop({ type: String, enum: ['teamOne', 'teamTwo'], required: true })
  side: 'teamOne' | 'teamTwo';

  // Lagos calendar year the match ended in.
  @Prop({ type: Number, required: true })
  season: number;

  @Prop({ type: Number, default: 0, min: 0 })
  goals: number;

  @Prop({ type: Number, default: 0, min: 0 })
  assists: number;

  @Prop({ type: Number, default: 0, min: 0 })
  conceded: number;

  // Profile position when the match was counted (frozen).
  @Prop({ type: String, enum: Object.values(PLAYER_POSITION) })
  position?: PLAYER_POSITION;

  // Keepers and defenders: their team conceded nothing.
  @Prop({ type: Boolean, default: false })
  cleanSheet: boolean;

  // A knockout won on penalties is WON (shootout goals never count).
  @Prop({ type: String, enum: Object.values(MATCH_OUTCOME), required: true })
  result: MATCH_OUTCOME;

  @Prop({ type: Date, required: true })
  playedAt: Date;

  @Prop({ type: Boolean, default: false })
  void: boolean;
}

export const TournamentPlayerStatSchema = SchemaFactory.createForClass(TournamentPlayerStat);
TournamentPlayerStatSchema.index({ match: 1, user: 1 }, { unique: true });
TournamentPlayerStatSchema.index({ user: 1, void: 1, season: 1 });
TournamentPlayerStatSchema.index({ user: 1, void: 1, playedAt: -1 });
TournamentPlayerStatSchema.index({ tournament: 1, void: 1 });
