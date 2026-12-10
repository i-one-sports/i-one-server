import { Injectable, Logger } from '@nestjs/common';
import {
  AbstractRepository,
  PITCH_CITY,
  Tournament,
  TournamentFormat,
  TournamentPitchStatus,
  TournamentStatus,
} from '@app/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, FilterQuery, Model, Types } from 'mongoose';
import { HELD_DAY_STATUSES } from './schedule/pitch-days';

export type LiveTournament = { _id: Types.ObjectId; name: string; location: Types.ObjectId };

// From submit until the last match: these tournaments hold their pitches'
// slots and count as "running" for account deletion.
export const HOLDING_STATUSES = [
  TournamentStatus.PENDING_PITCH_APPROVAL,
  TournamentStatus.OPEN,
  TournamentStatus.AWAITING_DECISION,
  TournamentStatus.TEAMS_LOCKED,
  TournamentStatus.SCHEDULED,
  TournamentStatus.LIVE,
];

// What players can browse.
export const LISTED_STATUSES = [
  TournamentStatus.OPEN,
  TournamentStatus.AWAITING_DECISION,
  TournamentStatus.TEAMS_LOCKED,
  TournamentStatus.SCHEDULED,
  TournamentStatus.LIVE,
  TournamentStatus.COMPLETED,
];

// A pitch request that still blocks the slot (not declined).
const HOLDING_PITCH = { $in: [TournamentPitchStatus.PENDING, TournamentPitchStatus.APPROVED] };

export interface TournamentListFilter {
  format?: TournamentFormat;
  date?: string; // YYYY-MM-DD: plays on that day
  city?: PITCH_CITY;
  q?: string; // tournament or pitch name
  page: number;
  limit: number;
}

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

@Injectable()
export class TournamentRepository extends AbstractRepository<Tournament> {
  protected readonly logger = new Logger(Tournament.name);

  constructor(@InjectModel(Tournament.name) TournamentModel: Model<Tournament>) {
    super(TournamentModel);
  }

  // ─── Account deletion ────────────────────────────────────────────────────
  private async findLive(filter: FilterQuery<Tournament>): Promise<LiveTournament | null> {
    const found = await this.model
      .findOne({ ...filter, status: { $in: HOLDING_STATUSES } })
      .select('name pitches.location')
      .lean<{ _id: Types.ObjectId; name: string; pitches: Array<{ location: Types.ObjectId }> }>()
      .exec();
    return found ? { _id: found._id, name: found.name, location: found.pitches[0]?.location } : null;
  }

  findLiveForTeams(teamIds: Types.ObjectId[]) {
    return teamIds.length ? this.findLive({ registeredTeams: { $in: teamIds } }) : Promise.resolve(null);
  }

  findLiveOrganisedBy(userId: Types.ObjectId) {
    return this.findLive({ organizer: userId });
  }

  // `location` on the result is the first of the given pitches it holds.
  async findLiveAtLocations(locationIds: Types.ObjectId[]): Promise<LiveTournament | null> {
    if (!locationIds.length) return null;
    const found = await this.model
      .findOne({
        status: { $in: HOLDING_STATUSES },
        pitches: { $elemMatch: { location: { $in: locationIds }, status: HOLDING_PITCH } },
      })
      .select('name pitches.location')
      .lean<{ _id: Types.ObjectId; name: string; pitches: Array<{ location: Types.ObjectId }> }>()
      .exec();
    if (!found) return null;
    const held = found.pitches.find((p) => locationIds.some((id) => id.equals(p.location)));
    return { _id: found._id, name: found.name, location: held?.location ?? locationIds[0] };
  }

  // ─── Booking ─────────────────────────────────────────────────────────────
  // A tournament holding this pitch at any moment in [start, stop): one of
  // its bookings of the pitch has a held day overlapping it. Runs inside the
  // booking transaction (a session's or another tournament's).
  findSlotClash(
    locationId: Types.ObjectId,
    start: Date,
    stop: Date,
    tx: ClientSession,
    excludeTournamentId?: Types.ObjectId,
  ): Promise<{ _id: Types.ObjectId; name: string } | null> {
    return this.model
      .findOne(
        {
          ...(excludeTournamentId && { _id: { $ne: excludeTournamentId } }),
          status: { $in: HOLDING_STATUSES },
          pitches: {
            $elemMatch: {
              location: locationId,
              days: { $elemMatch: { status: { $in: HELD_DAY_STATUSES }, startsAt: { $lt: stop }, endsAt: { $gt: start } } },
            },
          },
        },
        { _id: 1, name: 1 },
        { session: tx },
      )
      .lean<{ _id: Types.ObjectId; name: string }>()
      .exec();
  }

  // findSlotClash for many (pitch, time window) pairs in one query: another
  // tournament holding any of these pitches at an overlapping time.
  findAnyClash(
    holds: Array<{ location: Types.ObjectId; start: Date; stop: Date }>,
    tx: ClientSession,
    excludeTournamentId: Types.ObjectId,
  ): Promise<Pick<Tournament, 'name' | 'pitches'> & { _id: Types.ObjectId } | null> {
    if (!holds.length) return Promise.resolve(null);
    const byLocation = new Map<string, { location: Types.ObjectId; windows: Array<{ start: Date; stop: Date }> }>();
    for (const h of holds) {
      const entry = byLocation.get(h.location.toString()) ?? { location: h.location, windows: [] };
      entry.windows.push({ start: h.start, stop: h.stop });
      byLocation.set(h.location.toString(), entry);
    }
    return this.model
      .findOne(
        {
          _id: { $ne: excludeTournamentId },
          status: { $in: HOLDING_STATUSES },
          pitches: {
            $elemMatch: {
              $or: [...byLocation.values()].map(({ location, windows }) => ({
                location,
                days: {
                  $elemMatch: {
                    status: { $in: HELD_DAY_STATUSES },
                    $or: windows.map((w) => ({ startsAt: { $lt: w.stop }, endsAt: { $gt: w.start } })),
                  },
                },
              })),
            },
          },
        },
        { name: 1, pitches: 1 },
        { session: tx },
      )
      .lean<Pick<Tournament, 'name' | 'pitches'> & { _id: Types.ObjectId }>()
      .exec();
  }

  // ─── Listing ─────────────────────────────────────────────────────────────
  async listPublic(filter: TournamentListFilter): Promise<{ tournaments: Tournament[]; total: number }> {
    const query: FilterQuery<Tournament> = { status: { $in: LISTED_STATUSES } };
    if (filter.format) query.format = filter.format;
    if (filter.date) query['days.date'] = filter.date;
    if (filter.q) {
      const pattern = new RegExp(escapeRegex(filter.q.trim()), 'i');
      query.$or = [{ name: pattern }, { 'pitches.name': pattern }];
    }
    if (filter.city) query.city = filter.city;

    const [tournaments, total] = await Promise.all([
      this.model
        .find(query)
        .sort({ startsAt: 1 })
        .skip((filter.page - 1) * filter.limit)
        .limit(filter.limit)
        .lean<Tournament[]>()
        .exec(),
      this.model.countDocuments(query).exec(),
    ]);
    return { tournaments, total };
  }

  findOrganisedBy(userId: Types.ObjectId): Promise<Tournament[]> {
    return this.model.find({ organizer: userId }).sort({ createdAt: -1 }).lean<Tournament[]>().exec();
  }

  // Tournaments that have sent this owner a booking request. A draft that was
  // never submitted hasn't asked anyone yet, so it never shows. A PENDING
  // request is only actionable while the tournament awaits approval (after a
  // decline elsewhere it's back in DRAFT until the organiser resubmits).
  findBookingsForOwner(ownerId: Types.ObjectId, status?: TournamentPitchStatus): Promise<Tournament[]> {
    return this.model
      .find({
        submittedAt: { $exists: true },
        ...(status === TournamentPitchStatus.PENDING && { status: TournamentStatus.PENDING_PITCH_APPROVAL }),
        pitches: { $elemMatch: { owner: ownerId, ...(status && { status }) } },
      })
      .sort({ startsAt: 1 })
      .lean<Tournament[]>()
      .exec();
  }

  findByBookingId(bookingId: Types.ObjectId): Promise<Tournament | null> {
    return this.model.findOne({ 'pitches._id': bookingId }).lean<Tournament>().exec();
  }

  // ─── Team entries ────────────────────────────────────────────────────────
  // Takes one of the remaining slots for a team: only while entries are
  // open and a slot is free, checked in the same write (two captains racing
  // for the last slot → one gets it).
  claimSlot(tournamentId: Types.ObjectId, teamId: Types.ObjectId, now: Date, session: ClientSession): Promise<Tournament | null> {
    return this.model
      .findOneAndUpdate(
        {
          _id: tournamentId,
          status: TournamentStatus.OPEN,
          'entry.closesAt': { $gt: now },
          $expr: { $lt: [{ $size: '$registeredTeams' }, '$teamCount'] },
        },
        { $push: { registeredTeams: teamId } },
        { new: true, session },
      )
      .lean<Tournament>()
      .exec();
  }

  async releaseSlots(tournamentId: Types.ObjectId, teamIds: Types.ObjectId[], session?: ClientSession): Promise<void> {
    if (!teamIds.length) return;
    await this.model.updateOne({ _id: tournamentId }, { $pull: { registeredTeams: { $in: teamIds } } }, { session }).exec();
  }

  // OPEN tournaments whose entries have closed.
  findDueToClose(now: Date, limit: number): Promise<Tournament[]> {
    return this.model
      .find({ status: TournamentStatus.OPEN, 'entry.closesAt': { $lte: now } })
      .sort({ 'entry.closesAt': 1 })
      .limit(limit)
      .lean<Tournament[]>()
      .exec();
  }

  // Waiting on the organiser past their deadline.
  findDecisionOverdue(now: Date, limit: number): Promise<Tournament[]> {
    return this.model
      .find({ status: TournamentStatus.AWAITING_DECISION, decisionDeadline: { $lte: now } })
      .limit(limit)
      .lean<Tournament[]>()
      .exec();
  }

  // Marks the organiser's held money as released, once.
  async markFundsReleased(tournamentId: Types.ObjectId, at: Date, session: ClientSession): Promise<boolean> {
    const res = await this.model
      .updateOne(
        { _id: tournamentId, status: TournamentStatus.TEAMS_LOCKED, fundsReleasedAt: { $exists: false } },
        { $set: { fundsReleasedAt: at } },
        { session },
      )
      .exec();
    return res.modifiedCount === 1;
  }
}
