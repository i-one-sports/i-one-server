import { FEEDER_RESULT, TOURNAMENT_STAGE, TournamentFormat } from '@app/common';
import { roundsFor } from '../schedule/estimate';
import { bracketOrder, buildFixtures, FixtureSpec, roundRobin, SeededTeam, serpentine, Side } from './fixtures';
import { fitsOn } from './fits';
import { Placement, schedule, ScheduleDoesNotFit, ScheduleInput } from './scheduler';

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

  // Fix #4 (23 Dec): groups meet in twos, both ways.
  const koNames = (specs: FixtureSpec[], stage: TOURNAMENT_STAGE) => specs.filter((s) => s.stage === stage).map((s) => [sideName(s.teamOne), sideName(s.teamTwo)]);
  const winnerOf = (specs: FixtureSpec[], side: Side) => (side.kind === 'match' ? specs.find((s) => s.key === side.key)! : null);
  const groupsIn = (specs: FixtureSpec[], side: Side): string[] => {
    const m = winnerOf(specs, side);
    if (!m) return side.kind === 'group' ? [side.groupKey] : [];
    return [...groupsIn(specs, m.teamOne), ...groupsIn(specs, m.teamTwo)];
  };

  it('4 groups: A1 v B2, A2 v B1, C1 v D2, C2 v D1; group mates only meet again in the final', () => {
    const specs = buildFixtures({ format: TournamentFormat.GROUPS_KNOCKOUT, teams: teams(16), groups: { count: 4, advancePerGroup: 2 }, thirdPlaceMatch: true });
    expect(koNames(specs, TOURNAMENT_STAGE.QF)).toEqual([['A1', 'B2'], ['A2', 'B1'], ['C1', 'D2'], ['C2', 'D1']]);
    expect(specs.filter((s) => s.stage === TOURNAMENT_STAGE.QF).map((s) => s.label)[0]).toBe('Quarter-final 1 · A1 v B2');
    const semis = specs.filter((s) => s.stage === TOURNAMENT_STAGE.SF);
    // Semi 1: W(A1 v B2) v W(C1 v D2); semi 2: W(A2 v B1) v W(C2 v D1).
    expect(semis.map((s) => [winnerOf(specs, s.teamOne)!.label, winnerOf(specs, s.teamTwo)!.label].map((l) => l.split(' · ')[1]))).toEqual([['A1 v B2', 'C1 v D2'], ['A2 v B1', 'C2 v D1']]);
    expect(specs.filter((s) => s.stage === TOURNAMENT_STAGE.THIRD)).toHaveLength(1);
  });

  it('6 and 8 groups: every first knockout game is 1st v 2nd of its partner group; halves never share a group', () => {
    for (const count of [6, 8]) {
      const specs = buildFixtures({ format: TournamentFormat.GROUPS_KNOCKOUT, teams: teams(count * 4), groups: { count, advancePerGroup: 2 }, thirdPlaceMatch: true });
      const first = specs.filter((s) => s.key.startsWith('KO-R1-'));
      const expected = Array.from({ length: count / 2 }, (_, p) => {
        const [x, y] = ['ABCDEFGH'[2 * p], 'ABCDEFGH'[2 * p + 1]];
        return [[`${x}1`, `${y}2`], [`${x}2`, `${y}1`]];
      }).flat();
      expect(first.map((s) => [sideName(s.teamOne), sideName(s.teamTwo)])).toEqual(expected);
      const semis = specs.filter((s) => s.stage === TOURNAMENT_STAGE.SF);
      expect(semis).toHaveLength(2);
      const halves = semis.map((s) => [...groupsIn(specs, s.teamOne), ...groupsIn(specs, s.teamTwo)]);
      // Each group has one team in each half.
      for (const g of 'ABCDEFGH'.slice(0, count)) expect(halves.map((h) => h.filter((x) => x === g).length)).toEqual([1, 1]);
    }
    // 6 groups: the winners of A1 v B2 and A2 v B1 go straight to the semis.
    const six = buildFixtures({ format: TournamentFormat.GROUPS_KNOCKOUT, teams: teams(24), groups: { count: 6, advancePerGroup: 2 } });
    const straight = six.filter((s) => s.stage === TOURNAMENT_STAGE.SF).flatMap((s) => [s.teamOne, s.teamTwo]).filter((side) => side.kind === 'match' && side.key.startsWith('KO-R1-'));
    expect(straight.map((side) => winnerOf(six, side)!.label.split(' · ')[1]).sort()).toEqual(['A1 v B2', 'A2 v B1']);
  });

  it('2 groups are unchanged: A1 v B2, B1 v A2 in the semis', () => {
    const specs = buildFixtures({ format: TournamentFormat.GROUPS_KNOCKOUT, teams: teams(8), groups: { count: 2, advancePerGroup: 2 }, thirdPlaceMatch: true });
    expect(koNames(specs, TOURNAMENT_STAGE.SF)).toEqual([['A1', 'B2'], ['B1', 'A2']]);
    expect(specs.filter((s) => s.stage === TOURNAMENT_STAGE.THIRD)).toHaveLength(1);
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
      { format: TournamentFormat.GROUPS_KNOCKOUT, teamCount: 12, groups: { count: 3, advancePerGroup: 2 } }, // made before odd counts were refused
      { format: TournamentFormat.GROUPS_KNOCKOUT, teamCount: 24, groups: { count: 6, advancePerGroup: 2 }, thirdPlaceMatch: true },
      { format: TournamentFormat.GROUPS_KNOCKOUT, teamCount: 32, groups: { count: 8, advancePerGroup: 2 }, thirdPlaceMatch: true },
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
    const slot = 40 * 60_000;
    const wavesOf = (id: string) =>
      specs
        .filter((s) => [s.teamOne, s.teamTwo].some((x) => x.kind === 'team' && x.team.id === id))
        .map((s) => (plan.get(s.key)!.slotStart.getTime() - new Date('2026-12-12T08:00:00.000Z').getTime()) / slot)
        .sort((a, b) => a - b);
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
          if (side.kind === 'match') expect(plan.get(side.key)!.slotStart.getTime()).toBeLessThan(p.slotStart.getTime());
          if (side.kind === 'group') {
            const groupStarts = specs.filter((g) => g.groupKey === side.groupKey).map((g) => plan.get(g.key)!.slotStart.getTime());
            expect(Math.max(...groupStarts)).toBeLessThan(p.slotStart.getTime());
          }
        }
      }
    }
  });

  it('same answer as the old shared-wave scheduler when every pitch plays every day', () => {
    let seed = 11;
    const rand = (n: number) => ((seed = (seed * 48271) % 2147483647) % n);
    const formats = [TournamentFormat.KNOCKOUT, TournamentFormat.LEAGUE, TournamentFormat.GROUPS_KNOCKOUT];
    let compared = 0;
    for (let run = 0; run < 1500; run++) {
      const format = formats[rand(3)];
      const teamCount = format === TournamentFormat.GROUPS_KNOCKOUT ? 6 + rand(19) : 2 + rand(31);
      const count = Math.max(2, Math.min(Math.floor(teamCount / 3), 2 + rand(4)));
      const groups = format === TournamentFormat.GROUPS_KNOCKOUT ? { count, advancePerGroup: 1 + rand(2) } : undefined;
      const input: ScheduleInput = {
        fixtures: buildFixtures({ format, teams: teams(teamCount), groups, thirdPlaceMatch: rand(2) === 1 }),
        pitches: Array.from({ length: 1 + rand(5) }, (_, i) => ({ bookingId: `P${i}` })),
        days: Array.from({ length: 1 + rand(4) }, (_, i) => day(`2026-12-${10 + i * 2}T${rand(2) ? '07' : '19'}:00:00.000Z`, 120 + rand(600))),
        matchLengthMin: 15 + rand(40),
        changeoverMin: rand(15),
      };
      const expected = legacySchedule(input);
      if (expected === null) {
        expect(() => schedule(input)).toThrow(ScheduleDoesNotFit);
        continue;
      }
      const actual = schedule(input);
      for (const f of input.fixtures) {
        expect([actual.get(f.key)!.bookingId, actual.get(f.key)!.slotStart.getTime()]).toEqual([expected.get(f.key)!.bookingId, expected.get(f.key)!.slotStart.getTime()]);
      }
      compared++;
    }
    expect(compared).toBeGreaterThan(500);
  });

  it('each pitch plays only on its own days and hours', () => {
    const specs = buildFixtures({ format: TournamentFormat.KNOCKOUT, teams: teams(8) });
    const sat = day('2026-12-19T08:00:00.000Z', 540); // 9–6
    const sun = day('2026-12-20T08:00:00.000Z', 540);
    const sunLate = day('2026-12-20T11:00:00.000Z', 360); // 12–6, the owner's suggestion
    const plan = schedule({
      fixtures: specs,
      pitches: [{ bookingId: 'A', days: [sat] }, { bookingId: 'B', days: [sunLate] }, { bookingId: 'C', days: [sat, sun] }],
      matchLengthMin: 30,
      changeoverMin: 10,
    });
    const inside = (p: Placement, d: { startsAt: Date; minutes: number }) =>
      p.slotStart >= d.startsAt && p.slotEnd.getTime() <= d.startsAt.getTime() + d.minutes * 60_000;
    for (const s of specs) {
      const p = plan.get(s.key)!;
      const own = { A: [sat], B: [sunLate], C: [sat, sun] }[p.bookingId as 'A' | 'B' | 'C'];
      expect(own.some((d) => inside(p, d))).toBe(true);
    }
  });

  it('fitsOn: 8-team knockout on two pitches 2–5 PM fits, on one it does not; a second pitch joining late counts', () => {
    const shape = { format: TournamentFormat.KNOCKOUT, teamCount: 8, matchLengthMin: 30, changeoverMin: 10 };
    const afternoon = day('2026-12-12T13:00:00.000Z', 180); // 2–5 PM: 4 slots
    expect(fitsOn(shape, [{ bookingId: 'A', days: [afternoon] }, { bookingId: 'B', days: [afternoon] }])).toBe(true);
    expect(fitsOn(shape, [{ bookingId: 'A', days: [afternoon] }])).toBe(false);
    // A 2:00–5:20 (5 slots), B only from 2:40: QFs 2:00 A, 2:40 A+B, 3:20 A;
    // SF 3:20 B, 4:00; final 4:40 on A.
    const longer = day('2026-12-12T13:00:00.000Z', 200);
    expect(fitsOn(shape, [{ bookingId: 'A', days: [longer] }])).toBe(false);
    expect(fitsOn(shape, [{ bookingId: 'A', days: [longer] }, { bookingId: 'B', days: [day('2026-12-12T13:40:00.000Z', 160)] }])).toBe(true);
  });
});

// The scheduler before pitches had their own days: every pitch shares the
// tournament's days, cut into waves. Kept as the reference for the test
// above, with the one deliberate change: rest is measured in time, so the
// night between two days counts as rest.
function legacySchedule(input: ScheduleInput): Map<string, Placement> | null {
  const attempt = (rest: boolean): Map<string, Placement> | null => {
    const slotMin = input.matchLengthMin + input.changeoverMin;
    const slotMs = slotMin * 60_000;
    const waves: Date[] = [];
    for (const d of input.days ?? []) {
      const count = Math.floor(d.minutes / slotMin);
      for (let w = 0; w < count; w++) waves.push(new Date(d.startsAt.getTime() + w * slotMs));
    }
    const used = waves.map(() => new Set<string>());
    const ordered = [...input.fixtures].sort((a, b) => a.phase - b.phase || a.round - b.round || a.order - b.order);
    const placed = new Map<string, Placement & { wave: number }>();
    const lastWaveOfTeam = new Map<string, number>();
    const lastWaveOfGroup = new Map<string, number>();
    const waveOfSide = (side: Side) => {
      if (side.kind === 'team') return { after: -1, teams: [side.team.id] };
      if (side.kind === 'match') return { after: placed.get(side.key)!.wave, teams: [`winner:${side.key}`] };
      return { after: lastWaveOfGroup.get(side.groupKey)!, teams: [] as string[] };
    };
    for (const f of ordered) {
      const one = waveOfSide(f.teamOne);
      const two = waveOfSide(f.teamTwo);
      const teamsIn = [...one.teams, ...two.teams];
      const restedFrom = (w: number) =>
        teamsIn.every((t) => {
          const last = lastWaveOfTeam.get(t) ?? (t.startsWith('winner:') ? placed.get(t.slice(7))?.wave : undefined);
          return last === undefined || waves[w].getTime() >= waves[last].getTime() + 2 * slotMs;
        });
      let chosen: { wave: number; bookingId: string } | null = null;
      for (const needRest of rest ? [true, false] : [false]) {
        for (let w = Math.max(one.after, two.after) + 1; w < waves.length && !chosen; w++) {
          if (needRest && !restedFrom(w)) continue;
          const free = input.pitches.find((p) => !used[w].has(p.bookingId));
          if (free) chosen = { wave: w, bookingId: free.bookingId };
        }
        if (chosen) break;
      }
      if (!chosen) return null;
      used[chosen.wave].add(chosen.bookingId);
      placed.set(f.key, { bookingId: chosen.bookingId, slotStart: waves[chosen.wave], slotEnd: new Date(waves[chosen.wave].getTime() + input.matchLengthMin * 60_000), wave: chosen.wave });
      for (const side of [f.teamOne, f.teamTwo]) if (side.kind === 'team') lastWaveOfTeam.set(side.team.id, chosen.wave);
      if (f.groupKey) lastWaveOfGroup.set(f.groupKey, Math.max(lastWaveOfGroup.get(f.groupKey) ?? -1, chosen.wave));
    }
    return placed;
  };
  return attempt(true) ?? attempt(false);
}
