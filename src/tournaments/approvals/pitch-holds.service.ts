import { HttpStatus, Injectable } from '@nestjs/common';
import { ClientSession, Types } from 'mongoose';
import { CustomHttpException } from '@app/common';
import { LocationRepository } from 'src/locations/locations.repository';
import { SessionRepository } from 'src/sessions/sessions.repository';
import { TournamentRepository } from '../tournaments.repository';
import { isHeld } from '../schedule/pitch-days';

// A pitch a tournament wants to hold at some hours of one day.
export interface Hold {
  location: Types.ObjectId;
  pitchName: string;
  day: { date: string; startTime: string; mustFinishBy: string; startsAt: Date; endsAt: Date };
}

// Checks that pitches are free before a tournament holds them: at submit,
// when an owner suggests other hours, when the organiser asks another pitch.
@Injectable()
export class PitchHoldsService {
  constructor(
    private readonly locations: LocationRepository,
    private readonly sessions: SessionRepository,
    private readonly tournaments: TournamentRepository,
  ) {}

  // Inside the caller's transaction, 3 operations however many holds: bump
  // every pitch's bookingVersion first (so concurrent bookings of any of
  // them serialise, as in session booking), then one clash query against
  // sessions and one against other tournaments. 409 naming the first clash.
  async assertFree(holds: Hold[], excludeTournamentId: Types.ObjectId, tx: ClientSession): Promise<void> {
    if (!holds.length) return;
    const locationIds = [...new Map(holds.map((h) => [h.location.toString(), h.location])).values()];
    await this.locations.findRaw().updateMany({ _id: { $in: locationIds } }, { $inc: { bookingVersion: 1 } }, { session: tx });

    const windows = holds.map((h) => ({ location: h.location, start: h.day.startsAt, stop: h.day.endsAt }));
    const holdAt = (location: Types.ObjectId, start: Date, stop: Date) =>
      holds.find((h) => h.location.equals(location) && h.day.startsAt < stop && h.day.endsAt > start);

    const session = await this.sessions.findAnyClash(windows, tx);
    if (session) {
      const hold = holdAt(session.location, session.startTime, session.stopTime);
      throw new CustomHttpException(
        `${hold?.pitchName ?? 'A pitch'} already has a session booked on ${hold?.day.date} between ${hold?.day.startTime} and ${hold?.day.mustFinishBy}`,
        HttpStatus.CONFLICT,
      );
    }
    const other = await this.tournaments.findAnyClash(windows, tx, excludeTournamentId);
    if (other) {
      const hold = other.pitches
        .flatMap((p) => (p.days ?? []).filter(isHeld).map((d) => holdAt(p.location, d.startsAt, d.endsAt)))
        .find(Boolean);
      throw new CustomHttpException(
        `${hold?.pitchName ?? 'A pitch'} is held for another tournament (${other.name}) on ${hold?.day.date}`,
        HttpStatus.CONFLICT,
      );
    }
  }
}
