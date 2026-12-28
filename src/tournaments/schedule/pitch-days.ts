import { TournamentDay, TournamentPitch, TournamentPitchDay, TournamentPitchDayStatus, TournamentPitchStatus } from '@app/common';

// Rules for the days of a pitch booking (TournamentPitch.days), shared by
// create/edit, submit, owner decisions, fixtures and the migration. Pure.

const D = TournamentPitchDayStatus;

// Days that hold the pitch: asked and not yet answered, agreed, or offered by
// the owner at other hours (only those hours are held).
export const HELD_DAY_STATUSES = [D.PENDING, D.APPROVED, D.SUGGESTED];

export interface BookingDay {
  date: string;
  startTime: string;
  mustFinishBy: string;
  startsAt: Date;
  endsAt: Date;
  status: TournamentPitchDayStatus;
}

export const isHeld = (day: Pick<BookingDay, 'status'>) => HELD_DAY_STATUSES.includes(day.status);

// Days still waiting for an answer: from the owner (PENDING) or from the
// organiser on the owner's other hours (SUGGESTED).
export const WAITING_DAY_STATUSES = [D.PENDING, D.SUGGESTED];
export const isWaiting = (day: Pick<BookingDay, 'status'>) => WAITING_DAY_STATUSES.includes(day.status);

// The booking's summary status: DECLINED when nothing is held, PENDING while
// any day awaits an answer (from the owner, or from the organiser on a
// suggestion), otherwise APPROVED (some days may be declined).
export function bookingStatus(days: Array<Pick<BookingDay, 'status'>>): TournamentPitchStatus {
  if (!days.some(isHeld)) return TournamentPitchStatus.DECLINED;
  if (days.some((d) => d.status === D.PENDING || d.status === D.SUGGESTED)) return TournamentPitchStatus.PENDING;
  return TournamentPitchStatus.APPROVED;
}

// Kobo, display only: hours × the owner's hourly price (null when unset).
export function hireTotalOf(hirePerHour: number | null | undefined, days: Array<Pick<BookingDay, 'startsAt' | 'endsAt'>>): number | null {
  if (!hirePerHour) return null;
  const ms = days.reduce((sum, d) => sum + (new Date(d.endsAt).getTime() - new Date(d.startsAt).getTime()), 0);
  return Math.round((hirePerHour * ms) / 3_600_000);
}

// The tournament's days from its bookings' days: per date, the earliest start
// to the latest finish, sorted.
export function deriveDays(days: Array<Omit<BookingDay, 'status'>>): TournamentDay[] {
  const byDate = new Map<string, { first: Omit<BookingDay, 'status'>; last: Omit<BookingDay, 'status'> }>();
  for (const d of days) {
    const seen = byDate.get(d.date);
    if (!seen) {
      byDate.set(d.date, { first: d, last: d });
      continue;
    }
    if (new Date(d.startsAt) < new Date(seen.first.startsAt)) seen.first = d;
    if (new Date(d.endsAt) > new Date(seen.last.endsAt)) seen.last = d;
  }
  return [...byDate.entries()]
    .map(([date, { first, last }]) => ({
      date,
      startTime: first.startTime,
      mustFinishBy: last.mustFinishBy,
      startsAt: new Date(first.startsAt),
      endsAt: new Date(last.endsAt),
    }))
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
}

// Before bookings had their own days, every booking covered every tournament
// day with one status. Used by the one-off migration to give each such
// booking those days, each with the booking's status.
export function legacyBookingDays(
  tournamentDays: Array<Omit<BookingDay, 'status'>>,
  booking: { status: TournamentPitchStatus; decidedAt?: Date; declineReason?: string },
) {
  const status = {
    [TournamentPitchStatus.PENDING]: D.PENDING,
    [TournamentPitchStatus.APPROVED]: D.APPROVED,
    [TournamentPitchStatus.DECLINED]: D.DECLINED,
  }[booking.status] ?? D.PENDING;
  return tournamentDays.map(({ date, startTime, mustFinishBy, startsAt, endsAt }) => ({
    date,
    startTime,
    mustFinishBy,
    startsAt,
    endsAt,
    status,
    ...(booking.decidedAt && status !== D.PENDING && { decidedAt: booking.decidedAt }),
    ...(booking.declineReason && status === D.DECLINED && { declineReason: booking.declineReason }),
  }));
}

// A booking with new days: its summary status and hire follow them.
export function withDays(booking: TournamentPitch, days: TournamentPitchDay[], now: Date): TournamentPitch {
  const status = bookingStatus(days);
  return {
    ...booking,
    days,
    status,
    hireTotal: hireTotalOf(booking.hirePerHour, days.filter(isHeld)),
    ...(status !== TournamentPitchStatus.PENDING && { decidedAt: now }),
  };
}

// The tournament's days and first start / last finish from its bookings'
// held days (all asked days when none is held, e.g. a draft whose only
// pitch was declined, so it still shows its dates).
export function tournamentTimes(pitches: Array<Pick<TournamentPitch, 'days'>>): { days: TournamentDay[]; startsAt: Date; endsAt: Date } {
  const asked = pitches.flatMap((p) => p.days ?? []);
  const held = asked.filter(isHeld);
  const days = deriveDays(held.length ? held : asked);
  return {
    days,
    startsAt: days[0].startsAt,
    endsAt: days.reduce((latest, d) => (d.endsAt > latest ? d.endsAt : latest), days[0].endsAt),
  };
}
