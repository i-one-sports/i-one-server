import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { SchemaTypes, Types } from "mongoose";
import { AbstractDocument } from "./abstract.schema";

// FORMING: registered, still collecting players and/or its entry fee.
// READY: fee fully paid and at least `minPlayers` players.
// WITHDRAWN (captain pulled out) / DROPPED (not ready when entries closed) /
// CANCELLED (tournament cancelled): no longer in the tournament; its players
// are free to join another team and its payments are refunded.
export enum TournamentTeamStatus {
  FORMING = 'FORMING',
  READY = 'READY',
  WITHDRAWN = 'WITHDRAWN',
  DROPPED = 'DROPPED',
  CANCELLED = 'CANCELLED',
}

export const ACTIVE_TEAM_STATUSES = [TournamentTeamStatus.FORMING, TournamentTeamStatus.READY];

// A team's entry fee, paid as a pool: any teammate pays any part of it.
// Kobo, entry amounts only (i-One's commission and the processing fee are on
// top of each payment, never in the pool). `reserved` = card checkouts
// started but not confirmed yet; paid + reserved never exceeds target.
@Schema({ _id: false })
export class TeamPool {
  @Prop({ type: Number, required: true, min: 0 })
  target: number;

  @Prop({ type: Number, default: 0, min: 0 })
  paid: number;

  @Prop({ type: Number, default: 0, min: 0 })
  reserved: number;
}
export const TeamPoolSchema = SchemaFactory.createForClass(TeamPool);

// What happens to the team's payments when it leaves the tournament.
@Schema({ _id: false })
export class TeamRefunds {
  // true: entry + i-One's commission back; false: the entry only.
  @Prop({ type: Boolean, required: true })
  includeCommission: boolean;

  @Prop({ type: String, required: true })
  reason: string;

  // Cleared by the refund job once every payment is refunded.
  @Prop({ type: Boolean, default: true })
  pending: boolean;
}
export const TeamRefundsSchema = SchemaFactory.createForClass(TeamRefunds);

// A team's entry in one tournament: its squad, status and entry-fee pool.
// The team itself lives on as a `Club` (club.schema.ts); `club` points at it.
// Fixtures, stats and awards point at this entry. Session teams are
// separate `Set`s.
@Schema({ timestamps: true, versionKey: false })
export class Team extends AbstractDocument {
  @Prop({ required: true })
  name: string;

  @Prop({ default: '' })
  logo: string;

  @Prop({ default: '' })
  description: string;

  @Prop({ default: '' })
  country: string;

  @Prop({ default: '' })
  city: string;

  @Prop({ type: [{ type: Types.ObjectId, ref: 'User' }] })
  players: Types.ObjectId[];

  @Prop({ type: SchemaTypes.ObjectId, ref: 'User', required: true })
  captain: Types.ObjectId;

  // The join code the captain shares privately so teammates can join.
  @Prop({ required: true, unique: true, match: /^[a-zA-Z0-9_-]+$/ })
  code: string;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Tournament', required: true })
  tournamentId: Types.ObjectId;

  // The club this entry is for. Set on every new entry; filled in for older
  // ones by `npm run migrate:clubs`.
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Club' })
  club?: Types.ObjectId;

  @Prop({ type: String, enum: Object.values(TournamentTeamStatus), default: TournamentTeamStatus.FORMING })
  status: TournamentTeamStatus;

  // true while FORMING or READY. The unique index below uses it: a player can
  // be in only one active team per tournament (enforced by the database).
  @Prop({ type: Boolean, default: true })
  active: boolean;

  // Squad limits copied from the tournament when the team registers.
  @Prop({ type: Number, required: true, min: 1 })
  minPlayers: number;

  @Prop({ type: Number, required: true, min: 1 })
  maxPlayers: number;

  @Prop({ type: TeamPoolSchema, required: true })
  pool: TeamPool;

  @Prop({ type: Date })
  readyAt?: Date;

  @Prop({ type: Date })
  leftAt?: Date;

  @Prop({ type: TeamRefundsSchema })
  refunds?: TeamRefunds;

  createdAt?: Date;
  updatedAt?: Date;
}
export const TeamSchema = SchemaFactory.createForClass(Team);
TeamSchema.index({ tournamentId: 1, status: 1 });
TeamSchema.index(
  { tournamentId: 1, players: 1 },
  { unique: true, partialFilterExpression: { active: true }, name: 'one_active_team_per_player' },
);
TeamSchema.index({ players: 1, active: 1 });
// A club enters a tournament once at a time.
TeamSchema.index(
  { tournamentId: 1, club: 1 },
  { unique: true, partialFilterExpression: { active: true, club: { $exists: true } }, name: 'one_active_entry_per_club' },
);
TeamSchema.index({ club: 1, active: 1 });
TeamSchema.index({ 'refunds.pending': 1 }, { partialFilterExpression: { 'refunds.pending': true } });
