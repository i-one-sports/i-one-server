import { TournamentPitchDayStatus as D, TournamentPitchStatus as P } from '@app/common';
import { bookingStatus, deriveDays, hireTotalOf, isHeld, legacyBookingDays } from './pitch-days';
import { toWindow } from './days';

const day = (date: string, startTime: string, mustFinishBy: string, status = D.PENDING) => {
  const { startsAt, endsAt } = toWindow({ date, startTime, mustFinishBy });
  return { date, startTime, mustFinishBy, startsAt, endsAt, status };
};

describe('pitch booking days', () => {
  it('held = pending, approved or suggested', () => {
    expect([D.PENDING, D.APPROVED, D.SUGGESTED, D.DECLINED].map((status) => isHeld({ status }))).toEqual([true, true, true, false]);
  });

  it('booking status summarises its days', () => {
    expect(bookingStatus([{ status: D.APPROVED }, { status: D.APPROVED }])).toBe(P.APPROVED);
    expect(bookingStatus([{ status: D.APPROVED }, { status: D.DECLINED }])).toBe(P.APPROVED);
    expect(bookingStatus([{ status: D.APPROVED }, { status: D.SUGGESTED }])).toBe(P.PENDING);
    expect(bookingStatus([{ status: D.PENDING }, { status: D.DECLINED }])).toBe(P.PENDING);
    expect(bookingStatus([{ status: D.DECLINED }, { status: D.DECLINED }])).toBe(P.DECLINED);
    expect(bookingStatus([])).toBe(P.DECLINED);
  });

  it('hire follows the hours: Sat 9–6 + Sun 12–6 at ₦8,000/h is ₦120,000', () => {
    const rate = 800_000; // kobo
    expect(hireTotalOf(rate, [day('2026-12-19', '09:00', '18:00'), day('2026-12-20', '09:00', '18:00')])).toBe(14_400_000);
    expect(hireTotalOf(rate, [day('2026-12-19', '09:00', '18:00'), day('2026-12-20', '12:00', '18:00')])).toBe(12_000_000);
    expect(hireTotalOf(null, [day('2026-12-19', '09:00', '18:00')])).toBeNull();
  });

  it("tournament days: per date, the earliest start to the latest finish across pitches, sorted", () => {
    const days = deriveDays([
      day('2026-12-20', '12:00', '18:00'),
      day('2026-12-19', '14:00', '17:00'),
      day('2026-12-19', '09:00', '13:00'),
      day('2026-12-19', '20:00', '01:00'), // past midnight
    ]);
    expect(days.map((d) => [d.date, d.startTime, d.mustFinishBy])).toEqual([
      ['2026-12-19', '09:00', '01:00'],
      ['2026-12-20', '12:00', '18:00'],
    ]);
    expect(days[0].startsAt.toISOString()).toBe('2026-12-19T08:00:00.000Z');
    expect(days[0].endsAt.toISOString()).toBe('2026-12-20T00:00:00.000Z');
  });

  it('migration: an old booking covers every tournament day with its own status', () => {
    const tDays = [day('2026-12-19', '09:00', '18:00'), day('2026-12-20', '09:00', '18:00')];
    const decidedAt = new Date('2026-12-01T10:00:00Z');
    const strip = (days: ReturnType<typeof day>[]) => days.map(({ status, ...rest }) => (void status, rest));
    expect(legacyBookingDays(strip(tDays), { status: P.APPROVED, decidedAt }).map((d) => [d.date, d.status, d.decidedAt])).toEqual([
      ['2026-12-19', D.APPROVED, decidedAt],
      ['2026-12-20', D.APPROVED, decidedAt],
    ]);
    const declined = legacyBookingDays(strip(tDays), { status: P.DECLINED, decidedAt, declineReason: 'Christmas' });
    expect(declined.every((d) => d.status === D.DECLINED && d.declineReason === 'Christmas')).toBe(true);
    const pending = legacyBookingDays(strip(tDays), { status: P.PENDING });
    expect(pending.every((d) => d.status === D.PENDING && !('decidedAt' in d))).toBe(true);
  });
});
