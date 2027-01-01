import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { SchemaTypes, Types } from 'mongoose';
import { AbstractDocument } from './abstract.schema';
import { MATCH_DECIDED_BY, MATCH_EVENT_TYPE, MATCH_RESULT_STATUS, MATCH_STATUS } from '../types/common';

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

// One score change, as the session Match's MatchEvent (same fields): `eventId`
// comes from the phone, once per tap, reused on retries.
@Schema({ _id: false })
export class TournamentMatchEvent {
  @Prop({ type: String, required: true })
  eventId: string;

  @Prop({ type: String, enum: Object.values(MATCH_EVENT_TYPE), required: true })
  type: MATCH_EVENT_TYPE;

  @Prop({ type: String, enum: ['teamOne', 'teamTwo'], required: true })
  team: 'teamOne' | 'teamTwo';

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User' })
  scorer?: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User' })
  assistedBy?: Types.ObjectId;

  // UNDO only: the eventId of the goal it cancelled.
  @Prop({ type: String, default: undefined })
  undoes?: string | null;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  recordedByUser: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'TournamentReferee', default: null })
  referee: Types.ObjectId | null;

  @Prop({ type: Date, required: true })
  at: Date;
}
export const TournamentMatchEventSchema = SchemaFactory.createForClass(TournamentMatchEvent);

// Who scored, as the session Match's GoalScorer.
@Schema({ _id: false })
export class TournamentGoalScorer {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  player: Types.ObjectId;

  @Prop({ type: String, enum: ['teamOne', 'teamTwo'], required: true })
  team: 'teamOne' | 'teamTwo';

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User' })
  assistedBy?: Types.ObjectId;

  @Prop({ type: String })
  eventId?: string;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'TournamentReferee' })
  recordedBy?: Types.ObjectId;

  @Prop({ type: Date })
  recordedAt?: Date;
}
export const TournamentGoalScorerSchema = SchemaFactory.createForClass(TournamentGoalScorer);

// One organiser correction to a finished match: the score, or a goal added,
// changed (scorer, assist, side) or removed. Kept as an audit trail.
export enum TournamentCorrectionKind {
  SCORE = 'SCORE',
  GOAL_ADDED = 'GOAL_ADDED',
  GOAL_CHANGED = 'GOAL_CHANGED',
  GOAL_REMOVED = 'GOAL_REMOVED',
}

@Schema({ _id: false })
export class TournamentCorrection {
  @Prop({ type: String, enum: Object.values(TournamentCorrectionKind), required: true })
  kind: TournamentCorrectionKind;

  // The goal it touched (GOAL_* only).
  @Prop({ type: String })
  eventId?: string;

  @Prop({ type: Object, required: true })
  before: { teamOneScore: number; teamTwoScore: number; winner: Types.ObjectId | null; goal?: TournamentGoalScorer | null };

  @Prop({ type: Object, required: true })
  after: { teamOneScore: number; teamTwoScore: number; winner: Types.ObjectId | null; goal?: TournamentGoalScorer | null };

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  by: Types.ObjectId;

  @Prop({ type: Date, required: true })
  at: Date;
}
export const TournamentCorrectionSchema = SchemaFactory.createForClass(TournamentCorrection);

export enum LineupSource {
  CAPTAIN = 'CAPTAIN', // submitted by the captain
  AUTO_LAST = 'AUTO_LAST', // missed the deadline: the team's last team sheet
  AUTO_SQUAD = 'AUTO_SQUAD', // missed the deadline, no earlier sheet: squad order
}

// One team's team sheet for one match: exactly playersPerSide starters and
// zero or more subs, all from the entry's squad. Due 30 minutes before
// kick-off (slotStart); locked then (filled in if missing).
@Schema({ _id: false })
export class Lineup {
  @Prop({ type: [{ type: SchemaTypes.ObjectId, ref: 'User' }], default: [] })
  starters: Types.ObjectId[];

  @Prop({ type: [{ type: SchemaTypes.ObjectId, ref: 'User' }], default: [] })
  subs: Types.ObjectId[];

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User' })
  submittedBy?: Types.ObjectId;

  @Prop({ type: Date, required: true })
  submittedAt: Date;

  @Prop({ type: String, enum: Object.values(LineupSource), required: true })
  source: LineupSource;

  @Prop({ type: Date })
  lockedAt?: Date;
}
export const LineupSchema = SchemaFactory.createForClass(Lineup);

@Schema({ _id: false })
export class MatchLineups {
  @Prop({ type: LineupSchema })
  teamOne?: Lineup;

  @Prop({ type: LineupSchema })
  teamTwo?: Lineup;
}
export const MatchLineupsSchema = SchemaFactory.createForClass(MatchLineups);

export enum SubstitutionKind {
  SUB = 'SUB', // during the match: rolling, a player who went off can come back on
  SWAP = 'SWAP', // before kick-off, after the deadline: a no-show starter for a sub
}

// Why the player went off (optional: the referee may not say).
export enum SubstitutionReason {
  INJURY = 'INJURY',
  TACTICAL = 'TACTICAL',
}

// One change recorded by the referee: one player off, one on, same side, so
// a side always has playersPerSide on the pitch. A SWAP also rewrites the
// locked sheet (who actually started).
@Schema({ _id: false })
export class TournamentSubstitution {
  @Prop({ type: String, required: true })
  eventId: string;

  @Prop({ type: String, enum: Object.values(SubstitutionKind), required: true })
  kind: SubstitutionKind;

  @Prop({ type: String, enum: ['teamOne', 'teamTwo'], required: true })
  team: 'teamOne' | 'teamTwo';

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  off: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  on: Types.ObjectId;

  @Prop({ type: String, enum: Object.values(SubstitutionReason) })
  reason?: SubstitutionReason;

  // The undo's eventId (SUB only); the change is kept for the record.
  @Prop({ type: String })
  undoneBy?: string;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  recordedByUser: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'TournamentReferee', default: null })
  referee: Types.ObjectId | null;

  @Prop({ type: Date, required: true })
  at: Date;
}
export const TournamentSubstitutionSchema = SchemaFactory.createForClass(TournamentSubstitution);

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

  // Set when the organiser postponed it to another day (POST
  // /tournaments/:id/postpone): its first kick-off (kept on a second
  // postponement), when, and why. slotStart is always the new time.
  @Prop({ type: Date })
  postponedFrom?: Date;

  @Prop({ type: Date })
  postponedAt?: Date;

  @Prop({ type: String, trim: true })
  postponeReason?: string;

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

  @Prop({ type: [TournamentMatchEventSchema], default: [] })
  events: TournamentMatchEvent[];

  @Prop({ type: [TournamentGoalScorerSchema], default: [] })
  goalScorers: TournamentGoalScorer[];

  @Prop({ type: [TournamentCorrectionSchema], default: [] })
  corrections: TournamentCorrection[];

  // Until when the result can be confirmed or disputed (endedAt + 10 min).
  @Prop({ type: Date })
  reviewUntil?: Date;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User' })
  confirmedBy?: Types.ObjectId;

  @Prop({ type: Date })
  confirmedAt?: Date;

  // Decided by the organiser because a team didn't turn up (3–0).
  @Prop({ type: Boolean })
  walkover?: boolean;

  // Team sheets (see Lineup). Unset until a captain submits one.
  @Prop({ type: MatchLineupsSchema })
  lineups?: MatchLineups;

  // Referee-recorded substitutions and no-show swaps, in order.
  @Prop({ type: [TournamentSubstitutionSchema], default: [] })
  substitutions: TournamentSubstitution[];

  // When this match's player stats were last brought in line with its result
  // (TournamentStatsService.sync); unset = not yet.
  @Prop({ type: Date })
  statsSyncedAt?: Date;

  createdAt?: Date;
  updatedAt?: Date;
}

export const TournamentMatchSchema = SchemaFactory.createForClass(TournamentMatch);
TournamentMatchSchema.index({ tournament: 1, slotStart: 1 });
TournamentMatchSchema.index({ tournament: 1, stage: 1, round: 1, order: 1 });
TournamentMatchSchema.index({ bookingId: 1, slotStart: 1 });
TournamentMatchSchema.index({ referee: 1, status: 1 });
// Team sheets due (lock + reminder job).
TournamentMatchSchema.index({ status: 1, slotStart: 1 });
// Results still open for review (auto-confirm job).
TournamentMatchSchema.index({ resultStatus: 1, reviewUntil: 1 }, { partialFilterExpression: { reviewUntil: { $exists: true } } });
