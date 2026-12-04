import { lagosMidnight } from '@app/common/utils/lagos-time';

// A playing day as the organiser typed it, in Lagos wall-clock time.
export interface DayInput {
  date: string; // YYYY-MM-DD
  startTime: string; // HH:mm
  mustFinishBy: string; // HH:mm — at or before startTime means past midnight
}

export interface DayWindow extends DayInput {
  startsAt: Date;
  endsAt: Date;
  minutes: number;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAY_MS = 24 * 60 * 60 * 1000;

// Lagos midnight per date, remembered: lagosMidnight uses Intl and costs
// ~0.1 ms, and the create form re-sends the same handful of upcoming dates on
// every change. Still derived from the time zone (never a hard-coded +1 h);
// cleared when it gets big so it can't grow without limit.
const MIDNIGHT_CACHE_LIMIT = 5_000;
const midnights = new Map<string, number>();
function midnightOf(key: string, year: number, month: number, day: number): number {
  let ms = midnights.get(key);
  if (ms === undefined) {
    ms = lagosMidnight(year, month, day).getTime();
    if (midnights.size >= MIDNIGHT_CACHE_LIMIT) midnights.clear();
    midnights.set(key, ms);
  }
  return ms;
}

export function parseClock(value: string): number | null {
  const match = TIME.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

// Turns one typed day into instants. Throws on malformed input; DTOs validate
// the format first, so this only fires on impossible dates (e.g. 2026-02-30).
export function toWindow(day: DayInput): DayWindow {
  const date = DATE.exec(day.date);
  const start = parseClock(day.startTime);
  const finish = parseClock(day.mustFinishBy);
  if (!date || start === null || finish === null) {
    throw new Error(`Invalid day ${day.date} ${day.startTime}–${day.mustFinishBy}`);
  }
  const [year, month, dayOfMonth] = [Number(date[1]), Number(date[2]), Number(date[3])];
  const check = new Date(Date.UTC(year, month - 1, dayOfMonth));
  if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== dayOfMonth) {
    throw new Error(`Invalid date ${day.date}`);
  }
  const midnight = midnightOf(day.date, year, month, dayOfMonth);

  const startsAt = new Date(midnight + start * 60_000);
  // Same time or earlier = the window runs past midnight (pitches can open 23:00–05:00).
  const finishOffset = finish > start ? finish * 60_000 : finish * 60_000 + DAY_MS;
  const endsAt = new Date(midnight + finishOffset);
  return { ...day, startsAt, endsAt, minutes: Math.round((endsAt.getTime() - startsAt.getTime()) / 60_000) };
}

// Sorted by start; rejects duplicate dates and overlapping windows.
export function toWindows(days: DayInput[]): DayWindow[] {
  const windows = days.map(toWindow).sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  for (let i = 1; i < windows.length; i++) {
    if (windows[i].date === windows[i - 1].date) throw new Error(`${windows[i].date} is listed twice`);
    if (windows[i].startsAt < windows[i - 1].endsAt) {
      throw new Error(`${windows[i - 1].date} runs into ${windows[i].date}`);
    }
  }
  return windows;
}
