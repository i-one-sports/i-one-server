import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { AbstractRepository, MATCH_RESULT_STATUS, MATCH_STATUS, PUBLIC_USER_FIELDS, TournamentMatch } from '@app/common';

@Injectable()
export class TournamentMatchRepository extends AbstractRepository<TournamentMatch> {
  protected readonly logger = new Logger(TournamentMatch.name);

  constructor(@InjectModel(TournamentMatch.name) model: Model<TournamentMatch>) {
    super(model);
  }

  // In play order (time, then pitch order of creation).
  forTournament(tournament: Types.ObjectId, session?: ClientSession): Promise<TournamentMatch[]> {
    return this.model.find({ tournament }).sort({ slotStart: 1, stage: 1, round: 1, order: 1 }).session(session ?? null).lean<TournamentMatch[]>().exec();
  }

  async replaceAll(tournament: Types.ObjectId, matches: Array<Partial<TournamentMatch>>, session: ClientSession): Promise<void> {
    await this.model.deleteMany({ tournament }, { session }).exec();
    if (matches.length) await this.model.insertMany(matches, { session });
  }

  async assignReferee(tournament: Types.ObjectId, bookingId: Types.ObjectId, referee: Types.ObjectId, by: Types.ObjectId, session: ClientSession): Promise<void> {
    await this.model
      .updateMany(
        { tournament, bookingId },
        { $set: { referee }, $push: { refereeHistory: { referee, at: new Date(), by } } },
        { session },
      )
      .exec();
  }

  // Swaps the referee only if it's still `expected` (as the session swap) and
  // the match hasn't finished.
  swapReferee(matchId: Types.ObjectId, expected: Types.ObjectId | null, referee: Types.ObjectId | null, by: Types.ObjectId): Promise<TournamentMatch | null> {
    return this.model
      .findOneAndUpdate(
        { _id: matchId, referee: expected, status: { $ne: 'FINISHED' } },
        { $set: { referee }, $push: { refereeHistory: { referee, at: new Date(), by } } },
        { new: true },
      )
      .lean<TournamentMatch>()
      .exec();
  }

  async bookingsWithMatches(tournament: Types.ObjectId): Promise<Types.ObjectId[]> {
    return this.model.distinct('bookingId', { tournament }).exec() as Promise<Types.ObjectId[]>;
  }

  async usesReferee(referee: Types.ObjectId): Promise<boolean> {
    return (await this.model.exists({ referee }).exec()) !== null;
  }

  // ─── Live results ────────────────────────────────────────────────────────
  // A match as the recording screen shows it (as the session's
  // viewMatchDetailsDeep): teams with their players, goal scorers named.
  detail(matchId: Types.ObjectId): Promise<TournamentMatch | null> {
    return this.model
      .findById(matchId)
      .populate([
        { path: 'teamOne', select: 'name players captain', populate: { path: 'players', select: PUBLIC_USER_FIELDS } },
        { path: 'teamTwo', select: 'name players captain', populate: { path: 'players', select: PUBLIC_USER_FIELDS } },
        { path: 'goalScorers.player', select: PUBLIC_USER_FIELDS },
        { path: 'goalScorers.assistedBy', select: PUBLIC_USER_FIELDS },
      ])
      .lean<TournamentMatch>()
      .exec();
  }

  // Matches a side of which comes from this match (the next round, third place).
  dependents(matchId: Types.ObjectId): Promise<TournamentMatch[]> {
    return this.model.find({ $or: [{ 'teamOneFrom.match': matchId }, { 'teamTwoFrom.match': matchId }] }).lean<TournamentMatch[]>().exec();
  }

  // Fills a side that comes from elsewhere, only while the match hasn't started.
  async fillSide(matchId: Types.ObjectId, side: 'teamOne' | 'teamTwo', team: Types.ObjectId | null): Promise<boolean> {
    const res = await this.model.updateOne({ _id: matchId, status: MATCH_STATUS.SCHEDULED }, { $set: { [side]: team } }).exec();
    return res.matchedCount === 1;
  }

  findByIds(ids: Types.ObjectId[]): Promise<TournamentMatch[]> {
    return this.model.find({ _id: { $in: ids } }).lean<TournamentMatch[]>().exec();
  }

  async refereeIsLiveElsewhere(referee: Types.ObjectId, matchId: Types.ObjectId): Promise<boolean> {
    return (await this.model.exists({ referee, status: MATCH_STATUS.LIVE, _id: { $ne: matchId } }).exec()) !== null;
  }

  // Captain's-phone results nobody answered in time count as confirmed.
  async confirmExpiredReviews(now: Date): Promise<Types.ObjectId[]> {
    const due = await this.model
      .find({ resultStatus: MATCH_RESULT_STATUS.PENDING_CONFIRMATION, reviewUntil: { $lte: now } })
      .select('_id tournament')
      .limit(200)
      .lean<Array<{ _id: Types.ObjectId; tournament: Types.ObjectId }>>()
      .exec();
    if (!due.length) return [];
    await this.model
      .updateMany(
        { _id: { $in: due.map((d) => d._id) }, resultStatus: MATCH_RESULT_STATUS.PENDING_CONFIRMATION },
        { $set: { resultStatus: MATCH_RESULT_STATUS.CONFIRMED, confirmedAt: now } },
      )
      .exec();
    return [...new Set(due.map((d) => d.tournament.toString()))].map((id) => new Types.ObjectId(id));
  }
}
