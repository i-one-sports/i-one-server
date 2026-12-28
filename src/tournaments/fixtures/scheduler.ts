import { FixtureSpec, Side } from './fixtures';

// Pure: puts every fixture on a pitch at a time.
//
// Each pitch plays on its own days (a booking may skip a day another pitch
// plays, or start later after the owner suggested other hours). Each of its
// days is cut into slots from the day's start, one match length plus the
// changeover each, as many as fit before the finish. Fixtures are placed in
// play order (phase, then round, then order); each takes the earliest free
// slot (ties: pitches in the order given) that
//   - starts at least one slot after every match it depends on (a semi-final
//     after both its quarter-finals; a knockout fed by a group after all of
//     that group's matches), and
//   - preferably leaves each team a slot of rest after its previous match.
// Rest is tried for the whole schedule first; if that can't fit everything in
// the days booked, the schedule is made again without it (a tighter day
// beats a match that doesn't fit).

export interface ScheduleDay {
  startsAt: Date;
  minutes: number;
}

export interface SchedulePitch {
  bookingId: string;
  days?: ScheduleDay[]; // this pitch's own days; defaults to ScheduleInput.days
}

export interface ScheduleInput {
  fixtures: FixtureSpec[];
  pitches: SchedulePitch[];
  days?: ScheduleDay[]; // for pitches that don't list their own
  matchLengthMin: number;
  changeoverMin: number;
}

export interface Placement {
  bookingId: string;
  slotStart: Date;
  slotEnd: Date;
}

export class ScheduleDoesNotFit extends Error {}

const MIN = 60_000;

interface Slot {
  start: number; // ms
  pitch: number; // index into input.pitches, for ties
  bookingId: string;
}

export function schedule(input: ScheduleInput): Map<string, Placement> {
  const slots = slotsOf(input);
  try {
    return place(input, slots, true);
  } catch (error) {
    if (!(error instanceof ScheduleDoesNotFit)) throw error;
    return place(input, slots, false);
  }
}

// Every slot of every pitch, earliest first.
function slotsOf(input: ScheduleInput): Slot[] {
  const slotMs = (input.matchLengthMin + input.changeoverMin) * MIN;
  const slots: Slot[] = [];
  input.pitches.forEach((p, pitch) => {
    for (const day of p.days ?? input.days ?? []) {
      const count = Math.floor((day.minutes * MIN) / slotMs);
      for (let k = 0; k < count; k++) slots.push({ start: day.startsAt.getTime() + k * slotMs, pitch, bookingId: p.bookingId });
    }
  });
  return slots.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
}

// First index whose slot starts at or after `at`.
function firstFrom(slots: Slot[], at: number): number {
  let lo = 0;
  let hi = slots.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (slots[mid].start < at) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function place(input: ScheduleInput, slots: Slot[], rest: boolean): Map<string, Placement> {
  const slotMs = (input.matchLengthMin + input.changeoverMin) * MIN;
  const used = new Array<boolean>(slots.length).fill(false);

  const ordered = [...input.fixtures].sort((a, b) => a.phase - b.phase || a.round - b.round || a.order - b.order);
  const placed = new Map<string, Placement>();
  const lastStartOfTeam = new Map<string, number>();
  const lastStartOfGroup = new Map<string, number>();
  // A group's last match is only known once all its matches are placed; group
  // matches are always in earlier phases than the knockout they feed.
  const startOfSide = (side: Side): { after: number; teams: string[] } => {
    if (side.kind === 'team') return { after: -Infinity, teams: [side.team.id] };
    if (side.kind === 'match') {
      const feeder = placed.get(side.key);
      if (!feeder) throw new Error(`Fixture ${side.key} must be placed before what it feeds`);
      return { after: feeder.slotStart.getTime(), teams: [`winner:${side.key}`] };
    }
    const last = lastStartOfGroup.get(side.groupKey);
    if (last === undefined) throw new Error(`Group ${side.groupKey} must be placed before the knockout`);
    return { after: last, teams: [] };
  };

  for (const f of ordered) {
    const one = startOfSide(f.teamOne);
    const two = startOfSide(f.teamTwo);
    const earliest = Math.max(one.after, two.after) + slotMs;
    const teams = [...one.teams, ...two.teams];
    // A match's winner "plays" in its slot, for the next match's rest.
    const rested = (start: number) =>
      teams.every((t) => {
        const last = lastStartOfTeam.get(t) ?? (t.startsWith('winner:') ? placed.get(t.slice(7))?.slotStart.getTime() : undefined);
        return last === undefined || start >= last + 2 * slotMs;
      });

    let chosen = -1;
    for (const needRest of rest ? [true, false] : [false]) {
      for (let i = firstFrom(slots, earliest); i < slots.length; i++) {
        if (used[i] || (needRest && !rested(slots[i].start))) continue;
        chosen = i;
        break;
      }
      if (chosen >= 0) break;
    }
    if (chosen < 0) {
      throw new ScheduleDoesNotFit(
        `${f.label} doesn't fit in the days and pitches booked — add a pitch, a day, or more time`,
      );
    }

    used[chosen] = true;
    const { start, bookingId } = slots[chosen];
    placed.set(f.key, { bookingId, slotStart: new Date(start), slotEnd: new Date(start + input.matchLengthMin * MIN) });
    for (const side of [f.teamOne, f.teamTwo]) {
      if (side.kind === 'team') lastStartOfTeam.set(side.team.id, start);
    }
    if (f.groupKey) lastStartOfGroup.set(f.groupKey, Math.max(lastStartOfGroup.get(f.groupKey) ?? -Infinity, start));
  }
  return placed;
}
