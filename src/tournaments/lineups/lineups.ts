import { Types } from 'mongoose';
import { Lineup, LineupSource } from '@app/common';

// Pure rules for team sheets: the deadline, checking a sheet, filling a
// missing one, and which captain reminder is due. No database here.

export type Side = 'teamOne' | 'teamTwo';
export const SIDES: Side[] = ['teamOne', 'teamTwo'];

// A team sheet is due this long before kick-off (slotStart).
export const LINEUP_DUE_BEFORE_MS = 30 * 60 * 1000;

const HOUR = 60 * 60 * 1000;

export const lineupDueAt = (slotStart: Date): Date => new Date(new Date(slotStart).getTime() - LINEUP_DUE_BEFORE_MS);

export type LineupStatus = 'MISSING' | 'IN' | 'FINAL';
export const lineupStatus = (lineup: Lineup | undefined): LineupStatus => (!lineup ? 'MISSING' : lineup.lockedAt ? 'FINAL' : 'IN');

const has = (list: Types.ObjectId[], id: Types.ObjectId) => list.some((x) => x.equals(id));

// Why a sheet is refused (null = fine): exactly playersPerSide starters, zero
// or more subs, everyone from the squad, nobody twice.
export function sheetProblem(
  starters: Types.ObjectId[],
  subs: Types.ObjectId[],
  squad: Types.ObjectId[],
  playersPerSide: number,
): { code: string; message: string } | null {
  const all = [...starters, ...subs];
  if (all.some((id, i) => all.findIndex((x) => x.equals(id)) !== i)) {
    return { code: 'DUPLICATE_PLAYER', message: 'A player can only be listed once' };
  }
  if (starters.length !== playersPerSide) {
    return { code: 'WRONG_STARTER_COUNT', message: `Pick exactly ${playersPerSide} starters` };
  }
  if (all.some((id) => !has(squad, id))) {
    return { code: 'NOT_IN_SQUAD', message: 'Everyone on the team sheet must be in the squad' };
  }
  return null;
}

// Squad order for the first-match fallback: the captain first, then the
// order players were added.
export const squadOrder = (squad: Types.ObjectId[], captain: Types.ObjectId): Types.ObjectId[] =>
  has(squad, captain) ? [captain, ...squad.filter((p) => !p.equals(captain))] : [...squad];

// A missed deadline. With an earlier sheet: the same players (those still in
// the squad), starters topped up from its subs then squad order. Without
// one: the first playersPerSide in squad order start, the rest are subs.
export function autoFill(
  squad: Types.ObjectId[],
  captain: Types.ObjectId,
  playersPerSide: number,
  last: Pick<Lineup, 'starters' | 'subs'> | null,
): { starters: Types.ObjectId[]; subs: Types.ObjectId[]; source: LineupSource } {
  const order = squadOrder(squad, captain);
  if (!last) {
    return { starters: order.slice(0, playersPerSide), subs: order.slice(playersPerSide), source: LineupSource.AUTO_SQUAD };
  }
  const inSquad = (list: Types.ObjectId[]) => list.filter((p) => has(squad, p));
  const starters = inSquad(last.starters).slice(0, playersPerSide);
  for (const p of [...inSquad(last.subs), ...order]) {
    if (starters.length >= playersPerSide) break;
    if (!has(starters, p)) starters.push(p);
  }
  const subs = inSquad(last.subs).filter((p) => !has(starters, p));
  return { starters, subs, source: LineupSource.AUTO_LAST };
}

// Captain reminders while no sheet is in. One "current" reminder per window,
// each sent once (the dedupe key): the latest window reached wins, so a
// schedule published late doesn't send stale ones.
//   published (days ahead) → day (24 h before) → two-hours → last-call (45 min, "15 minutes left")
export type ReminderKind = 'published' | 'day' | 'two-hours' | 'last-call';

export function reminderDue(now: Date, slotStart: Date): ReminderKind | null {
  const kickOff = new Date(slotStart).getTime();
  const t = now.getTime();
  if (t >= kickOff - LINEUP_DUE_BEFORE_MS) return null; // locked
  if (t >= kickOff - 45 * 60 * 1000) return 'last-call';
  if (t >= kickOff - 2 * HOUR) return 'two-hours';
  if (t >= kickOff - 24 * HOUR) return 'day';
  return 'published';
}
