import { TournamentFormat } from '@app/common';
import { toWindow, toWindows } from './days';
import { estimate, formatProblem, groupSizes, knockoutRounds, leagueRounds, roundsFor } from './estimate';

// Lagos is UTC+1: 14:00 Lagos = 13:00Z.
const iso = (d: Date | null) => d?.toISOString() ?? null;

describe('days', () => {
  it('turns a Lagos day into instants', () => {
    const w = toWindow({ date: '2026-11-21', startTime: '14:00', mustFinishBy: '17:00' });
    expect(iso(w.startsAt)).toBe('2026-11-21T13:00:00.000Z');
    expect(iso(w.endsAt)).toBe('2026-11-21T16:00:00.000Z');
    expect(w.minutes).toBe(180);
  });

  it('a finish at or before the start runs past midnight', () => {
    const w = toWindow({ date: '2026-11-21', startTime: '23:00', mustFinishBy: '05:00' });
    expect(iso(w.endsAt)).toBe('2026-11-22T04:00:00.000Z');
    expect(w.minutes).toBe(360);
  });

  it('rejects impossible dates, duplicates and overlapping days', () => {
    expect(() => toWindow({ date: '2026-02-30', startTime: '10:00', mustFinishBy: '12:00' })).toThrow();
    const day = { date: '2026-11-21', startTime: '10:00', mustFinishBy: '12:00' };
    expect(() => toWindows([day, day])).toThrow(/twice/);
    expect(() =>
      toWindows([
        { date: '2026-11-21', startTime: '22:00', mustFinishBy: '06:00' },
        { date: '2026-11-22', startTime: '05:00', mustFinishBy: '09:00' },
      ]),
    ).toThrow(/runs into/);
  });

  it('sorts days by start', () => {
    const windows = toWindows([
      { date: '2026-11-28', startTime: '10:00', mustFinishBy: '12:00' },
      { date: '2026-11-21', startTime: '10:00', mustFinishBy: '12:00' },
    ]);
    expect(windows.map((w) => w.date)).toEqual(['2026-11-21', '2026-11-28']);
  });
});

describe('rounds', () => {
  it('knockout, with byes for odd sizes', () => {
    expect(knockoutRounds(8)).toEqual([4, 2, 1]);
    expect(knockoutRounds(6)).toEqual([2, 2, 1]);
    expect(knockoutRounds(5)).toEqual([1, 2, 1]);
    expect(knockoutRounds(2)).toEqual([1]);
    expect(knockoutRounds(8, true)).toEqual([4, 2, 2]);
    // every team but the champion loses exactly once
    for (let n = 2; n <= 32; n++) expect(knockoutRounds(n).reduce((a, b) => a + b, 0)).toBe(n - 1);
  });

  it('league by the circle method', () => {
    expect(leagueRounds(4)).toEqual([2, 2, 2]);
    expect(leagueRounds(5)).toEqual([2, 2, 2, 2, 2]);
    for (let n = 3; n <= 12; n++) expect(leagueRounds(n).reduce((a, b) => a + b, 0)).toBe((n * (n - 1)) / 2);
  });

  it('groups + knockout: groups play in parallel, then the knockout', () => {
    expect(groupSizes(10, 3)).toEqual([4, 3, 3]);
    // T13: 8 teams, 2 groups of 4, top 2 → semis
    const rounds = roundsFor({ format: TournamentFormat.GROUPS_KNOCKOUT, teamCount: 8, groups: { count: 2, advancePerGroup: 2 } });
    expect(rounds).toEqual([4, 4, 4, 2, 1]);
  });
});

describe('formatProblem', () => {
  it('accepts valid formats', () => {
    expect(formatProblem({ format: TournamentFormat.KNOCKOUT, teamCount: 8 })).toBeNull();
    expect(formatProblem({ format: TournamentFormat.GROUPS_KNOCKOUT, teamCount: 12, groups: { count: 4, advancePerGroup: 2 } })).toBeNull();
  });

  // Fix #4: groups meet in twos in the knockout, so the count must be even.
  it('refuses an odd number of groups', () => {
    for (const count of [3, 5, 7]) {
      expect(formatProblem({ format: TournamentFormat.GROUPS_KNOCKOUT, teamCount: count * 4, groups: { count, advancePerGroup: 2 } })).toMatch(/even number of groups/);
      expect(formatProblem({ format: TournamentFormat.GROUPS_KNOCKOUT, teamCount: count * 4, groups: { count, advancePerGroup: 1 } })).toMatch(/even number of groups/);
    }
  });

  it('paired groups: the first knockout round has one match per group', () => {
    // 16 teams in 4 groups of 4: 3 group rounds of 8, then 4 · 2 · 1.
    expect(roundsFor({ format: TournamentFormat.GROUPS_KNOCKOUT, teamCount: 16, groups: { count: 4, advancePerGroup: 2 } })).toEqual([8, 8, 8, 4, 2, 1]);
    // 24 in 6 groups: 6 games, then 2 (and 2 byes), 2 semis, final.
    expect(roundsFor({ format: TournamentFormat.GROUPS_KNOCKOUT, teamCount: 24, groups: { count: 6, advancePerGroup: 2 } }).slice(3)).toEqual([6, 2, 2, 1]);
  });

  it('rejects bad groups and counts', () => {
    expect(formatProblem({ format: TournamentFormat.KNOCKOUT, teamCount: 1 })).toMatch(/between 2 and 32/);
    expect(formatProblem({ format: TournamentFormat.LEAGUE, teamCount: 2 })).toMatch(/at least 3/);
    expect(formatProblem({ format: TournamentFormat.GROUPS_KNOCKOUT, teamCount: 8 })).toMatch(/needs groups/);
    expect(formatProblem({ format: TournamentFormat.GROUPS_KNOCKOUT, teamCount: 8, groups: { count: 4, advancePerGroup: 1 } })).toMatch(/3–6/);
    expect(formatProblem({ format: TournamentFormat.GROUPS_KNOCKOUT, teamCount: 8, groups: { count: 2, advancePerGroup: 4 } })).toMatch(/smallest group/);
    expect(formatProblem({ format: TournamentFormat.KNOCKOUT, teamCount: 8, groups: { count: 2, advancePerGroup: 1 } })).toMatch(/only applies/);
  });
});

describe('estimate', () => {
  const saturday = toWindow({ date: '2026-11-21', startTime: '14:00', mustFinishBy: '17:00' });

  it('T03: 8-team knockout, 2:00–5:00, 40-min slots → 2 pitches, finish 4:40 PM; 1 pitch would end 6:40 PM', () => {
    const result = estimate({ format: TournamentFormat.KNOCKOUT, teamCount: 8, matchLengthMin: 30, changeoverMin: 10, days: [saturday] });
    expect(result).toMatchObject({ totalMatches: 7, slotMin: 40, rounds: [4, 2, 1], minPitches: 2 });
    const [one, two] = result.options;
    expect(one).toMatchObject({ pitches: 1, fits: false });
    expect(iso(one.finishAt)).toBe('2026-11-21T17:40:00.000Z'); // 6:40 PM Lagos
    expect(two).toMatchObject({ pitches: 2, fits: true });
    expect(iso(two.finishAt)).toBe('2026-11-21T15:40:00.000Z'); // 4:40 PM Lagos
    expect(two.days).toEqual([{ date: '2026-11-21', matches: 7, finishAt: two.finishAt }]);
  });

  it('multi-day: one pitch spreads the rounds over two days', () => {
    const sunday = toWindow({ date: '2026-11-22', startTime: '14:00', mustFinishBy: '17:00' });
    const result = estimate({ format: TournamentFormat.KNOCKOUT, teamCount: 8, matchLengthMin: 30, changeoverMin: 10, days: [saturday, sunday] });
    expect(result.minPitches).toBe(1);
    const one = result.options[0];
    expect(one.days.map((d) => d.matches)).toEqual([4, 3]);
    expect(iso(one.finishAt)).toBe('2026-11-22T15:00:00.000Z'); // Sunday 4:00 PM
  });

  it('a day too short for one slot plays nothing', () => {
    const short = toWindow({ date: '2026-11-20', startTime: '17:00', mustFinishBy: '17:30' });
    const result = estimate({ format: TournamentFormat.KNOCKOUT, teamCount: 4, matchLengthMin: 30, changeoverMin: 10, days: [short, saturday] });
    expect(result.options[0].days[0]).toEqual({ date: '2026-11-20', matches: 0, finishAt: null });
    expect(result.minPitches).toBe(1);
  });

  it('nothing fits → minPitches null, but options still say when it would end', () => {
    const tiny = toWindow({ date: '2026-11-21', startTime: '14:00', mustFinishBy: '14:50' });
    const result = estimate({ format: TournamentFormat.LEAGUE, teamCount: 6, matchLengthMin: 30, changeoverMin: 10, days: [tiny] });
    expect(result.minPitches).toBeNull();
    expect(result.options.every((o) => !o.fits && o.finishAt !== null)).toBe(true);
  });

  it('offers at least 8 options, more when more pitches are picked', () => {
    const base = { format: TournamentFormat.KNOCKOUT, teamCount: 8, matchLengthMin: 30, changeoverMin: 10, days: [saturday] };
    expect(estimate(base).options).toHaveLength(8);
    expect(estimate({ ...base, pitchCount: 12 }).options).toHaveLength(12);
    expect(estimate({ ...base, pitchCount: 99 }).options).toHaveLength(16);
  });
});

// The counting `plan` must give exactly what listing every wave gave (the
// original, obviously-correct version, kept here as the reference).
describe('estimate matches the wave-by-wave reference', () => {
  const reference = (rounds: number[], pitches: number, slotMin: number, days: ReturnType<typeof toWindows>) => {
    const waves = rounds.flatMap((m) => Array.from({ length: Math.ceil(m / pitches) }, (_, i) => Math.min(pitches, m - i * pitches)));
    let next = 0;
    let onLast = 0;
    const plans = days.map((d) => {
      const taken = waves.slice(next, next + Math.floor(d.minutes / slotMin));
      next += taken.length;
      onLast = taken.length;
      return { date: d.date, matches: taken.reduce((a, b) => a + b, 0), finishAt: taken.length ? new Date(d.startsAt.getTime() + taken.length * slotMin * 60_000) : null };
    });
    const fits = next >= waves.length;
    const last = days[days.length - 1];
    const finishAt = fits
      ? ([...plans].reverse().find((p) => p.finishAt)?.finishAt ?? null)
      : new Date(last.startsAt.getTime() + (onLast + waves.length - next) * slotMin * 60_000);
    return { pitches, fits, days: plans, finishAt };
  };

  // Deterministic pseudo-random so a failure is reproducible.
  let seed = 42;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % n;
  };
  const clock = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

  it('agrees on 3,000 random setups (formats, team counts, 1–14 days incl. short and overnight days)', () => {
    const formats = [TournamentFormat.KNOCKOUT, TournamentFormat.LEAGUE, TournamentFormat.GROUPS_KNOCKOUT];
    for (let i = 0; i < 3000; i++) {
      const format = formats[rand(3)];
      const teamCount = 3 + rand(30);
      const groups = format === TournamentFormat.GROUPS_KNOCKOUT ? { count: 2, advancePerGroup: 1 } : undefined;
      if (formatProblem({ format, teamCount, groups })) continue;
      const days = Array.from({ length: 1 + rand(14) }, (_, d) => {
        const start = rand(24 * 4) * 15;
        return { date: `2027-01-${String(1 + d * 2).padStart(2, '0')}`, startTime: clock(start), mustFinishBy: clock((start + 30 + rand(12 * 60)) % (24 * 60)) };
      });
      const windows = toWindows(days);
      const input = { format, teamCount, groups, thirdPlaceMatch: rand(2) === 1, matchLengthMin: 10 + rand(80), changeoverMin: rand(15), days: windows, pitchCount: 1 + rand(16) };
      const result = estimate(input);
      result.options.forEach((option) => {
        expect(option).toEqual(reference(result.rounds, option.pitches, result.slotMin, windows));
      });
    }
  });
});
