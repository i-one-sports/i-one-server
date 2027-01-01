import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AbstractRepository, MATCH_OUTCOME, TournamentPlayerStat } from '@app/common';

export interface StatTotals {
  totalMatches: number;
  goals: number;
  assists: number;
  cleanSheets: number;
  wins: number;
  draws: number;
  losses: number;
}

export interface LeaderboardRow {
  _id: Types.ObjectId; // user
  team: Types.ObjectId;
  matches: number;
  goals: number;
  assists: number;
  cleanSheets: number;
  conceded: number;
  wins: number;
}

// Tournament match rows (TournamentPlayerStat). Written by the tournaments
// module (TournamentStatsService); read here for profile totals and rating.
@Injectable()
export class TournamentPlayerStatRepository extends AbstractRepository<TournamentPlayerStat> {
  protected readonly logger = new Logger(TournamentPlayerStat.name);

  constructor(@InjectModel(TournamentPlayerStat.name) model: Model<TournamentPlayerStat>) {
    super(model);
  }

  // Replaces a match's rows with `rows` (insert / update / remove), counted.
  async syncMatch(match: Types.ObjectId, rows: Array<Partial<TournamentPlayerStat>>): Promise<void> {
    const users = rows.map((r) => r.user!);
    if (rows.length) {
      await this.model.bulkWrite(
        rows.map((row) => ({
          updateOne: {
            filter: { match, user: row.user },
            update: { $set: { ...row, void: false }, $setOnInsert: { _id: new Types.ObjectId() } },
            upsert: true,
          },
        })),
      );
    }
    await this.model.deleteMany({ match, user: { $nin: users } }).exec();
  }

  // Who has a row for this match, and on which side.
  appearancesOf(match: Types.ObjectId): Promise<Array<{ user: Types.ObjectId; side: 'teamOne' | 'teamTwo' }>> {
    return this.model.find({ match }).select('user side').lean<Array<{ user: Types.ObjectId; side: 'teamOne' | 'teamTwo' }>>().exec();
  }

  async voidMatch(match: Types.ObjectId): Promise<void> {
    await this.model.updateMany({ match }, { $set: { void: true } }).exec();
  }

  async removeMatch(match: Types.ObjectId): Promise<void> {
    await this.model.deleteMany({ match }).exec();
  }

  async totalsFor(user: Types.ObjectId, season?: number): Promise<StatTotals> {
    const [row] = await this.model.aggregate<StatTotals>([
      { $match: { user, void: false, ...(season !== undefined && { season }) } },
      {
        $group: {
          _id: null,
          totalMatches: { $sum: 1 },
          goals: { $sum: '$goals' },
          assists: { $sum: '$assists' },
          cleanSheets: { $sum: { $cond: [{ $eq: ['$cleanSheet', true] }, 1, 0] } },
          wins: { $sum: { $cond: [{ $eq: ['$result', MATCH_OUTCOME.WON] }, 1, 0] } },
          draws: { $sum: { $cond: [{ $eq: ['$result', MATCH_OUTCOME.DRAWN] }, 1, 0] } },
          losses: { $sum: { $cond: [{ $eq: ['$result', MATCH_OUTCOME.LOST] }, 1, 0] } },
        },
      },
    ]);
    return { totalMatches: row?.totalMatches ?? 0, goals: row?.goals ?? 0, assists: row?.assists ?? 0, cleanSheets: row?.cleanSheets ?? 0, wins: row?.wins ?? 0, draws: row?.draws ?? 0, losses: row?.losses ?? 0 };
  }

  // A player's latest counted tournament matches, newest first (rating window).
  recentFor(user: Types.ObjectId, limit: number): Promise<TournamentPlayerStat[]> {
    return this.model.find({ user, void: false }).sort({ playedAt: -1 }).limit(limit).lean<TournamentPlayerStat[]>().exec();
  }

  // Per player in one tournament (leaderboard).
  leaderboard(tournament: Types.ObjectId): Promise<LeaderboardRow[]> {
    return this.model.aggregate([
      { $match: { tournament, void: false } },
      {
        $group: {
          _id: '$user',
          matches: { $sum: 1 },
          goals: { $sum: '$goals' },
          assists: { $sum: '$assists' },
          cleanSheets: { $sum: { $cond: [{ $eq: ['$cleanSheet', true] }, 1, 0] } },
          wins: { $sum: { $cond: [{ $eq: ['$result', MATCH_OUTCOME.WON] }, 1, 0] } },
          conceded: { $sum: '$conceded' },
          team: { $first: '$team' },
        },
      },
      { $sort: { goals: -1, assists: -1, matches: 1 } },
    ]);
  }
}
