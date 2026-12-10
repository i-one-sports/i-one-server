import { FormatInput } from '../schedule/estimate';
import { buildFixtures, SeededTeam } from './fixtures';
import { schedule, ScheduleDoesNotFit, SchedulePitch } from './scheduler';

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
