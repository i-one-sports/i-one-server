import { Injectable, Logger } from '@nestjs/common';
import { AbstractRepository, CLUB_MAX_PLAYERS, Team, TeamRefunds, TournamentTeamStatus } from '@app/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';

const ACTIVE = { active: true };

// Every rule that must hold under races is part of the write itself:
// pool never over target, squad never over a team's 30 players (or under the
// given minimum once entries have closed), one active team per player
// (unique index), a team moves to READY / back to FORMING exactly once.
@Injectable()
export class TeamRepository extends AbstractRepository<Team> {
  protected readonly logger = new Logger(Team.name);

  constructor(@InjectModel(Team.name) TeamModel: Model<Team>) {
    super(TeamModel);
  }

  async findIdsWithPlayer(userId: Types.ObjectId): Promise<Types.ObjectId[]> {
    const teams = await this.model.find({ players: userId }).select('_id').lean<Array<{ _id: Types.ObjectId }>>();
    return teams.map((team) => team._id);
  }

  findById(teamId: Types.ObjectId, session?: ClientSession): Promise<Team | null> {
    return this.model.findById(teamId).session(session ?? null).lean<Team>().exec();
  }

  findActive(tournamentId: Types.ObjectId, session?: ClientSession): Promise<Team[]> {
    return this.model.find({ tournamentId, ...ACTIVE }).sort({ createdAt: 1 }).session(session ?? null).lean<Team[]>().exec();
  }

  // In its squad, or its captain (a captain handed the club's captaincy
  // before they were in the squad still runs the team).
  findActiveForPlayer(tournamentId: Types.ObjectId, userId: Types.ObjectId): Promise<Team | null> {
    return this.model
      .findOne({ tournamentId, ...ACTIVE, $or: [{ players: userId }, { captain: userId }] })
      .lean<Team>()
      .exec();
  }

  findByCode(code: string): Promise<Team | null> {
    return this.model.findOne({ code }).lean<Team>().exec();
  }

  // Joins if the team is still in, has room (squads have no fixed size: at
  // most a team's 30 players), and the player isn't in another active team of
  // this tournament (unique index → 11000).
  addPlayer(teamId: Types.ObjectId, userId: Types.ObjectId, session?: ClientSession): Promise<Team | null> {
    return this.model
      .findOneAndUpdate(
        { _id: teamId, ...ACTIVE, players: { $ne: userId }, $expr: { $lt: [{ $size: '$players' }, CLUB_MAX_PLAYERS] } },
        { $push: { players: userId } },
        { new: true, session },
      )
      .lean<Team>()
      .exec();
  }

  // `keepAtLeast`: refuse if the squad would drop below it (after entries close).
  removePlayer(teamId: Types.ObjectId, userId: Types.ObjectId, keepAtLeast?: number): Promise<Team | null> {
    return this.model
      .findOneAndUpdate(
        {
          _id: teamId,
          ...ACTIVE,
          captain: { $ne: userId },
          players: userId,
          ...(keepAtLeast !== undefined && { $expr: { $gt: [{ $size: '$players' }, keepAtLeast] } }),
        },
        { $pull: { players: userId } },
        { new: true },
      )
      .lean<Team>()
      .exec();
  }

  // Sets `amount` aside for a checkout, only if paid + reserved stays within the fee.
  async reserve(teamId: Types.ObjectId, amount: number): Promise<boolean> {
    const res = await this.model
      .updateOne(
        {
          _id: teamId,
          status: TournamentTeamStatus.FORMING,
          ...ACTIVE,
          $expr: { $lte: [{ $add: ['$pool.paid', '$pool.reserved', amount] }, '$pool.target'] },
        },
        { $inc: { 'pool.reserved': amount } },
      )
      .exec();
    return res.modifiedCount === 1;
  }

  // Gives a reservation back (checkout never paid). Never below 0.
  async unreserve(teamId: Types.ObjectId, amount: number): Promise<void> {
    await this.model.updateOne({ _id: teamId, 'pool.reserved': { $gte: amount } }, { $inc: { 'pool.reserved': -amount } }).exec();
  }

  // A reservation became a payment.
  async applyPaid(teamId: Types.ObjectId, amount: number, session: ClientSession): Promise<void> {
    await this.model
      .updateOne({ _id: teamId, 'pool.reserved': { $gte: amount } }, { $inc: { 'pool.reserved': -amount, 'pool.paid': amount } }, { session })
      .exec();
  }

  // FORMING → READY when the fee is fully paid and there are enough players.
  markReadyIfComplete(teamId: Types.ObjectId): Promise<Team | null> {
    return this.model
      .findOneAndUpdate(
        {
          _id: teamId,
          status: TournamentTeamStatus.FORMING,
          ...ACTIVE,
          $expr: { $and: [{ $gte: ['$pool.paid', '$pool.target'] }, { $gte: [{ $size: '$players' }, '$minPlayers'] }] },
        },
        { $set: { status: TournamentTeamStatus.READY, readyAt: new Date() } },
        { new: true },
      )
      .lean<Team>()
      .exec();
  }

  // READY → FORMING when a player left and it's short again.
  markFormingIfShort(teamId: Types.ObjectId): Promise<Team | null> {
    return this.model
      .findOneAndUpdate(
        { _id: teamId, status: TournamentTeamStatus.READY, ...ACTIVE, $expr: { $lt: [{ $size: '$players' }, '$minPlayers'] } },
        { $set: { status: TournamentTeamStatus.FORMING }, $unset: { readyAt: 1 } },
        { new: true },
      )
      .lean<Team>()
      .exec();
  }

  // Takes active teams out of the tournament (frees their players) and marks
  // their payments for refund. `only` narrows which teams (e.g. one id, or
  // FORMING ones at closing). Returns the teams that were taken out.
  async leave(
    filter: { tournamentId: Types.ObjectId; teamIds?: Types.ObjectId[]; status?: TournamentTeamStatus },
    to: TournamentTeamStatus,
    refunds: Omit<TeamRefunds, 'pending'>,
    session?: ClientSession,
  ): Promise<Team[]> {
    const query = {
      tournamentId: filter.tournamentId,
      ...ACTIVE,
      ...(filter.teamIds && { _id: { $in: filter.teamIds } }),
      ...(filter.status && { status: filter.status }),
    };
    const teams = await this.model.find(query).session(session ?? null).lean<Team[]>().exec();
    if (!teams.length) return [];
    await this.model
      .updateMany(
        { ...query, _id: { $in: teams.map((t) => t._id) } },
        { $set: { status: to, active: false, leftAt: new Date(), refunds: { ...refunds, pending: true } } },
        { session },
      )
      .exec();
    return teams;
  }

  findWithRefundsPending(limit: number): Promise<Team[]> {
    return this.model.find({ 'refunds.pending': true }).limit(limit).lean<Team[]>().exec();
  }

  async refundsDone(teamId: Types.ObjectId): Promise<void> {
    await this.model.updateOne({ _id: teamId }, { $set: { 'refunds.pending': false } }).exec();
  }

  // Tournaments whose teams still have card checkouts open.
  async hasReservations(tournamentId: Types.ObjectId): Promise<boolean> {
    return (await this.model.exists({ tournamentId, ...ACTIVE, 'pool.reserved': { $gt: 0 } }).exec()) !== null;
  }
}
