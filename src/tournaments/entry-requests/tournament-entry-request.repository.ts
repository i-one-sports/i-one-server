import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AbstractRepository, TournamentEntryRequest, TournamentEntryRequestStatus } from '@app/common';

const OPEN = TournamentEntryRequestStatus.OPEN;

@Injectable()
export class TournamentEntryRequestRepository extends AbstractRepository<TournamentEntryRequest> {
  protected readonly logger = new Logger(TournamentEntryRequest.name);

  constructor(@InjectModel(TournamentEntryRequest.name) model: Model<TournamentEntryRequest>) {
    super(model);
  }

  // Adds the player to the club's open request for this tournament, opening
  // one if there's none (the unique index makes a race end in 11000: retry).
  ask(tournamentId: Types.ObjectId, club: Types.ObjectId, player: Types.ObjectId, note: string): Promise<TournamentEntryRequest> {
    return this.model
      .findOneAndUpdate(
        { tournamentId, club, status: OPEN },
        { $addToSet: { askedBy: player }, $setOnInsert: { _id: new Types.ObjectId(), note } },
        { upsert: true, new: true },
      )
      .lean<TournamentEntryRequest>()
      .exec() as Promise<TournamentEntryRequest>;
  }

  findOpenForClub(club: Types.ObjectId): Promise<TournamentEntryRequest[]> {
    return this.model.find({ club, status: OPEN }).sort({ createdAt: -1 }).lean<TournamentEntryRequest[]>().exec();
  }

  close(id: Types.ObjectId, to: TournamentEntryRequestStatus): Promise<TournamentEntryRequest | null> {
    return this.model
      .findOneAndUpdate({ _id: id, status: OPEN }, { $set: { status: to, closedAt: new Date() } }, { new: true })
      .lean<TournamentEntryRequest>()
      .exec();
  }

  // The club entered the tournament: its open request is done.
  async closeOnEntry(tournamentId: Types.ObjectId, club: Types.ObjectId): Promise<void> {
    await this.model
      .updateOne({ tournamentId, club, status: OPEN }, { $set: { status: TournamentEntryRequestStatus.DONE, closedAt: new Date() } })
      .exec();
  }
}
