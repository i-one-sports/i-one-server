import { lagosMidnight, lagosParts } from '@app/common/utils/lagos-time';

export interface OpeningHours {
  openingHour?: string | null;
  closingHour?: string | null;
}

function minutesOf(time?: string | null): number | null {
  const match = time ? /^(\d{2}):(\d{2})$/.exec(time) : null;
  if (!match) return null;
  const [hours, minutes] = [Number(match[1]), Number(match[2])];
  return hours <= 23 && minutes <= 59 ? hours * 60 + minutes : null;
}

// Opening hours are Lagos wall-clock times (never the server's timezone —
// UTC in production). A pitch's daily window opens at openingHour and runs
// to closingHour, rolling into the next day when closing is earlier than
// opening (23:00–05:00 is open overnight). Same opening and closing time
// means open 24 hours; missing hours mean no restriction. A booking must fit
// inside one window: the one that opened on its start day, or the one that
// opened the day before (a 02:00 game is part of the previous night's
// 23:00–05:00 window). Shared by sessions and tournament pitch bookings.
export function withinOpeningHours(hours: OpeningHours | null | undefined, start: Date, stop: Date): boolean {
  const opening = minutesOf(hours?.openingHour);
  const closing = minutesOf(hours?.closingHour);
  if (opening === null || closing === null || opening === closing) return true;

  const windowMinutes = closing > opening ? closing - opening : closing + 24 * 60 - opening;
  const { year, month, day } = lagosParts(start);
  return [0, -1].some((dayOffset) => {
    const windowOpen = lagosMidnight(year, month, day + dayOffset).getTime() + opening * 60_000;
    return start.getTime() >= windowOpen && stop.getTime() <= windowOpen + windowMinutes * 60_000;
  });
}
