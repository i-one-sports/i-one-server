import { Types } from 'mongoose';
import { MATCH_STATUS, TournamentMatch } from '@app/common';

// Pure: where postponed matches go on their new day, and whether that's
// allowed. No database access (TournamentPostponeService loads and writes).
//
// Each moved match keeps its pitch. Per pitch, the moved matches keep their
// current order and each takes the earliest free slot (match length plus the
// changeover) from the new day's first kick-off, skipping the slots of
// matches already on that pitch. Refused (nothing moves) when a match would
// end after the day's finish, start before a match feeding it has ended
// (both ways: a semi-final moved after its final, or a group game moved after
// the knockout it feeds), or put a team in two matches at once.

export type PlanMatch = Pick<
  TournamentMatch,
  '_id' | 'label' | 'bookingId' | 'slotStart' | 'slotEnd' | 'status' | 'teamOne' | 'teamTwo' | 'teamOneFrom' | 'teamTwoFrom' | 'groupKey'
>;

// One pitch's playing window on the new day, and where its first moved match may start.
export interface PostponeWindow {
  firstKickOff: Date;
  endsAt: Date;
}

export interface PostponeInput {
  all: PlanMatch[]; // every match of the tournament
  moving: PlanMatch[]; // the ones being postponed (all SCHEDULED)
  windows: Map<string, PostponeWindow>; // by bookingId
  matchLengthMin: number;
  changeoverMin: number;
  now: Date;
}

export interface Slot {
  start: Date;
  end: Date;
}

export class PostponeRefused extends Error {
  constructor(
    message: string,
    readonly code: 'RESCHEDULE_TOO_LATE' | 'RESCHEDULE_CLASH' | 'RESCHEDULE_TEAM_CLASH' | 'RESCHEDULE_IN_PAST',
  ) {
    super(message);
  }
}

const MIN = 60_000;
const key = (id: Types.ObjectId | string) => id.toString();
const ms = (d: Date) => new Date(d).getTime();

// New slot per moved match id.
export function postponePlan(input: PostponeInput): Map<string, Slot> {
  const { all, moving, windows, now } = input;
  const lengthMs = input.matchLengthMin * MIN;
  const changeMs = input.changeoverMin * MIN;
  const movingIds = new Set(moving.map((m) => key(m._id)));
  const placed = new Map<string, Slot>();

  const byPitch = new Map<string, PlanMatch[]>();
  for (const m of moving) byPitch.set(key(m.bookingId), [...(byPitch.get(key(m.bookingId)) ?? []), m]);

  for (const [bookingId, matches] of byPitch) {
    const window = windows.get(bookingId);
    if (!window) throw new Error(`No window for pitch ${bookingId}`);
    if (ms(window.firstKickOff) <= now.getTime()) throw new PostponeRefused('The new kick-off has already passed — pick a later time', 'RESCHEDULE_IN_PAST');
    // Matches staying on this pitch, as [start, end + changeover).
    const taken = all
      .filter((m) => key(m.bookingId) === bookingId && !movingIds.has(key(m._id)))
      .map((m) => ({ start: ms(m.slotStart), end: ms(m.slotEnd) + changeMs }));
    let cursor = ms(window.firstKickOff);
    const ordered = [...matches].sort((a, b) => ms(a.slotStart) - ms(b.slotStart));
    for (const m of ordered) {
      // Jump past any match already in the way.
      const inTheWay = () => taken.find((s) => s.start < cursor + lengthMs + changeMs && cursor < s.end);
      for (let clash = inTheWay(); clash; clash = inTheWay()) cursor = clash.end;
      const slot = { start: new Date(cursor), end: new Date(cursor + lengthMs) };
      if (slot.end.getTime() > ms(window.endsAt)) {
        throw new PostponeRefused(`${m.label} would end after the day's finish time — start earlier, or move fewer matches`, 'RESCHEDULE_TOO_LATE');
      }
      placed.set(key(m._id), slot);
      taken.push({ start: cursor, end: cursor + lengthMs + changeMs });
      cursor += lengthMs + changeMs;
    }
  }

  const timeOf = (m: PlanMatch): Slot => placed.get(key(m._id)) ?? { start: new Date(m.slotStart), end: new Date(m.slotEnd) };
  const live = all.filter((m) => m.status !== MATCH_STATUS.FINISHED);

  // Nothing may start before what feeds it has ended (plus the changeover).
  // Only pairs touching a moved match are checked; a finished feeder is done.
  for (const m of live) {
    for (const source of [m.teamOneFrom, m.teamTwoFrom]) {
      const feeders = source?.match
        ? all.filter((x) => x._id.equals(source.match!))
        : source?.groupKey
          ? all.filter((x) => x.groupKey === source.groupKey)
          : [];
      for (const feeder of feeders) {
        if (feeder.status === MATCH_STATUS.FINISHED) continue;
        if (!movingIds.has(key(m._id)) && !movingIds.has(key(feeder._id))) continue;
        if (ms(timeOf(feeder).end) + changeMs > ms(timeOf(m).start)) {
          const moveToo = movingIds.has(key(m._id)) ? feeder.label : m.label;
          throw new PostponeRefused(`${m.label} would start before ${feeder.label} ends — move ${moveToo} too`, 'RESCHEDULE_CLASH');
        }
      }
    }
  }

  // A team can't play two matches at once (other pitches included).
  for (const m of moving) {
    const mine = timeOf(m);
    const teams = [m.teamOne, m.teamTwo].filter((t): t is Types.ObjectId => !!t);
    const clash = live.find(
      (x) =>
        !x._id.equals(m._id) &&
        [x.teamOne, x.teamTwo].some((t) => t && teams.some((team) => team.equals(t))) &&
        ms(timeOf(x).start) < ms(mine.end) &&
        ms(mine.start) < ms(timeOf(x).end),
    );
    if (clash) throw new PostponeRefused(`${m.label} would overlap ${clash.label} for the same team`, 'RESCHEDULE_TEAM_CLASH');
  }
  return placed;
}
