import { SESSION_STATUS } from '@app/common';
import { SESSION_WHEN, sessionPhase, sessionWhenFilter, withPhase } from './session-window';

describe('session window', () => {
  const now = new Date('2026-12-12T18:00:00.000Z');
  const at = (iso: string) => new Date(iso);

  describe('sessionPhase', () => {
    it('upcoming before kick-off', () => {
      expect(sessionPhase({ status: SESSION_STATUS.OPEN, startTime: at('2026-12-12T19:00:00Z'), stopTime: at('2026-12-12T20:00:00Z') }, now)).toBe('upcoming');
    });

    it('live from kick-off until stopTime', () => {
      expect(sessionPhase({ status: SESSION_STATUS.OPEN, startTime: now, stopTime: at('2026-12-12T19:00:00Z') }, now)).toBe('live');
      expect(sessionPhase({ status: SESSION_STATUS.OPEN, startTime: at('2026-12-12T17:00:00Z'), stopTime: at('2026-12-12T18:30:00Z') }, now)).toBe('live');
    });

    it('ended once stopTime passes, even before the lifecycle job closes it', () => {
      expect(sessionPhase({ status: SESSION_STATUS.OPEN, startTime: at('2026-12-12T16:00:00Z'), stopTime: now }, now)).toBe('ended');
    });

    it('ended as soon as it is completed, cancelled or refunded, whatever the clock says', () => {
      const future = { startTime: at('2026-12-13T10:00:00Z'), stopTime: at('2026-12-13T11:00:00Z') };
      for (const status of [SESSION_STATUS.COMPLETED, SESSION_STATUS.CANCELLED, SESSION_STATUS.REFUNDED]) {
        expect(sessionPhase({ ...future, status }, now)).toBe('ended');
      }
      expect(sessionPhase({ ...future, finished: true }, now)).toBe('ended'); // before `status` existed
    });

    it('a captain ending early takes it out of live straight away', () => {
      expect(sessionPhase({ status: SESSION_STATUS.COMPLETED, startTime: at('2026-12-12T17:00:00Z'), stopTime: at('2026-12-12T19:00:00Z') }, now)).toBe('ended');
    });

    it('null for a draft with no start time yet', () => {
      expect(sessionPhase({ status: SESSION_STATUS.OPEN, startTime: null }, now)).toBeNull();
    });

    it('accepts ISO strings (aggregation results)', () => {
      expect(sessionPhase({ startTime: '2026-12-12T19:00:00Z', stopTime: '2026-12-12T20:00:00Z' }, now)).toBe('upcoming');
    });

    it('withPhase keeps the session and adds phase', () => {
      expect(withPhase({ _id: 'x', startTime: at('2026-12-12T19:00:00Z') }, now)).toEqual({ _id: 'x', startTime: at('2026-12-12T19:00:00Z'), phase: 'upcoming' });
    });
  });

  describe('sessionWhenFilter', () => {
    const open = { status: { $nin: [SESSION_STATUS.CANCELLED, SESSION_STATUS.REFUNDED, SESSION_STATUS.COMPLETED] }, finished: { $ne: true } };

    it('upcoming: still open and not kicked off', () => {
      expect(sessionWhenFilter(SESSION_WHEN.UPCOMING, now)).toEqual({ ...open, startTime: { $gt: now } });
    });

    it('live: still open, kicked off, not over', () => {
      expect(sessionWhenFilter(SESSION_WHEN.LIVE, now)).toEqual({ ...open, startTime: { $lte: now }, stopTime: { $gt: now } });
    });

    it('past: closed by status or by the clock', () => {
      expect(sessionWhenFilter(SESSION_WHEN.PAST, now)).toEqual({
        $or: [
          { status: { $in: [SESSION_STATUS.CANCELLED, SESSION_STATUS.REFUNDED, SESSION_STATUS.COMPLETED] } },
          { finished: true },
          { stopTime: { $lte: now } },
        ],
      });
    });

    it('all: no filter', () => {
      expect(sessionWhenFilter(SESSION_WHEN.ALL, now)).toEqual({});
    });
  });
});
