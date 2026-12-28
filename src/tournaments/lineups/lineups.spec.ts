import { Types } from 'mongoose';
import { LineupSource } from '@app/common';
import { autoFill, lineupDueAt, lineupStatus, reminderDue, sheetProblem, squadOrder } from './lineups';

const ids = (n: number) => Array.from({ length: n }, () => new Types.ObjectId());
const str = (list: Types.ObjectId[]) => list.map(String);
const MIN = 60 * 1000;

describe('team sheet rules', () => {
  const squad = ids(8);
  const [captain] = squad;

  describe('sheetProblem', () => {
    it('accepts exactly playersPerSide starters and no subs', () => {
      expect(sheetProblem(squad.slice(0, 5), [], squad, 5)).toBeNull();
    });

    it('accepts subs from the squad', () => {
      expect(sheetProblem(squad.slice(0, 5), squad.slice(5), squad, 5)).toBeNull();
    });

    it('refuses the wrong number of starters', () => {
      expect(sheetProblem(squad.slice(0, 4), [], squad, 5)?.code).toBe('WRONG_STARTER_COUNT');
      expect(sheetProblem(squad.slice(0, 6), [], squad, 5)?.code).toBe('WRONG_STARTER_COUNT');
    });

    it('refuses players outside the squad', () => {
      const outsider = new Types.ObjectId();
      expect(sheetProblem([...squad.slice(0, 4), outsider], [], squad, 5)?.code).toBe('NOT_IN_SQUAD');
      expect(sheetProblem(squad.slice(0, 5), [outsider], squad, 5)?.code).toBe('NOT_IN_SQUAD');
    });

    it('refuses anyone listed twice, also as starter and sub', () => {
      expect(sheetProblem([squad[0], squad[0], ...squad.slice(1, 4)], [], squad, 5)?.code).toBe('DUPLICATE_PLAYER');
      expect(sheetProblem(squad.slice(0, 5), [new Types.ObjectId(squad[0].toString())], squad, 5)?.code).toBe('DUPLICATE_PLAYER');
    });
  });

  describe('squadOrder', () => {
    it('puts the captain first, then the order players were added', () => {
      const reordered = [squad[2], squad[0], squad[1]];
      expect(str(squadOrder(reordered, captain))).toEqual(str([squad[0], squad[2], squad[1]]));
    });
  });

  describe('autoFill', () => {
    it('with no earlier sheet: first playersPerSide in squad order start, the rest are subs', () => {
      const fill = autoFill(squad, captain, 5, null);
      expect(fill.source).toBe(LineupSource.AUTO_SQUAD);
      expect(str(fill.starters)).toEqual(str(squad.slice(0, 5)));
      expect(str(fill.subs)).toEqual(str(squad.slice(5)));
    });

    it('copies the last sheet when everyone is still in the squad', () => {
      const last = { starters: squad.slice(3, 8), subs: squad.slice(0, 2) };
      const fill = autoFill(squad, captain, 5, last);
      expect(fill.source).toBe(LineupSource.AUTO_LAST);
      expect(str(fill.starters)).toEqual(str(last.starters));
      expect(str(fill.subs)).toEqual(str(last.subs));
    });

    it('tops up a starter who left the squad from the last subs, then squad order', () => {
      const last = { starters: squad.slice(3, 8), subs: [squad[1]] };
      const without = squad.filter((p) => !p.equals(squad[7]));
      const fill = autoFill(without, captain, 5, last);
      expect(str(fill.starters)).toEqual(str([...squad.slice(3, 7), squad[1]]));
      expect(fill.subs).toEqual([]);

      const noSubs = autoFill(without, captain, 5, { starters: last.starters, subs: [] });
      expect(str(noSubs.starters)).toEqual(str([...squad.slice(3, 7), captain]));
    });
  });

  describe('deadline and status', () => {
    it('is 30 minutes before kick-off and moves with it', () => {
      const kickOff = new Date('2026-12-20T15:00:00Z');
      expect(lineupDueAt(kickOff).toISOString()).toBe('2026-12-20T14:30:00.000Z');
      expect(lineupDueAt(new Date(kickOff.getTime() + 20 * MIN)).toISOString()).toBe('2026-12-20T14:50:00.000Z');
    });

    it('MISSING, IN, FINAL', () => {
      const sheet = { starters: [], subs: [], submittedAt: new Date(), source: LineupSource.CAPTAIN };
      expect(lineupStatus(undefined)).toBe('MISSING');
      expect(lineupStatus(sheet)).toBe('IN');
      expect(lineupStatus({ ...sheet, lockedAt: new Date() })).toBe('FINAL');
    });
  });

  describe('reminderDue', () => {
    const kickOff = new Date('2026-12-20T15:00:00Z');
    const before = (ms: number) => new Date(kickOff.getTime() - ms);

    it('picks the latest window reached', () => {
      expect(reminderDue(before(3 * 24 * 60 * MIN), kickOff)).toBe('published');
      expect(reminderDue(before(24 * 60 * MIN), kickOff)).toBe('day');
      expect(reminderDue(before(5 * 60 * MIN), kickOff)).toBe('day');
      expect(reminderDue(before(2 * 60 * MIN), kickOff)).toBe('two-hours');
      expect(reminderDue(before(46 * MIN), kickOff)).toBe('two-hours');
      expect(reminderDue(before(45 * MIN), kickOff)).toBe('last-call');
      expect(reminderDue(before(31 * MIN), kickOff)).toBe('last-call');
    });

    it('sends nothing once the sheet is locked', () => {
      expect(reminderDue(before(30 * MIN), kickOff)).toBeNull();
      expect(reminderDue(kickOff, kickOff)).toBeNull();
    });
  });
});
