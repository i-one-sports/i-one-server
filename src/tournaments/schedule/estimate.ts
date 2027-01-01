import { TournamentFormat } from '@app/common';
import { DayWindow } from './days';

// How many pitches a tournament needs to finish inside its day windows.
// Pure: no database, no clock — used live while the organiser fills in the
// create form (POST /tournaments/estimate) and again at submit.
//
//   slot        = match length + changeover
//   waves(p)    = Σ over rounds of ceil(matches in round / p)
//   a day holds floor(window minutes / slot) waves; rounds fill the days in
//   order, and a round may carry over into the next day
//   minPitches  = smallest p whose waves fit in the days
//
// Rest between a team's matches isn't modelled (the scheduler adds it where
// it can), so the answer is "at least".

export interface FormatInput {
  format: TournamentFormat;
  teamCount: number;
  groups?: { count: number; advancePerGroup: number };
  thirdPlaceMatch?: boolean;
}

export interface EstimateInput extends FormatInput {
  matchLengthMin: number;
  changeoverMin: number;
  days: DayWindow[];
  pitchCount?: number; // pitches the organiser picked, if any yet
}

export interface DayPlan {
  date: string;
  matches: number;
  finishAt: Date | null; // null when nothing is played that day
}

export interface PitchOption {
  pitches: number;
  fits: boolean;
  days: DayPlan[];
  // When it doesn't fit: when the last day would end if play ran over.
  finishAt: Date | null;
}

export interface Estimate {
  totalMatches: number;
  slotMin: number;
  rounds: number[]; // matches per round, in play order
  minPitches: number | null; // null: no option up to the cap fits
  options: PitchOption[];
}

const MIN_OPTIONS = 8;
const MAX_OPTIONS = 16;

const nextPowerOfTwo = (n: number) => 2 ** Math.ceil(Math.log2(n));

// Single elimination with byes for the top seeds: only the teams that don't
// get a bye play in round one. 8 → [4,2,1]; 6 → [2,2,1]; 5 → [1,2,1].
export function knockoutRounds(teams: number, thirdPlaceMatch = false): number[] {
  if (teams < 2) return [];
  const bracket = nextPowerOfTwo(teams);
  const rounds: number[] = [teams - bracket / 2];
  for (let size = bracket / 2; size >= 2; size /= 2) rounds.push(size / 2);
  if (thirdPlaceMatch && teams >= 4) rounds[rounds.length - 1] += 1;
  return rounds;
}

// Single round robin by the circle method; an odd count adds a bye each round.
export function leagueRounds(teams: number): number[] {
  if (teams < 2) return [];
  const slots = teams % 2 === 0 ? teams : teams + 1;
  return Array.from({ length: slots - 1 }, () => Math.floor(teams / 2));
}

// As even as possible: 10 teams in 3 groups → [4, 3, 3].
export function groupSizes(teams: number, groups: number): number[] {
  const base = Math.floor(teams / groups);
  const extra = teams % groups;
  return Array.from({ length: groups }, (_, i) => base + (i < extra ? 1 : 0));
}

// Top 2 from an even number of groups: groups play in twos, both ways
// (A1 v B2 and A2 v B1, C1 v D2 and C2 v D1 …). Odd counts can't be created
// any more; a tournament made before that keeps the bracket cross. 2 groups
// already play that way in the bracket (A1 v B2, B1 v A2 are the semis).
export const pairsGroups = (groups: { count: number; advancePerGroup: number }) =>
  groups.advancePerGroup === 2 && groups.count >= 4 && groups.count % 2 === 0;

export function roundsFor(input: FormatInput): number[] {
  switch (input.format) {
    case TournamentFormat.KNOCKOUT:
      return knockoutRounds(input.teamCount, input.thirdPlaceMatch);
    case TournamentFormat.LEAGUE:
      return leagueRounds(input.teamCount);
    case TournamentFormat.GROUPS_KNOCKOUT: {
      const groups = input.groups!;
      // Groups play their rounds at the same time.
      const perGroup = groupSizes(input.teamCount, groups.count).map(leagueRounds);
      const groupRounds = Math.max(...perGroup.map((r) => r.length));
      const stage = Array.from({ length: groupRounds }, (_, i) =>
        perGroup.reduce((sum, rounds) => sum + (rounds[i] ?? 0), 0),
      );
      const knockout = pairsGroups(groups)
        ? [groups.count, ...knockoutRounds(groups.count, input.thirdPlaceMatch)]
        : knockoutRounds(groups.count * groups.advancePerGroup, input.thirdPlaceMatch);
      return [...stage, ...knockout];
    }
  }
}

// Format rules shared by the estimate and create/update. Returns the first
// problem, or null.
export function formatProblem(input: FormatInput): string | null {
  const { format, teamCount, groups } = input;
  if (!Number.isInteger(teamCount) || teamCount < 2 || teamCount > 32) return 'teamCount must be between 2 and 32';
  if (format === TournamentFormat.LEAGUE && teamCount < 3) return 'A league needs at least 3 teams';
  if (format !== TournamentFormat.GROUPS_KNOCKOUT) {
    return groups ? 'groups only applies to the Groups + Knockout format' : null;
  }
  if (!groups) return 'Groups + Knockout needs groups.count and groups.advancePerGroup';
  if (groups.count % 2 !== 0) return 'Pick an even number of groups (2, 4, 6 or 8): in the knockout, groups play each other in twos';
  const sizes = groupSizes(teamCount, groups.count);
  if (Math.min(...sizes) < 3 || Math.max(...sizes) > 6) {
    return `${teamCount} teams in ${groups.count} groups gives groups of ${Math.min(...sizes)}–${Math.max(...sizes)}; groups must have 3–6 teams`;
  }
  if (groups.advancePerGroup >= Math.min(...sizes)) return 'advancePerGroup must be less than the smallest group';
  if (groups.count * groups.advancePerGroup < 2) return 'At least 2 teams must reach the knockout stage';
  return null;
}

// A wave is one slot of simultaneous matches; waves never mix rounds, and
// fill the days in order. A round of m matches on p pitches is floor(m/p)
// full waves plus one partial wave, so this counts instead of listing every
// wave: O(rounds + days) per option, no per-wave allocation. It runs on every
// keystroke of the create form, so it must stay cheap (worst case: a 32-team
// league on 1 pitch is 496 waves).
function plan(rounds: number[], pitches: number, slotMin: number, days: DayWindow[]): PitchOption {
  const capacity = days.map((d) => Math.floor(d.minutes / slotMin));
  const waves = new Array<number>(days.length).fill(0);
  const matches = new Array<number>(days.length).fill(0);
  let day = 0;
  let room = capacity[0] ?? 0; // waves still free on `day`
  let overflow = 0; // waves that didn't fit in any day

  const place = (count: number, size: number) => {
    while (count > 0) {
      while (room === 0 && day < days.length - 1) room = capacity[++day];
      if (room === 0) {
        overflow += count;
        return;
      }
      const n = Math.min(count, room);
      waves[day] += n;
      matches[day] += n * size;
      room -= n;
      count -= n;
    }
  };
  for (const m of rounds) {
    place(Math.floor(m / pitches), pitches);
    if (m % pitches) place(1, m % pitches);
  }

  const at = (i: number, slots: number) => new Date(days[i].startsAt.getTime() + slots * slotMin * 60_000);
  const dayPlans: DayPlan[] = days.map((d, i) => ({
    date: d.date,
    matches: matches[i],
    finishAt: waves[i] ? at(i, waves[i]) : null,
  }));

  const fits = overflow === 0;
  const last = days.length - 1;
  let finishAt: Date | null = null;
  if (fits) {
    for (let i = last; i >= 0 && !finishAt; i--) finishAt = dayPlans[i].finishAt;
  } else if (last >= 0) {
    // Doesn't fit: when the last day would end if the rest ran over on it.
    finishAt = at(last, waves[last] + overflow);
  }
  return { pitches, fits, days: dayPlans, finishAt };
}

export function estimate(input: EstimateInput): Estimate {
  const slotMin = input.matchLengthMin + input.changeoverMin;
  const rounds = roundsFor(input);
  const cap = Math.min(MAX_OPTIONS, Math.max(MIN_OPTIONS, input.pitchCount ?? 0));
  const options = Array.from({ length: cap }, (_, i) => plan(rounds, i + 1, slotMin, input.days));
  return {
    totalMatches: rounds.reduce((a, b) => a + b, 0),
    slotMin,
    rounds,
    minPitches: options.find((o) => o.fits)?.pitches ?? null,
    options,
  };
}
