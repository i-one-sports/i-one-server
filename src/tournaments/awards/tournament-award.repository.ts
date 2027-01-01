import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  AbstractRepository,
  AWARD_POLL_STATUS,
  AwardBallot,
  TournamentAwardPoll,
  TournamentAwardVote,
  VotedAward,
} from '@app/common';

@Injectable()
export class TournamentAwardPollRepository extends AbstractRepository<TournamentAwardPoll> {
  protected readonly logger = new Logger(TournamentAwardPoll.name);

  constructor(@InjectModel(TournamentAwardPoll.name) model: Model<TournamentAwardPoll>) {
    super(model);
  }

  forTournament(tournament: Types.ObjectId): Promise<TournamentAwardPoll | null> {
    return this.model.findOne({ tournament }).lean<TournamentAwardPoll>().exec();
  }

  // Creates the tournament's poll unless one exists (unique {tournament}).
  // True only for the call that created it.
  async createIfMissing(tournament: Types.ObjectId, poll: Partial<TournamentAwardPoll>): Promise<boolean> {
    const res = await this.model
      .updateOne({ tournament }, { $setOnInsert: { _id: new Types.ObjectId(), tournament, ...poll } }, { upsert: true })
      .exec();
    return res.upsertedCount === 1;
  }

  // A corrected result moved the podium.
  async setPodium(tournament: Types.ObjectId, podium: { champion: Types.ObjectId | null; runnerUp: Types.ObjectId | null; goldenBoot: Types.ObjectId | null }): Promise<void> {
    const set = Object.fromEntries(Object.entries(podium).filter(([, v]) => v));
    const unset = Object.fromEntries(Object.entries(podium).filter(([, v]) => !v).map(([k]) => [k, '']));
    await this.model.updateOne({ tournament }, { ...(Object.keys(set).length && { $set: set }), ...(Object.keys(unset).length && { $unset: unset }) }).exec();
  }

  async tournamentsWithPoll(ids: Types.ObjectId[]): Promise<Set<string>> {
    const polls = await this.model.find({ tournament: { $in: ids } }).select('tournament').lean<Array<{ tournament: Types.ObjectId }>>().exec();
    return new Set(polls.map((p) => p.tournament.toString()));
  }

  // Open polls with less than `before` left that haven't been reminded. Marks
  // them in the same step, so two servers can't both remind.
  async claimReminder(remindBefore: Date, now: Date): Promise<TournamentAwardPoll | null> {
    return this.model
      .findOneAndUpdate(
        { status: AWARD_POLL_STATUS.OPEN, closesAt: { $lte: remindBefore, $gt: now }, reminderSentAt: { $exists: false } },
        { $set: { reminderSentAt: now } },
        { new: true },
      )
      .lean<TournamentAwardPoll>()
      .exec();
  }

  dueToClose(before: Date, limit = 20): Promise<TournamentAwardPoll[]> {
    return this.model.find({ status: AWARD_POLL_STATUS.OPEN, closesAt: { $lte: before } }).limit(limit).lean<TournamentAwardPoll[]>().exec();
  }

  // Closes an OPEN poll with its results. False if it was already closed.
  async close(pollId: Types.ObjectId, ballots: AwardBallot[], closedAt: Date): Promise<boolean> {
    const res = await this.model
      .updateOne({ _id: pollId, status: AWARD_POLL_STATUS.OPEN }, { $set: { status: AWARD_POLL_STATUS.CLOSED, ballots, closedAt } })
      .exec();
    return res.modifiedCount === 1;
  }
}

@Injectable()
export class TournamentAwardVoteRepository extends AbstractRepository<TournamentAwardVote> {
  protected readonly logger = new Logger(TournamentAwardVote.name);

  constructor(@InjectModel(TournamentAwardVote.name) model: Model<TournamentAwardVote>) {
    super(model);
  }

  // False if this voter already voted in this award (unique index).
  async cast(vote: Omit<TournamentAwardVote, '_id'>): Promise<boolean> {
    try {
      await this.model.create({ _id: new Types.ObjectId(), ...vote });
      return true;
    } catch (error) {
      if ((error as { code?: number }).code === 11000) return false;
      throw error;
    }
  }

  mine(poll: Types.ObjectId, voter: Types.ObjectId): Promise<TournamentAwardVote[]> {
    return this.model.find({ poll, voter }).lean<TournamentAwardVote[]>().exec();
  }

  // Votes per award and nominee.
  tally(poll: Types.ObjectId): Promise<Array<{ _id: { award: VotedAward; nominee: Types.ObjectId }; votes: number }>> {
    return this.model.aggregate([{ $match: { poll } }, { $group: { _id: { award: '$award', nominee: '$nominee' }, votes: { $sum: 1 } } }]).exec();
  }

  // Votes cast per award (turnout while open).
  async countsByAward(poll: Types.ObjectId): Promise<Map<string, number>> {
    const rows: Array<{ _id: string; n: number }> = await this.model.aggregate([{ $match: { poll } }, { $group: { _id: '$award', n: { $sum: 1 } } }]).exec();
    return new Map(rows.map((r) => [r._id, r.n]));
  }
}
