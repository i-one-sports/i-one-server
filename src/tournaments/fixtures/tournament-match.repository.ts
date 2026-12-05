import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { AbstractRepository, TournamentMatch } from '@app/common';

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
}
