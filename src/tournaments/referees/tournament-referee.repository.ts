import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AbstractRepository, REFEREE_STATUS, TournamentReferee } from '@app/common';

@Injectable()
export class TournamentRefereeRepository extends AbstractRepository<TournamentReferee> {
  protected readonly logger = new Logger(TournamentReferee.name);

  constructor(@InjectModel(TournamentReferee.name) model: Model<TournamentReferee>) {
    super(model);
  }

  forTournament(tournament: Types.ObjectId): Promise<TournamentReferee[]> {
    return this.model.find({ tournament }).sort({ createdAt: 1 }).lean<TournamentReferee[]>().exec();
  }

  acceptedFor(tournament: Types.ObjectId): Promise<TournamentReferee[]> {
    return this.model.find({ tournament, status: REFEREE_STATUS.ACCEPTED }).sort({ respondedAt: 1, createdAt: 1 }).lean<TournamentReferee[]>().exec();
  }

  // Everything a user referees, on their own phone or on their phone for a guest.
  forUser(userId: Types.ObjectId): Promise<TournamentReferee[]> {
    return this.model
      .find({ $or: [{ user: userId }, { deviceOwner: userId }] })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean<TournamentReferee[]>()
      .exec();
  }

  // INVITED → ACCEPTED / DECLINED, once.
  respond(id: Types.ObjectId, userId: Types.ObjectId, accept: boolean): Promise<TournamentReferee | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, user: userId, status: REFEREE_STATUS.INVITED },
        { $set: { status: accept ? REFEREE_STATUS.ACCEPTED : REFEREE_STATUS.DECLINED, respondedAt: new Date() } },
        { new: true },
      )
      .lean<TournamentReferee>()
      .exec();
  }

  // NDPR: guest phones of these tournaments are no longer needed.
  async forgetGuestPhones(tournaments: Types.ObjectId[]): Promise<number> {
    if (!tournaments.length) return 0;
    const res = await this.model.updateMany({ tournament: { $in: tournaments }, guestPhone: { $exists: true } }, { $unset: { guestPhone: 1 } }).exec();
    return res.modifiedCount;
  }
}
