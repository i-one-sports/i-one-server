import { Types } from 'mongoose';
import { FEEDER_RESULT, MATCH_STATUS } from '@app/common';
import { PlanMatch, postponePlan, PostponeInput, PostponeRefused } from './postpone';

// Lagos is UTC+1: 18:00 Lagos = 17:00Z. Matches are 14 min + 10 min changeover (24-min slots).
const at = (iso: string) => new Date(iso);
const pitchA = new Types.ObjectId();
const pitchB = new Types.ObjectId();
const team = () => new Types.ObjectId();
const [a1, a2, b1, b2] = [team(), team(), team(), team()];

const match = (label: string, start: string, over: Partial<PlanMatch> = {}): PlanMatch => {
  const slotStart = at(start);
  return {
    _id: new Types.ObjectId(),
    label,
    bookingId: pitchA,
    slotStart,
    slotEnd: new Date(slotStart.getTime() + 14 * 60_000),
    status: MATCH_STATUS.SCHEDULED,
    teamOne: null,
    teamTwo: null,
    groupKey: undefined,
    ...over,
  };
};

// The Discovery Park Tournament shape: Friday has 4 group games and both
// semis (fed by the groups); the final (fed by the semis) is on Sunday.
function discovery() {
  const groups = [
    match('Group A · Matchday 3', '2026-12-18T17:24:00Z', { groupKey: 'A', teamOne: a1, teamTwo: a2 }),
    match('Group B · Matchday 3', '2026-12-18T17:48:00Z', { groupKey: 'B', teamOne: b1, teamTwo: b2 }),
    match('Group A · Matchday 3 (2)', '2026-12-18T18:12:00Z', { groupKey: 'A' }),
    match('Group B · Matchday 3 (2)', '2026-12-18T18:36:00Z', { groupKey: 'B' }),
  ];
  const played = match('Group B · Matchday 2', '2026-12-18T17:00:00Z', { groupKey: 'B', status: MATCH_STATUS.FINISHED, teamOne: b1, teamTwo: b2 });
  const sf1 = match('Semi-final 1', '2026-12-18T19:00:00Z', { teamOneFrom: { groupKey: 'A', place: 1 }, teamTwoFrom: { groupKey: 'B', place: 2 } });
  const sf2 = match('Semi-final 2', '2026-12-18T19:24:00Z', { teamOneFrom: { groupKey: 'B', place: 1 }, teamTwoFrom: { groupKey: 'A', place: 2 } });
  const final = match('Final', '2026-12-20T17:00:00Z', {
    teamOneFrom: { match: sf1._id, result: FEEDER_RESULT.WINNER },
    teamTwoFrom: { match: sf2._id, result: FEEDER_RESULT.WINNER },
  });
  return { groups, played, sf1, sf2, final, all: [played, ...groups, sf1, sf2, final] };
}

const input = (over: Partial<PostponeInput> & Pick<PostponeInput, 'all' | 'moving'>): PostponeInput => ({
  windows: new Map([[pitchA.toString(), { firstKickOff: at('2026-12-19T17:00:00Z'), endsAt: at('2026-12-19T20:00:00Z') }]]),
  matchLengthMin: 14,
  changeoverMin: 10,
  now: at('2026-12-17T12:00:00Z'),
  ...over,
});
const starts = (plan: Map<string, { start: Date }>, ms: PlanMatch[]) => ms.map((m) => plan.get(m._id.toString())!.start.toISOString());
const refused = (fn: () => unknown, code: PostponeRefused['code']) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PostponeRefused);
    expect((error as PostponeRefused).code).toBe(code);
    return error as PostponeRefused;
  }
  throw new Error('expected a refusal');
};

describe('postponePlan', () => {
  it("Friday → Saturday 18:00: all 6 unplayed matches, in order, one slot apart (the final stays on Sunday)", () => {
    const { groups, sf1, sf2, all } = discovery();
    const moving = [...groups, sf1, sf2];
    const plan = postponePlan(input({ all, moving }));
    expect(starts(plan, moving)).toEqual([
      '2026-12-19T17:00:00.000Z', // 18:00 Lagos
      '2026-12-19T17:24:00.000Z',
      '2026-12-19T17:48:00.000Z',
      '2026-12-19T18:12:00.000Z',
      '2026-12-19T18:36:00.000Z',
      '2026-12-19T19:00:00.000Z', // 20:00 Lagos, ends 20:14
    ]);
    expect(plan.get(sf2._id.toString())!.end.toISOString()).toBe('2026-12-19T19:14:00.000Z');
  });

  it('picked matches skip the slots of matches already on that day', () => {
    const existing = match('League · Matchday 4', '2026-12-20T17:24:00Z');
    const one = match('League · Matchday 2', '2026-12-18T17:00:00Z');
    const two = match('League · Matchday 3', '2026-12-18T17:24:00Z');
    const windows = new Map([[pitchA.toString(), { firstKickOff: at('2026-12-20T17:00:00Z'), endsAt: at('2026-12-20T20:00:00Z') }]]);
    const plan = postponePlan(input({ all: [existing, one, two], moving: [one, two], windows }));
    // 17:00 fits before the 17:24 match (14 min + 10 changeover); the next free slot is after it.
    expect(starts(plan, [one, two])).toEqual(['2026-12-20T17:00:00.000Z', '2026-12-20T17:48:00.000Z']);
  });

  it("refuses a match that would end after the day's finish", () => {
    const { groups, sf1, sf2, all } = discovery();
    const windows = new Map([[pitchA.toString(), { firstKickOff: at('2026-12-19T18:00:00Z'), endsAt: at('2026-12-19T20:00:00Z') }]]);
    const error = refused(() => postponePlan(input({ all, moving: [...groups, sf1, sf2], windows })), 'RESCHEDULE_TOO_LATE');
    expect(error.message).toContain('Semi-final 2');
  });

  it('refuses moving the semis after the final (move the Final too)', () => {
    const { sf1, sf2, all } = discovery();
    const windows = new Map([[pitchA.toString(), { firstKickOff: at('2026-12-20T17:30:00Z'), endsAt: at('2026-12-20T20:00:00Z') }]]);
    const error = refused(() => postponePlan(input({ all, moving: [sf1, sf2], windows })), 'RESCHEDULE_CLASH');
    expect(error.message).toBe('Final would start before Semi-final 1 ends — move Final too');
  });

  it("refuses moving group games after the semi-final they feed", () => {
    const { groups, all } = discovery();
    const error = refused(() => postponePlan(input({ all, moving: groups })), 'RESCHEDULE_CLASH');
    expect(error.message).toMatch(/^Semi-final 1 would start before Group A · Matchday 3 ends — move Semi-final 1 too$/);
  });

  it('a finished feeder never blocks', () => {
    const { groups, sf1, sf2, played, all } = discovery();
    expect(played.status).toBe(MATCH_STATUS.FINISHED);
    expect(() => postponePlan(input({ all, moving: [...groups, sf1, sf2] }))).not.toThrow();
  });

  it('refuses putting a team in two matches at once (other pitch)', () => {
    const elsewhere = match('Group A · Matchday 4', '2026-12-19T17:10:00Z', { bookingId: pitchB, teamOne: a1, teamTwo: b1 });
    const moved = match('Group A · Matchday 3', '2026-12-18T17:00:00Z', { teamOne: a1, teamTwo: a2 });
    const error = refused(() => postponePlan(input({ all: [elsewhere, moved], moving: [moved] })), 'RESCHEDULE_TEAM_CLASH');
    expect(error.message).toBe('Group A · Matchday 3 would overlap Group A · Matchday 4 for the same team');
  });

  it('refuses a kick-off that has already passed', () => {
    const moved = match('League · Matchday 1', '2026-12-18T17:00:00Z');
    refused(() => postponePlan(input({ all: [moved], moving: [moved], now: at('2026-12-19T17:05:00Z') })), 'RESCHEDULE_IN_PAST');
  });
});
