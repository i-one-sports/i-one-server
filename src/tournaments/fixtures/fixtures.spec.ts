import { FEEDER_RESULT, TOURNAMENT_STAGE, TournamentFormat } from '@app/common';
import { roundsFor } from '../schedule/estimate';
import { bracketOrder, buildFixtures, FixtureSpec, roundRobin, SeededTeam, serpentine, Side } from './fixtures';
import { schedule, ScheduleDoesNotFit } from './scheduler';

const teams = (n: number): SeededTeam[] => Array.from({ length: n }, (_, i) => ({ id: `t${i + 1}`, seed: i + 1 }));
const seedOf = (side: Side) => (side.kind === 'team' ? side.team.seed : null);
const pair = (f: FixtureSpec) => [seedOf(f.teamOne), seedOf(f.teamTwo)];
const sideName = (side: Side) =>
  side.kind === 'team' ? `${side.team.seed}` : side.kind === 'group' ? `${side.groupKey}${side.place}` : `${side.result}(${side.key})`;

describe('fixtures', () => {
  it('bracket order keeps the top seeds apart: 8 → 1v8, 4v5, 2v7, 3v6', () => {
    expect(bracketOrder(2)).toEqual([1, 2]);
    expect(bracketOrder(8)).toEqual([1, 8, 4, 5, 2, 7, 3, 6]);
    expect(bracketOrder(16).slice(0, 4)).toEqual([1, 16, 8, 9]);
  });

  it('8-team knockout: quarter-finals by seed, semis and final fed by winners', () => {
    const specs = buildFixtures({ format: TournamentFormat.KNOCKOUT, teams: teams(8) });
    const qf = specs.filter((s) => s.stage === TOURNAMENT_STAGE.QF);
    expect(qf.map(pair)).toEqual([[1, 8], [4, 5], [2, 7], [3, 6]]);
    expect(qf[0].label).toBe('Quarter-final 1 · 1 v 8');
    const sf = specs.filter((s) => s.stage === TOURNAMENT_STAGE.SF);
    expect(sf.map((s) => [sideName(s.teamOne), sideName(s.teamTwo)])).toEqual([
      ['WINNER(KO-R1-M1)', 'WINNER(KO-R1-M2)'],
      ['WINNER(KO-R1-M3)', 'WINNER(KO-R1-M4)'],
    ]);
    const final = specs.find((s) => s.stage === TOURNAMENT_STAGE.FINAL)!;
    expect([final.teamOne, final.teamTwo]).toEqual([
      { kind: 'match', key: 'KO-R2-M1', result: FEEDER_RESULT.WINNER },
      { kind: 'match', key: 'KO-R2-M2', result: FEEDER_RESULT.WINNER },
    ]);
    expect(specs).toHaveLength(7);
  });

  it('6-team knockout: seeds 1 and 2 get byes (no bye matches)', () => {
    const specs = buildFixtures({ format: TournamentFormat.KNOCKOUT, teams: teams(6) });
    expect(specs.filter((s) => s.round === 1).map(pair)).toEqual([[4, 5], [3, 6]]);
    const round2 = specs.filter((s) => s.round === 2);
    expect(round2.map((s) => [sideName(s.teamOne), sideName(s.teamTwo)])).toEqual([
      ['1', 'WINNER(KO-R1-M1)'],
      ['2', 'WINNER(KO-R1-M2)'],
    ]);
    expect(specs).toHaveLength(5); // n − 1
  });

  it('a third-place match between the losing semi-finalists, before the final', () => {
    const specs = buildFixtures({ format: TournamentFormat.KNOCKOUT, teams: teams(4), thirdPlaceMatch: true });
    const third = specs.find((s) => s.stage === TOURNAMENT_STAGE.THIRD)!;
    expect([third.teamOne, third.teamTwo].map(sideName)).toEqual(['LOSER(KO-R1-M1)', 'LOSER(KO-R1-M2)']);
    expect(specs.map((s) => s.stage)).toEqual([TOURNAMENT_STAGE.SF, TOURNAMENT_STAGE.SF, TOURNAMENT_STAGE.THIRD, TOURNAMENT_STAGE.FINAL]);
  });

  it('round robin: every pair once, odd counts get a bye each round', () => {
    for (const n of [2, 3, 4, 5, 6, 7, 8]) {
      const rounds = roundRobin(n);
      const pairs = rounds.flat().map(([a, b]) => [Math.min(a, b), Math.max(a, b)].join('-'));
      expect(new Set(pairs).size).toBe((n * (n - 1)) / 2);
      expect(pairs).toHaveLength((n * (n - 1)) / 2);
      for (const round of rounds) {
        const playing = round.flat();
        expect(new Set(playing).size).toBe(playing.length); // nobody twice in a round
      }
    }
  });

  it('serpentine groups: 1..g, then g..1', () => {
    const groups = serpentine(teams(8), 2);
    expect(groups.map((g) => g.map((t) => t.seed))).toEqual([[1, 4, 5, 8], [2, 3, 6, 7]]);
    expect(serpentine(teams(10), 3).map((g) => g.length)).toEqual([4, 3, 3]);
  });

  it('groups → knockout crosses groups: A1 v B2, B1 v A2', () => {
    const specs = buildFixtures({ format: TournamentFormat.GROUPS_KNOCKOUT, teams: teams(8), groups: { count: 2, advancePerGroup: 2 } });
    expect(specs.filter((s) => s.stage === TOURNAMENT_STAGE.GROUP)).toHaveLength(12);
    const semis = specs.filter((s) => s.stage === TOURNAMENT_STAGE.SF);
    expect(semis.map((s) => [sideName(s.teamOne), sideName(s.teamTwo)])).toEqual([['A1', 'B2'], ['B1', 'A2']]);
    expect(semis.every((s) => s.phase > Math.max(...specs.filter((g) => g.stage === TOURNAMENT_STAGE.GROUP).map((g) => g.phase)))).toBe(true);
  });

  it('knockout from groups never pairs two teams of the same group in round 1 when it can be avoided', () => {
    for (const [n, count, advance] of [[16, 4, 2], [12, 3, 2], [9, 3, 2], [18, 3, 3], [20, 4, 3]]) {
      const specs = buildFixtures({ format: TournamentFormat.GROUPS_KNOCKOUT, teams: teams(n), groups: { count, advancePerGroup: advance } });
      const firstKo = specs.filter((s) => s.key.startsWith('KO-R1-'));
      for (const m of firstKo) {
        const a = m.teamOne.kind === 'group' ? m.teamOne.groupKey : null;
        const b = m.teamTwo.kind === 'group' ? m.teamTwo.groupKey : null;
        expect(a === null || a !== b).toBe(true);
      }
    }
  });

  it('match counts agree with the estimate for every format', () => {
    const cases = [
      { format: TournamentFormat.KNOCKOUT, teamCount: 13, thirdPlaceMatch: true },
      { format: TournamentFormat.KNOCKOUT, teamCount: 32 },
      { format: TournamentFormat.LEAGUE, teamCount: 9 },
      { format: TournamentFormat.GROUPS_KNOCKOUT, teamCount: 12, groups: { count: 3, advancePerGroup: 2 } },
      { format: TournamentFormat.GROUPS_KNOCKOUT, teamCount: 24, groups: { count: 6, advancePerGroup: 1 }, thirdPlaceMatch: true },
    ];
    for (const c of cases) {
      const specs = buildFixtures({ format: c.format, teams: teams(c.teamCount), groups: c.groups, thirdPlaceMatch: c.thirdPlaceMatch });
      const expected = roundsFor({ format: c.format, teamCount: c.teamCount, groups: c.groups, thirdPlaceMatch: c.thirdPlaceMatch }).reduce((a, b) => a + b, 0);
      expect(specs).toHaveLength(expected);
    }
  });
});

describe('scheduler', () => {
  const day = (iso: string, minutes: number) => ({ startsAt: new Date(iso), minutes });
  const at = (iso: string) => new Date(iso).toISOString();

  it('the 8-team example: QFs 14:00 and 14:40, semis 15:20, final 16:00 over 2 pitches', () => {
    const specs = buildFixtures({ format: TournamentFormat.KNOCKOUT, teams: teams(8) });
    const plan = schedule({
      fixtures: specs,
      pitches: [{ bookingId: 'A' }, { bookingId: 'B' }],
      days: [day('2026-12-12T13:00:00.000Z', 180)], // 14:00–17:00 Lagos
      matchLengthMin: 30,
      changeoverMin: 10,
    });
    const when = (key: string) => [plan.get(key)!.bookingId, plan.get(key)!.slotStart.toISOString()];
    expect(when('KO-R1-M1')).toEqual(['A', at('2026-12-12T13:00:00.000Z')]);
    expect(when('KO-R1-M2')).toEqual(['B', at('2026-12-12T13:00:00.000Z')]);
    expect(when('KO-R1-M3')[1]).toBe(at('2026-12-12T13:40:00.000Z'));
    expect(when('KO-R2-M1')[1]).toBe(at('2026-12-12T14:20:00.000Z'));
    expect(when('KO-R2-M2')[1]).toBe(at('2026-12-12T14:20:00.000Z'));
    expect(when('KO-R3-M1')[1]).toBe(at('2026-12-12T15:00:00.000Z'));
    expect(plan.get('KO-R3-M1')!.slotEnd.toISOString()).toBe(at('2026-12-12T15:30:00.000Z'));
  });

  it("doesn't fit → a clear error", () => {
    const specs = buildFixtures({ format: TournamentFormat.KNOCKOUT, teams: teams(8) });
    expect(() => schedule({ fixtures: specs, pitches: [{ bookingId: 'A' }], days: [day('2026-12-12T13:00:00.000Z', 120)], matchLengthMin: 30, changeoverMin: 10 }))
      .toThrow(ScheduleDoesNotFit);
  });

  it('a team gets a wave of rest between group matches when there is room', () => {
    const specs = buildFixtures({ format: TournamentFormat.LEAGUE, teams: teams(4) });
    const plan = schedule({ fixtures: specs, pitches: [{ bookingId: 'A' }, { bookingId: 'B' }], days: [day('2026-12-12T08:00:00.000Z', 600)], matchLengthMin: 30, changeoverMin: 10 });
    const wavesOf = (id: string) => specs.filter((s) => [s.teamOne, s.teamTwo].some((x) => x.kind === 'team' && x.team.id === id)).map((s) => plan.get(s.key)!.wave).sort((a, b) => a - b);
    for (const id of ['t1', 't2', 't3', 't4']) {
      const w = wavesOf(id);
      for (let i = 1; i < w.length; i++) expect(w[i] - w[i - 1]).toBeGreaterThanOrEqual(2);
    }
  });

  it('invariants over many random setups: feeders first, no double-booked pitch, every slot inside its day', () => {
    let seed = 7;
    const rand = (n: number) => ((seed = (seed * 48271) % 2147483647) % n);
    const formats = [TournamentFormat.KNOCKOUT, TournamentFormat.LEAGUE, TournamentFormat.GROUPS_KNOCKOUT];
    for (let run = 0; run < 300; run++) {
      const format = formats[rand(3)];
      const teamCount = format === TournamentFormat.GROUPS_KNOCKOUT ? 6 + rand(19) : 2 + rand(31);
      const count = Math.max(2, Math.min(Math.floor(teamCount / 3), 2 + rand(4)));
      const groups = format === TournamentFormat.GROUPS_KNOCKOUT ? { count, advancePerGroup: 1 + rand(2) } : undefined;
      const specs = buildFixtures({ format, teams: teams(teamCount), groups, thirdPlaceMatch: rand(2) === 1 });
      const pitches = Array.from({ length: 1 + rand(4) }, (_, i) => ({ bookingId: `P${i}` }));
      const days = Array.from({ length: 1 + rand(3) }, (_, i) => day(`2026-12-${12 + i * 2}T07:00:00.000Z`, 360 + rand(360)));
      let plan;
      try {
        plan = schedule({ fixtures: specs, pitches, days, matchLengthMin: 20 + rand(30), changeoverMin: 5 + rand(10) });
      } catch (error) {
        expect(error).toBeInstanceOf(ScheduleDoesNotFit);
        continue;
      }
      const taken = new Set<string>();
      for (const s of specs) {
        const p = plan.get(s.key)!;
        const slot = `${p.bookingId}@${p.slotStart.getTime()}`;
        expect(taken.has(slot)).toBe(false);
        taken.add(slot);
        expect(days.some((d) => p.slotStart >= d.startsAt && p.slotEnd.getTime() <= d.startsAt.getTime() + d.minutes * 60_000)).toBe(true);
        for (const side of [s.teamOne, s.teamTwo]) {
          if (side.kind === 'match') expect(plan.get(side.key)!.wave).toBeLessThan(p.wave);
          if (side.kind === 'group') {
            const groupWaves = specs.filter((g) => g.groupKey === side.groupKey).map((g) => plan.get(g.key)!.wave);
            expect(Math.max(...groupWaves)).toBeLessThan(p.wave);
          }
        }
      }
    }
  });
});
