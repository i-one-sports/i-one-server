import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types, UpdateQuery } from 'mongoose';
import { AbstractRepository, Club, CLUB_MAX_PLAYERS, ClubStatus } from '@app/common';

const ACTIVE = { status: ClubStatus.ACTIVE };

// Every rule that must hold under races is part of the write itself: never
// over CLUB_MAX_PLAYERS, the captain is always a player and can't be removed.
@Injectable()
export class ClubRepository extends AbstractRepository<Club> {
  protected readonly logger = new Logger(Club.name);

  constructor(@InjectModel(Club.name) model: Model<Club>) {
    super(model);
  }

  findById(id: Types.ObjectId, session?: ClientSession): Promise<Club | null> {
    return this.model.findById(id).session(session ?? null).lean<Club>().exec();
  }

  findActiveByCode(inviteCode: string): Promise<Club | null> {
    return this.model.findOne({ inviteCode, ...ACTIVE }).lean<Club>().exec();
  }

  findActiveForPlayer(userId: Types.ObjectId): Promise<Club[]> {
    return this.model.find({ players: userId, ...ACTIVE }).sort({ createdAt: -1 }).lean<Club[]>().exec();
  }

  // Joins if active, not already in and not full.
  addPlayer(id: Types.ObjectId, userId: Types.ObjectId, session?: ClientSession): Promise<Club | null> {
    return this.model
      .findOneAndUpdate(
        { _id: id, ...ACTIVE, players: { $ne: userId }, $expr: { $lt: [{ $size: '$players' }, CLUB_MAX_PLAYERS] } },
        { $push: { players: userId } },
        { new: true, session },
      )
      .lean<Club>()
      .exec();
  }

  // Never the captain: they hand over first.
  removePlayer(id: Types.ObjectId, userId: Types.ObjectId): Promise<Club | null> {
    return this.model
      .findOneAndUpdate({ _id: id, ...ACTIVE, captain: { $ne: userId }, players: userId }, { $pull: { players: userId } }, { new: true })
      .lean<Club>()
      .exec();
  }

  // Only by the current captain, only to one of the players.
  handOver(id: Types.ObjectId, from: Types.ObjectId, to: Types.ObjectId, session: ClientSession): Promise<Club | null> {
    return this.model
      .findOneAndUpdate({ _id: id, ...ACTIVE, captain: from, players: to }, { $set: { captain: to } }, { new: true, session })
      .lean<Club>()
      .exec();
  }

  // Captain-only edits (profile fields, invite code, archive).
  updateByCaptain(id: Types.ObjectId, captain: Types.ObjectId, update: UpdateQuery<Club>, session?: ClientSession): Promise<Club | null> {
    return this.model.findOneAndUpdate({ _id: id, ...ACTIVE, captain }, update, { new: true, session }).lean<Club>().exec();
  }

  // Account deletion: a captain with other players is refused before this
  // runs (it hands over first); a captain alone archives their club.
  async removeUserEverywhere(userId: Types.ObjectId, session: ClientSession): Promise<void> {
    await this.model
      .updateMany({ captain: userId, ...ACTIVE, players: { $size: 1 } }, { $set: { status: ClubStatus.ARCHIVED } }, { session })
      .exec();
    await this.model.updateMany({ players: userId, captain: { $ne: userId } }, { $pull: { players: userId } }, { session }).exec();
  }

  findCaptainedWithOthers(userId: Types.ObjectId): Promise<Club | null> {
    return this.model
      .findOne({ captain: userId, ...ACTIVE, $expr: { $gt: [{ $size: '$players' }, 1] } })
      .lean<Club>()
      .exec();
  }
}
