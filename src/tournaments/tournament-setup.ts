import { TournamentFeeMode, TournamentPrizeType } from '@app/common';
import { DayInput, DayWindow, toWindows } from './schedule/days';
import { FormatInput, formatProblem } from './schedule/estimate';

// Rules for a tournament's settings, shared by create, edit and submit. Pure:
// the caller passes `now`. Each returns the first problem as a message the
// organiser can act on, or null.

// Kobo. Smallest team fee for a paid tournament (₦100).
export const MIN_TEAM_FEE = 10_000;
// Entries must close at least this long before the first day starts.
export const CLOSE_BEFORE_START_MS = 2 * 60 * 60 * 1000;
// Distinct playing dates across all pitches.
export const MAX_DAYS = 14;

export interface PrizeInput {
  type: TournamentPrizeType;
  places?: Array<{ place: number; amount: number }>;
  description?: string;
}

export interface SetupInput extends FormatInput {
  squadSize?: number;
  playersPerSide: number;
  matchLengthMin: number;
  changeoverMin: number;
  // The days asked at each pitch (one list per pitch).
  pitchDays: DayInput[][];
  entry: { mode: TournamentFeeMode; amount: number; closesAt: Date };
  prize: PrizeInput;
}

export function prizeProblem(prize: PrizeInput): string | null {
  const places = prize.places ?? [];
  const sorted = [...places].sort((a, b) => a.place - b.place);
  switch (prize.type) {
    case TournamentPrizeType.WINNER_TAKES_ALL:
      return places.length === 1 && places[0].place === 1 ? null : 'Winner takes all needs exactly a 1st-place amount';
    case TournamentPrizeType.TOP_THREE:
      if (sorted.map((p) => p.place).join() !== '1,2,3') return 'Top three needs a 1st, 2nd and 3rd place amount';
      return sorted[0].amount >= sorted[1].amount && sorted[1].amount >= sorted[2].amount
        ? null
        : 'Prizes must not go up from 1st to 3rd';
    case TournamentPrizeType.OTHER:
      if (places.length) return 'Other prizes are described, not given amounts';
      return prize.description?.trim() ? null : 'Describe the prize (e.g. "Trophy and medals")';
  }
}

// Throws nothing: bad days come back as a message.
export function windowsOrProblem(days: DayInput[]): { windows: DayWindow[] } | { problem: string } {
  try {
    return { windows: toWindows(days) };
  } catch (error) {
    return { problem: error instanceof Error ? error.message : 'Invalid days' };
  }
}

export function setupProblem(input: SetupInput): string | null {
  const format = formatProblem(input);
  if (format) return format;
  if (input.squadSize !== undefined && input.squadSize < input.playersPerSide) return 'Squad size must be at least the number of players per side';

  if (!input.pitchDays.length) return 'Pick at least one pitch';
  const slot = input.matchLengthMin + input.changeoverMin;
  let first: DayWindow | null = null;
  const dates = new Set<string>();
  for (const pitchDays of input.pitchDays) {
    const days = windowsOrProblem(pitchDays);
    if ('problem' in days) return days.problem;
    if (!days.windows.length) return 'Pick at least one day at each pitch';
    const short = days.windows.find((w) => w.minutes < slot);
    if (short) return `${short.date} is shorter than one match slot (${slot} min)`;
    for (const w of days.windows) dates.add(w.date);
    if (!first || days.windows[0].startsAt < first.startsAt) first = days.windows[0];
  }
  if (dates.size > MAX_DAYS) return `A tournament can run on at most ${MAX_DAYS} days`;

  const { mode, amount, closesAt } = input.entry;
  if (mode === TournamentFeeMode.FREE && amount !== 0) return 'A free tournament has no entry fee';
  if (mode === TournamentFeeMode.PER_TEAM && amount < MIN_TEAM_FEE) return 'The team fee must be at least ₦100';
  if (closesAt.getTime() > first!.startsAt.getTime() - CLOSE_BEFORE_START_MS) {
    return 'Entries must close at least 2 hours before the first day starts';
  }

  return prizeProblem(input.prize);
}

// Checked at submit: the dates are still ahead.
export function timingProblem(windows: Array<Pick<DayWindow, 'startsAt'>>, closesAt: Date, now: Date): string | null {
  if (closesAt.getTime() <= now.getTime()) return 'The entry deadline has passed — pick a later one';
  if (windows[0].startsAt.getTime() <= now.getTime()) return 'The first day has already started';
  return null;
}
