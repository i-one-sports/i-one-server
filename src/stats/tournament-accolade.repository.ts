import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  AbstractRepository,
  AWARD_POLL_STATUS,
  TOURNAMENT_AWARD,
  TournamentAccolade,
  TournamentAwardPoll,
} from '@app/common';

// Tournament accolades on profiles. Written by the tournaments module
// (TournamentAwardsService); read here for stats.
@Injectable()
export class TournamentAccoladeRepository extends AbstractRepository<TournamentAccolade> {
  protected readonly logger = new Logger(TournamentAccolade.name);

  constructor(@InjectModel(TournamentAccolade.name) model: Model<TournamentAccolade>) {
    super(model);
  }

  // Writes each accolade once (unique {tournament, award, user}); safe to repeat.
  async award(rows: Array<Omit<TournamentAccolade, '_id'>>): Promise<void> {
    if (!rows.length) return;
    await this.model.bulkWrite(
      rows.map((row) => ({
        updateOne: {
          filter: { tournament: row.tournament, award: row.award, user: row.user },
          update: { $setOnInsert: { _id: new Types.ObjectId(), ...row } },
          upsert: true,
        },
      })),
    );
  }

  // A corrected result: the awards decided without a vote (`awards`) are
  // replaced by `rows` in one ordered round trip. Voted awards aren't touched.
  async replace(tournament: Types.ObjectId, awards: TOURNAMENT_AWARD[], rows: Array<Omit<TournamentAccolade, '_id'>>): Promise<void> {
    await this.model.bulkWrite([
      { deleteMany: { filter: { tournament, award: { $in: awards } } } },
      ...rows.map((row) => ({ insertOne: { document: { _id: new Types.ObjectId(), ...row } } })),
    ]);
  }

  // { TOURNAMENT_WINNER: 1, GOLDEN_BOOT: 0, … }: every award, zero included.
  async countsFor(user: Types.ObjectId, season?: number): Promise<Record<TOURNAMENT_AWARD, number>> {
    const rows: Array<{ _id: TOURNAMENT_AWARD; n: number }> = await this.model
      .aggregate([{ $match: { user, ...(season !== undefined && { season }) } }, { $group: { _id: '$award', n: { $sum: 1 } } }])
      .exec();
    const counts = Object.fromEntries(Object.values(TOURNAMENT_AWARD).map((a) => [a, 0])) as Record<TOURNAMENT_AWARD, number>;
    for (const r of rows) counts[r._id] = r.n;
    return counts;
  }
}

// Read-only: closed award polls, for the rating's votes part.
@Injectable()
export class TournamentAwardResultsRepository extends AbstractRepository<TournamentAwardPoll> {
  protected readonly logger = new Logger(TournamentAwardResultsRepository.name);

  constructor(@InjectModel(TournamentAwardPoll.name) model: Model<TournamentAwardPoll>) {
    super(model);
  }

  closedFor(tournaments: Types.ObjectId[]): Promise<TournamentAwardPoll[]> {
    if (!tournaments.length) return Promise.resolve([]);
    return this.model
      .find({ tournament: { $in: tournaments }, status: AWARD_POLL_STATUS.CLOSED })
      .select('tournament ballots')
      .lean<TournamentAwardPoll[]>()
      .exec();
  }
}
