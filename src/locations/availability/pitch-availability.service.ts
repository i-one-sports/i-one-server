import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  APP_TIME_ZONE,
  CustomHttpException,
  Location,
  SESSION_STATUS,
  Tournament,
  TournamentPitchDay,
} from '@app/common';
import { Session } from '@app/common/schemas/session.schema';
import { lagosMidnight, lagosParts } from '@app/common/utils/lagos-time';
import { CacheService } from 'src/cache/cache.service';
import { HOLDING_STATUSES } from 'src/tournaments/tournaments.repository';
import { HELD_DAY_STATUSES, isHeld } from 'src/tournaments/schedule/pitch-days';

export type BusyKind = 'SESSION' | 'TOURNAMENT';

export interface PitchAvailability {
  locationId: string;
  month: string; // YYYY-MM
  timeZone: string;
  openingHour: string | null;
  closingHour: string | null;
  // Everything holding the pitch at some point in the month, sorted by start.
  busy: Array<{ start: string; end: string; kind: BusyKind }>;
}

const CACHE_TTL_SECONDS = 5 * 60;
const MONTHS_AHEAD = 12;
// Same rules as the booking clash checks (SessionRepository.findAnyClash,
// TournamentRepository.findAnyClash), so the calendar and submit agree.
const NOT_HOLDING_SESSION = [SESSION_STATUS.CANCELLED, SESSION_STATUS.REFUNDED];

const versionKey = (locationId: string) => `pitch-availability-v:${locationId}`;
const monthKey = (locationId: string, version: string, month: string) => `pitch-availability:${locationId}:${version}:${month}`;

// A pitch's busy times for a month, for the calendar. Facts only: the app
// puts them on days (Lagos time) and decides free / partly booked / clash.
// Cached in Redis per pitch and month; any change at the pitch bumps the
// pitch's version (changed()), so the next read recomputes. Display only —
// bookings still check clashes in the database.
@Injectable()
export class PitchAvailabilityService {
  private readonly logger = new Logger(PitchAvailabilityService.name);

  constructor(
    @InjectModel(Session.name) private readonly sessions: Model<Session>,
    @InjectModel(Tournament.name) private readonly tournaments: Model<Tournament>,
    @InjectModel(Location.name) private readonly locations: Model<Location>,
    private readonly cache: CacheService,
  ) {}

  async forMonth(locationId: string, month: string, now = new Date()): Promise<PitchAvailability> {
    if (!Types.ObjectId.isValid(locationId)) throw new CustomHttpException('Invalid pitch id', HttpStatus.BAD_REQUEST);
    const range = monthRange(month, now);

    const version = await this.quietly(() => this.cache.get(versionKey(locationId)), null);
    const key = monthKey(locationId, version ?? '0', month);
    const cached = await this.quietly(() => this.cache.getJson<PitchAvailability>(key), null);
    if (cached) return cached;

    const fresh = await this.compute(new Types.ObjectId(locationId), month, range);
    await this.quietly(() => this.cache.setJson(key, fresh, CACHE_TTL_SECONDS), undefined);
    return fresh;
  }

  // The same month without one tournament's holds, for its organiser (so
  // their own approved days don't show as clashes while they look for a
  // replacement pitch). Rare: read straight from the database, not cached.
  async forMonthExcluding(locationId: string, month: string, tournamentId: string, viewerId: string | undefined, now = new Date()): Promise<PitchAvailability> {
    if (!Types.ObjectId.isValid(locationId)) throw new CustomHttpException('Invalid pitch id', HttpStatus.BAD_REQUEST);
    if (!Types.ObjectId.isValid(tournamentId)) throw new CustomHttpException('Invalid tournament id', HttpStatus.BAD_REQUEST);
    const range = monthRange(month, now);
    const tournament = await this.tournaments.findById(tournamentId).select('organizer').lean<Pick<Tournament, 'organizer'>>().exec();
    if (!tournament || !viewerId || tournament.organizer.toString() !== viewerId) {
      throw new CustomHttpException("Only the tournament's organiser can leave out its holds", HttpStatus.FORBIDDEN);
    }
    return this.compute(new Types.ObjectId(locationId), month, range, new Types.ObjectId(tournamentId));
  }

  // Call after anything that changes what's held at these pitches is saved.
  // Never throws: the change already happened; the 5-minute expiry covers a
  // missed bump.
  async changed(locationIds: Array<Types.ObjectId | string | null | undefined>): Promise<void> {
    const ids = [...new Set(locationIds.filter((id): id is Types.ObjectId | string => !!id).map(String))];
    await Promise.all(ids.map((id) => this.quietly(() => this.cache.incr(versionKey(id)), 0)));
  }

  private async compute(
    location: Types.ObjectId,
    month: string,
    { start, end }: { start: Date; end: Date },
    excludeTournament?: Types.ObjectId,
  ): Promise<PitchAvailability> {
    const pitch = await this.locations.findById(location).select('openingHour closingHour').lean<Pick<Location, 'openingHour' | 'closingHour'>>().exec();
    if (!pitch) throw new CustomHttpException('Pitch not found', HttpStatus.NOT_FOUND);

    const [sessions, tournaments] = await Promise.all([
      this.sessions
        .find({ location, status: { $nin: NOT_HOLDING_SESSION }, startTime: { $lt: end }, stopTime: { $gt: start } })
        .select('startTime stopTime')
        .lean<Array<{ startTime: Date; stopTime: Date }>>()
        .exec(),
      // Each booking of this pitch holds only its own held days (a declined
      // day, or the hours outside an owner's suggestion, are free).
      this.tournaments
        .find({
          ...(excludeTournament && { _id: { $ne: excludeTournament } }),
          status: { $in: HOLDING_STATUSES },
          pitches: {
            $elemMatch: {
              location,
              days: { $elemMatch: { status: { $in: HELD_DAY_STATUSES }, startsAt: { $lt: end }, endsAt: { $gt: start } } },
            },
          },
        })
        .select('pitches.location pitches.days.status pitches.days.startsAt pitches.days.endsAt')
        .lean<Array<{ pitches: Array<{ location: Types.ObjectId; days: Array<Pick<TournamentPitchDay, 'status' | 'startsAt' | 'endsAt'>> }> }>>()
        .exec(),
    ]);

    const busy = [
      ...sessions.map((s) => ({ start: new Date(s.startTime), end: new Date(s.stopTime), kind: 'SESSION' as const })),
      ...tournaments.flatMap((t) =>
        t.pitches
          .filter((p) => location.equals(p.location))
          .flatMap((p) => p.days ?? [])
          .filter((d) => isHeld(d) && new Date(d.startsAt) < end && new Date(d.endsAt) > start)
          .map((d) => ({ start: new Date(d.startsAt), end: new Date(d.endsAt), kind: 'TOURNAMENT' as const })),
      ),
    ]
      .sort((a, b) => a.start.getTime() - b.start.getTime() || a.end.getTime() - b.end.getTime())
      .map((b) => ({ start: b.start.toISOString(), end: b.end.toISOString(), kind: b.kind }));

    return {
      locationId: location.toString(),
      month,
      timeZone: APP_TIME_ZONE,
      openingHour: pitch.openingHour ?? null,
      closingHour: pitch.closingHour ?? null,
      busy,
    };
  }

  // Redis is an optimisation: if it fails, read the database and log.
  private async quietly<T>(work: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await work();
    } catch (error) {
      this.logger.warn(`Availability cache unavailable: ${(error as Error).message}`);
      return fallback;
    }
  }
}

// "2026-12" → [Lagos midnight on the 1st, Lagos midnight on the 1st of the
// next month). From last month to MONTHS_AHEAD months ahead.
export function monthRange(month: string, now: Date): { start: Date; end: Date } {
  const m = /^(\d{4})-(\d{2})$/.exec(month ?? '');
  const bad = () => new CustomHttpException('month must be YYYY-MM, from last month to 12 months ahead', HttpStatus.BAD_REQUEST);
  if (!m) throw bad();
  const [year, mon] = [Number(m[1]), Number(m[2])];
  if (mon < 1 || mon > 12) throw bad();
  const today = lagosParts(now);
  const offset = (year - today.year) * 12 + (mon - today.month);
  if (offset < -1 || offset > MONTHS_AHEAD) throw bad();
  return { start: lagosMidnight(year, mon, 1), end: lagosMidnight(year, mon + 1, 1) };
}
