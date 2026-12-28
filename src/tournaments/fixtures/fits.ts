import { TournamentPitch, TournamentPitchDayStatus } from '@app/common';
import { FormatInput } from '../schedule/estimate';
import { BookingDay, HELD_DAY_STATUSES } from '../schedule/pitch-days';
import { buildFixtures, SeededTeam } from './fixtures';
import { schedule, ScheduleDay, ScheduleDoesNotFit, SchedulePitch } from './scheduler';

export interface FitInput extends FormatInput {
  matchLengthMin: number;
  changeoverMin: number;
}

// Would every match fit on these pitches and their own days? Dry-runs the
// real scheduler with placeholder teams (who plays whom doesn't change how
// many matches there are or what feeds what). A few milliseconds even for a
// 32-team league.
export function fitsOn(input: FitInput, pitches: SchedulePitch[]): boolean {
  const teams: SeededTeam[] = Array.from({ length: input.teamCount }, (_, i) => ({ id: `t${i + 1}`, seed: i + 1 }));
  const fixtures = buildFixtures({ format: input.format, teams, groups: input.groups, thirdPlaceMatch: input.thirdPlaceMatch });
  try {
    schedule({ fixtures, pitches, matchLengthMin: input.matchLengthMin, changeoverMin: input.changeoverMin });
    return true;
  } catch (error) {
    if (error instanceof ScheduleDoesNotFit) return false;
    throw error;
  }
}

export const fitShape = (t: Omit<FitInput, 'changeoverMin'> & { changeoverMin?: number }): FitInput => ({
  format: t.format,
  teamCount: t.teamCount,
  groups: t.groups,
  thirdPlaceMatch: t.thirdPlaceMatch,
  matchLengthMin: t.matchLengthMin,
  changeoverMin: t.changeoverMin ?? 10,
});

export const toScheduleDays = (days: Array<Pick<BookingDay, 'startsAt' | 'endsAt'>>): ScheduleDay[] =>
  days.map((d) => ({ startsAt: new Date(d.startsAt), minutes: (new Date(d.endsAt).getTime() - new Date(d.startsAt).getTime()) / 60_000 }));

// Each booking's days with one of these statuses (default: held), for the
// scheduler. Bookings with none are left out.
export function schedulePitches(
  pitches: Array<Pick<TournamentPitch, '_id' | 'days'>>,
  statuses: TournamentPitchDayStatus[] = HELD_DAY_STATUSES,
): SchedulePitch[] {
  return pitches
    .map((p) => ({ bookingId: p._id.toString(), days: toScheduleDays((p.days ?? []).filter((d) => statuses.includes(d.status))) }))
    .filter((p) => p.days.length);
}
