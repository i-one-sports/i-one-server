import { TournamentFeeMode, TournamentFormat, TournamentPrizeType } from '@app/common';
import { SetupInput, prizeProblem, setupProblem, timingProblem } from './tournament-setup';
import { toWindows } from './schedule/days';

// T02–T04: Lekki Super Cup — 8-team knockout, Sat 2–5 PM, entries close Thu 9 PM.
const base = (): SetupInput => ({
  format: TournamentFormat.KNOCKOUT,
  teamCount: 8,
  squadSize: 7,
  playersPerSide: 5,
  matchLengthMin: 30,
  changeoverMin: 10,
  pitchDays: [[{ date: '2026-11-21', startTime: '14:00', mustFinishBy: '17:00' }]],
  entry: { mode: TournamentFeeMode.PER_TEAM, amount: 1_400_000, closesAt: new Date('2026-11-19T20:00:00Z') },
  prize: { type: TournamentPrizeType.TOP_THREE, places: [{ place: 1, amount: 150_000_000 }, { place: 2, amount: 100_000_000 }, { place: 3, amount: 50_000_000 }] },
});

describe('setupProblem', () => {
  it('accepts the T02–T04 example', () => {
    expect(setupProblem(base())).toBeNull();
  });

  it('squad must cover the players per side (older apps that still send squadSize)', () => {
    expect(setupProblem({ ...base(), squadSize: 4 })).toMatch(/Squad size/);
  });

  it('squadSize is optional: squads have no fixed size', () => {
    expect(setupProblem({ ...base(), squadSize: undefined })).toBeNull();
  });

  it('a day must fit at least one slot', () => {
    expect(setupProblem({ ...base(), pitchDays: [[{ date: '2026-11-21', startTime: '14:00', mustFinishBy: '14:30' }]] })).toMatch(/shorter than one match slot/);
  });

  it('fee rules: free has no fee, a paid team fee is at least ₦100', () => {
    expect(setupProblem({ ...base(), entry: { ...base().entry, mode: TournamentFeeMode.FREE, amount: 500 } })).toMatch(/free tournament/);
    expect(setupProblem({ ...base(), entry: { ...base().entry, amount: 9_999 } })).toMatch(/at least ₦100/);
    expect(setupProblem({ ...base(), entry: { ...base().entry, mode: TournamentFeeMode.FREE, amount: 0 } })).toBeNull();
  });

  it('entries close at least 2 hours before the first day', () => {
    // 2 PM Lagos = 13:00Z; 12:01 Lagos is 1h59 before.
    expect(setupProblem({ ...base(), entry: { ...base().entry, closesAt: new Date('2026-11-21T11:01:00Z') } })).toMatch(/2 hours/);
    expect(setupProblem({ ...base(), entry: { ...base().entry, closesAt: new Date('2026-11-21T11:00:00Z') } })).toBeNull();
  });

  it('each pitch has its own days: the same date at two pitches is fine; the earliest pitch day sets the 2-hour rule', () => {
    const sat = { date: '2026-11-21', startTime: '14:00', mustFinishBy: '17:00' };
    const satMorning = { date: '2026-11-21', startTime: '09:00', mustFinishBy: '13:00' };
    expect(setupProblem({ ...base(), pitchDays: [[sat], [sat, { date: '2026-11-22', startTime: '09:00', mustFinishBy: '12:00' }]] })).toBeNull();
    expect(setupProblem({ ...base(), pitchDays: [[sat, sat]] })).toMatch(/listed twice/);
    // 9 AM Lagos = 08:00Z: entries closing at 11:00Z are too late for that pitch.
    const closesAt = new Date('2026-11-21T11:00:00Z'); // fine for 2 PM alone
    expect(setupProblem({ ...base(), entry: { ...base().entry, closesAt }, pitchDays: [[sat]] })).toBeNull();
    expect(setupProblem({ ...base(), entry: { ...base().entry, closesAt }, pitchDays: [[sat], [satMorning]] })).toMatch(/2 hours/);
    const fifteen = Array.from({ length: 15 }, (_, i) => ({ date: `2026-12-${String(i + 1).padStart(2, '0')}`, startTime: '14:00', mustFinishBy: '17:00' }));
    expect(setupProblem({ ...base(), pitchDays: [fifteen.slice(0, 8), fifteen.slice(8)] })).toMatch(/at most 14 days/);
  });

  it('passes format problems through', () => {
    expect(setupProblem({ ...base(), format: TournamentFormat.GROUPS_KNOCKOUT })).toMatch(/needs groups/);
  });
});

describe('prizeProblem', () => {
  it('winner takes all: exactly a 1st place', () => {
    expect(prizeProblem({ type: TournamentPrizeType.WINNER_TAKES_ALL, places: [{ place: 1, amount: 150_000_000 }] })).toBeNull();
    expect(prizeProblem({ type: TournamentPrizeType.WINNER_TAKES_ALL, places: [] })).toMatch(/1st-place/);
    expect(prizeProblem({ type: TournamentPrizeType.WINNER_TAKES_ALL, places: [{ place: 2, amount: 1 }] })).toMatch(/1st-place/);
  });

  it('top three: 1st, 2nd and 3rd, not going up', () => {
    expect(prizeProblem({ type: TournamentPrizeType.TOP_THREE, places: [{ place: 1, amount: 5 }, { place: 2, amount: 3 }] })).toMatch(/1st, 2nd and 3rd/);
    expect(
      prizeProblem({ type: TournamentPrizeType.TOP_THREE, places: [{ place: 3, amount: 1 }, { place: 1, amount: 5 }, { place: 2, amount: 9 }] }),
    ).toMatch(/must not go up/);
  });

  it('other: a description, no amounts', () => {
    expect(prizeProblem({ type: TournamentPrizeType.OTHER, description: 'Trophy and jerseys' })).toBeNull();
    expect(prizeProblem({ type: TournamentPrizeType.OTHER, description: '  ' })).toMatch(/Describe/);
    expect(prizeProblem({ type: TournamentPrizeType.OTHER, description: 'x', places: [{ place: 1, amount: 1 }] })).toMatch(/not given amounts/);
  });
});

describe('timingProblem', () => {
  const windows = toWindows(base().pitchDays[0]);
  it('rejects a passed deadline or a started first day', () => {
    expect(timingProblem(windows, new Date('2026-11-19T20:00:00Z'), new Date('2026-11-19T20:00:00Z'))).toMatch(/deadline has passed/);
    expect(timingProblem(windows, new Date('2026-11-22T00:00:00Z'), new Date('2026-11-21T13:30:00Z'))).toMatch(/already started/);
    expect(timingProblem(windows, new Date('2026-11-19T20:00:00Z'), new Date('2026-11-18T00:00:00Z'))).toBeNull();
  });
});
