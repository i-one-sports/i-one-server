import { FixtureSpec, Side } from './fixtures';

// Pure: puts every fixture on a pitch at a time.
//
// Time is cut into waves: each day from its start, one match length plus the
// changeover per wave, as many as fit before the day's finish time. A wave
// has one slot per pitch. Fixtures are placed in play order (phase, then
// round, then order); each takes the earliest free slot that
//   - is in a later wave than every match it depends on (a semi-final after
//     both its quarter-finals; a knockout fed by a group after all of that
//     group's matches), and
//   - preferably leaves each team a wave of rest after its previous match.
// Rest is tried for the whole schedule first; if that can't fit everything in
// the days booked, the schedule is made again without it (a tighter day
// beats a match that doesn't fit).

export interface SchedulePitch {
  bookingId: string;
}

export interface ScheduleDay {
  startsAt: Date;
  minutes: number;
}

export interface ScheduleInput {
  fixtures: FixtureSpec[];
  pitches: SchedulePitch[];
  days: ScheduleDay[];
  matchLengthMin: number;
  changeoverMin: number;
}

export interface Placement {
  bookingId: string;
  slotStart: Date;
  slotEnd: Date;
  wave: number; // 0-based across all days
}

export class ScheduleDoesNotFit extends Error {}

const MIN = 60_000;

export function schedule(input: ScheduleInput): Map<string, Placement> {
  try {
    return place(input, true);
  } catch (error) {
    if (!(error instanceof ScheduleDoesNotFit)) throw error;
    return place(input, false);
  }
}

function place(input: ScheduleInput, rest: boolean): Map<string, Placement> {
  const slotMin = input.matchLengthMin + input.changeoverMin;
  const waves: Date[] = [];
  for (const day of input.days) {
    const count = Math.floor(day.minutes / slotMin);
    for (let w = 0; w < count; w++) waves.push(new Date(day.startsAt.getTime() + w * slotMin * MIN));
  }
  const used: Array<Set<string>> = waves.map(() => new Set()); // bookingIds taken per wave

  const ordered = [...input.fixtures].sort((a, b) => a.phase - b.phase || a.round - b.round || a.order - b.order);
  const placed = new Map<string, Placement>();
  const lastWaveOfTeam = new Map<string, number>();
  const lastWaveOfGroup = new Map<string, number>();
  // A group's last wave is only known once all its matches are placed; group
  // matches are always in earlier phases than the knockout they feed.
  const waveOfSide = (side: Side): { after: number; teams: string[] } => {
    if (side.kind === 'team') return { after: -1, teams: [side.team.id] };
    if (side.kind === 'match') {
      const feeder = placed.get(side.key);
      if (!feeder) throw new Error(`Fixture ${side.key} must be placed before what it feeds`);
      return { after: feeder.wave, teams: [`winner:${side.key}`] };
    }
    const last = lastWaveOfGroup.get(side.groupKey);
    if (last === undefined) throw new Error(`Group ${side.groupKey} must be placed before the knockout`);
    return { after: last, teams: [] };
  };

  for (const f of ordered) {
    const one = waveOfSide(f.teamOne);
    const two = waveOfSide(f.teamTwo);
    const earliest = Math.max(one.after, two.after) + 1;
    const teams = [...one.teams, ...two.teams];
    // A match's winner "plays" in its wave, for the next match's rest.
    const restedFrom = (w: number) =>
      teams.every((t) => {
        const last = lastWaveOfTeam.get(t) ?? (t.startsWith('winner:') ? placed.get(t.slice(7))?.wave : undefined);
        return last === undefined || w > last + 1;
      });

    let chosen: { wave: number; bookingId: string } | null = null;
    for (const needRest of rest ? [true, false] : [false]) {
      for (let w = earliest; w < waves.length && !chosen; w++) {
        if (needRest && !restedFrom(w)) continue;
        const free = input.pitches.find((p) => !used[w].has(p.bookingId));
        if (free) chosen = { wave: w, bookingId: free.bookingId };
      }
      if (chosen) break;
    }
    if (!chosen) {
      throw new ScheduleDoesNotFit(
        `${f.label} doesn't fit in the days and pitches booked — add a pitch, a day, or more time`,
      );
    }

    used[chosen.wave].add(chosen.bookingId);
    const slotStart = waves[chosen.wave];
    placed.set(f.key, {
      bookingId: chosen.bookingId,
      slotStart,
      slotEnd: new Date(slotStart.getTime() + input.matchLengthMin * MIN),
      wave: chosen.wave,
    });
    for (const side of [f.teamOne, f.teamTwo]) {
      if (side.kind === 'team') lastWaveOfTeam.set(side.team.id, chosen.wave);
    }
    if (f.groupKey) lastWaveOfGroup.set(f.groupKey, Math.max(lastWaveOfGroup.get(f.groupKey) ?? -1, chosen.wave));
  }
  return placed;
}
