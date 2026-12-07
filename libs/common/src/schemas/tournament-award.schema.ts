import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { SchemaTypes, Types } from 'mongoose';
import { AbstractDocument } from './abstract.schema';
import { PLAYER_POSITION } from '../types/common';

// Tournament awards (context doc §9). Own collections: session polls, votes
// and badges are untouched.

export enum TOURNAMENT_AWARD {
  TOURNAMENT_WINNER = 'TOURNAMENT_WINNER', // Best Team: every player of the champions
  TOURNAMENT_RUNNER_UP = 'TOURNAMENT_RUNNER_UP',
  GOLDEN_BOOT = 'GOLDEN_BOOT',
  PLAYER_OF_TOURNAMENT = 'PLAYER_OF_TOURNAMENT',
  BEST_GK = 'BEST_GK',
  BEST_DF = 'BEST_DF',
  BEST_MF = 'BEST_MF',
}

// Decided by a vote of players and referees.
export const VOTED_AWARDS = [
  TOURNAMENT_AWARD.PLAYER_OF_TOURNAMENT,
  TOURNAMENT_AWARD.BEST_GK,
  TOURNAMENT_AWARD.BEST_DF,
  TOURNAMENT_AWARD.BEST_MF,
] as const;
export type VotedAward = (typeof VOTED_AWARDS)[number];

export enum AWARD_METHOD {
  AUTO = 'AUTO', // champions / runners-up
  STATS = 'STATS', // Golden Boot, or a vote under the minimum turnout
  VOTE = 'VOTE',
  NOT_AWARDED = 'NOT_AWARDED', // nobody eligible
}

export enum AWARD_POLL_STATUS {
  OPEN = 'OPEN',
  CLOSED = 'CLOSED',
}

// A shortlisted player with the stats they were ranked on (frozen at open).
@Schema({ _id: false })
export class AwardNominee {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  user: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Team' })
  team?: Types.ObjectId;

  @Prop({ type: String, enum: Object.values(PLAYER_POSITION) })
  position?: PLAYER_POSITION;

  @Prop({ type: Number, default: 0 }) matches: number;
  @Prop({ type: Number, default: 0 }) goals: number;
  @Prop({ type: Number, default: 0 }) assists: number;
  @Prop({ type: Number, default: 0 }) cleanSheets: number;
  @Prop({ type: Number, default: 0 }) conceded: number;
  @Prop({ type: Number, default: 0 }) wins: number;
}
export const AwardNomineeSchema = SchemaFactory.createForClass(AwardNominee);

@Schema({ _id: false })
export class AwardTally {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  nominee: Types.ObjectId;

  @Prop({ type: Number, required: true })
  votes: number;
}
export const AwardTallySchema = SchemaFactory.createForClass(AwardTally);

@Schema({ _id: false })
export class AwardResult {
  @Prop({ type: String, enum: Object.values(AWARD_METHOD), required: true })
  method: AWARD_METHOD;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User' })
  winner?: Types.ObjectId;

  @Prop({ type: Number, required: true })
  votesCast: number;

  // In shortlist order (most votes first, ties by stats rank).
  @Prop({ type: [AwardTallySchema], default: [] })
  tallies: AwardTally[];
}
export const AwardResultSchema = SchemaFactory.createForClass(AwardResult);

// One voted award: its shortlist (stats order, frozen) and, once closed, the result.
@Schema({ _id: false })
export class AwardBallot {
  @Prop({ type: String, enum: VOTED_AWARDS, required: true })
  award: VotedAward;

  @Prop({ type: [AwardNomineeSchema], default: [] })
  shortlist: AwardNominee[];

  @Prop({ type: AwardResultSchema })
  result?: AwardResult;
}
export const AwardBallotSchema = SchemaFactory.createForClass(AwardBallot);

// One per tournament, opened when it's COMPLETED; runs 24 h.
@Schema({ timestamps: true, versionKey: false })
export class TournamentAwardPoll extends AbstractDocument {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Tournament', required: true })
  tournament: Types.ObjectId;

  // Players in confirmed teams + referees on their own account. Fixed at open.
  @Prop({ type: [{ type: SchemaTypes.ObjectId, ref: 'User' }], default: [] })
  voters: Types.ObjectId[];

  @Prop({ type: [AwardBallotSchema], default: [] })
  ballots: AwardBallot[];

  // Decided at open, from results and stats (no vote).
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Team' })
  champion?: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Team' })
  runnerUp?: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User' })
  goldenBoot?: Types.ObjectId;

  @Prop({ type: Date, required: true })
  opensAt: Date;

  @Prop({ type: Date, required: true })
  closesAt: Date;

  // Lagos year voting opened in: the season the accolades count toward.
  @Prop({ type: Number, required: true })
  season: number;

  @Prop({ type: String, enum: Object.values(AWARD_POLL_STATUS), default: AWARD_POLL_STATUS.OPEN })
  status: AWARD_POLL_STATUS;

  @Prop({ type: Date })
  reminderSentAt?: Date;

  @Prop({ type: Date })
  closedAt?: Date;
}
export const TournamentAwardPollSchema = SchemaFactory.createForClass(TournamentAwardPoll);
TournamentAwardPollSchema.index({ tournament: 1 }, { unique: true });
TournamentAwardPollSchema.index({ status: 1, closesAt: 1 });

// One vote per voter per award, final. The voter is stored only to stop a
// second vote and is never returned by the API.
@Schema({ timestamps: true, versionKey: false })
export class TournamentAwardVote extends AbstractDocument {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'TournamentAwardPoll', required: true })
  poll: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Tournament', required: true })
  tournament: Types.ObjectId;

  @Prop({ type: String, enum: VOTED_AWARDS, required: true })
  award: VotedAward;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  voter: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  nominee: Types.ObjectId;
}
export const TournamentAwardVoteSchema = SchemaFactory.createForClass(TournamentAwardVote);
TournamentAwardVoteSchema.index({ poll: 1, award: 1, voter: 1 }, { unique: true });

// What a profile shows: one row per person per award won. Never edited.
@Schema({ timestamps: true, versionKey: false })
export class TournamentAccolade extends AbstractDocument {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Tournament', required: true })
  tournament: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  user: Types.ObjectId;

  @Prop({ type: String, enum: Object.values(TOURNAMENT_AWARD), required: true })
  award: TOURNAMENT_AWARD;

  @Prop({ type: String, enum: [AWARD_METHOD.AUTO, AWARD_METHOD.STATS, AWARD_METHOD.VOTE], required: true })
  method: AWARD_METHOD;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Team' })
  team?: Types.ObjectId;

  @Prop({ type: Number, required: true })
  season: number;
}
export const TournamentAccoladeSchema = SchemaFactory.createForClass(TournamentAccolade);
TournamentAccoladeSchema.index({ tournament: 1, award: 1, user: 1 }, { unique: true });
TournamentAccoladeSchema.index({ user: 1, season: 1 });
