import type { FilterQuery } from 'mongoose';
import type { Session } from '@app/common';
// The enum straight from its file: guest views import this module, and the
// @app/common barrel would drag every schema in with it.
import { SESSION_STATUS } from '@app/common/types/common';

// Which sessions a list returns (`?when=`). Decided by the clock, not by
// `finished`/`status` alone: the lifecycle job only closes a session 30 min
// after its stopTime, and a list must drop it the moment it ends.
export enum SESSION_WHEN {
  UPCOMING = 'upcoming', // not kicked off yet — the only ones a player can join
  LIVE = 'live', // kicked off, not over
  PAST = 'past', // over: time is up, or completed / cancelled / refunded
  ALL = 'all',
}

// Where one session is right now, sent on list and detail responses as
// `phase` so the app never relies on the phone's clock. null for a draft
// that has no start time yet.
export type SessionPhase = 'upcoming' | 'live' | 'ended';

const CLOSED_STATUSES = [SESSION_STATUS.CANCELLED, SESSION_STATUS.REFUNDED, SESSION_STATUS.COMPLETED];

// Still open: not closed by status (sessions saved before `status` existed
// have none, which counts as open) and not marked finished.
const STILL_OPEN: FilterQuery<Session> = { status: { $nin: CLOSED_STATUSES }, finished: { $ne: true } };

export function sessionWhenFilter(when: SESSION_WHEN, now: Date): FilterQuery<Session> {
  switch (when) {
    case SESSION_WHEN.UPCOMING:
      return { ...STILL_OPEN, startTime: { $gt: now } };
    case SESSION_WHEN.LIVE:
      return { ...STILL_OPEN, startTime: { $lte: now }, stopTime: { $gt: now } };
    case SESSION_WHEN.PAST:
      return { $or: [{ status: { $in: CLOSED_STATUSES } }, { finished: true }, { stopTime: { $lte: now } }] };
    case SESSION_WHEN.ALL:
      return {};
  }
}

// Joining closes this long before kick-off: the session is "locked", the
// pot's price is split between whoever joined, and teams are made from them.
export const LOCK_BEFORE_KICKOFF_MS = 20 * 60 * 1000;

export function lockTime(startTime: Date | string): Date {
  return new Date(new Date(startTime).getTime() - LOCK_BEFORE_KICKOFF_MS);
}

// Locked: kick-off is 20 minutes away or less (or past). Drafts aren't.
// Each player's share of the pot once it locks: the price split between
// everyone in, rounded up to a whole naira so the pot is always covered.
// ₦40,000 ÷ 15 = ₦2,667 (kobo in, kobo out).
export function lockShare(targetKobo: number, players: number): number {
  return Math.ceil(targetKobo / Math.max(players, 1) / 100) * 100;
}

// Check-in ("I'm here") opens 30 min before kick-off and stays open until
// the session ends; a player checks in themselves only within 300 m of the
// pitch (the captain or a deputy can tick anyone).
export const CHECK_IN_OPENS_BEFORE_KICKOFF_MS = 30 * 60 * 1000;
export const CHECK_IN_RADIUS_M = 300;

export function checkInOpen(session: { startTime?: Date | string | null; stopTime?: Date | string | null }, now: Date): boolean {
  if (!session.startTime) return false;
  const opens = new Date(session.startTime).getTime() - CHECK_IN_OPENS_BEFORE_KICKOFF_MS;
  const closes = session.stopTime ? new Date(session.stopTime).getTime() : Infinity;
  return now.getTime() >= opens && now.getTime() < closes;
}

// Great-circle distance in metres between two [lng, lat] points.
export function distanceMeters([lng1, lat1]: [number, number], [lng2, lat2]: [number, number]): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const a =
    Math.sin(rad(lat2 - lat1) / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(a));
}

// Shown before paying and in the "your share" message (Session Testing,
// 15 Dec): a paid player who doesn't turn up doesn't play and isn't refunded.
export const NO_SHOW_POLICY =
  "If you don't turn up and check in, you don't play and your share isn't refunded.";

export function isLocked(session: { startTime?: Date | string | null }, now: Date): boolean {
  return !!session.startTime && now >= lockTime(session.startTime);
}

export type PhaseFields = {
  status?: SESSION_STATUS | string | null;
  finished?: boolean | null;
  startTime?: Date | string | null;
  stopTime?: Date | string | null;
};

const isClosed = (status: PhaseFields['status']): boolean =>
  CLOSED_STATUSES.some((closed) => closed === status);

export function sessionPhase(session: PhaseFields, now: Date): SessionPhase | null {
  if (isClosed(session.status) || session.finished === true) return 'ended';
  if (!session.startTime) return null;
  if (now < new Date(session.startTime)) return 'upcoming';
  if (session.stopTime && now < new Date(session.stopTime)) return 'live';
  return 'ended';
}

export function withPhase<T extends PhaseFields>(session: T, now: Date): T & { phase: SessionPhase | null } {
  return { ...session, phase: sessionPhase(session, now) };
}
