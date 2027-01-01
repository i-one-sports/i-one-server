import { FEEDER_RESULT, TOURNAMENT_STAGE, TournamentFormat } from '@app/common';
import { groupSizes, pairsGroups } from '../schedule/estimate';

// Pure: who plays whom, and what feeds what. No database, no clock.
// Teams come in seed order (index 0 = seed 1). Matches are identified by a
// `key` here; the service turns keys into ids when it saves them.

export interface SeededTeam {
  id: string;
  seed: number; // 1 = strongest
}

export type Side =
  | { kind: 'team'; team: SeededTeam }
  | { kind: 'match'; key: string; result: FEEDER_RESULT }
  | { kind: 'group'; groupKey: string; place: number };

export interface FixtureSpec {
  key: string;
  stage: TOURNAMENT_STAGE;
  round: number; // within the stage
  order: number; // within the round
  label: string;
  groupKey?: string;
  teamOne: Side;
  teamTwo: Side;
  // Scheduling order across the whole tournament: every match of an earlier
  // phase is played before any of a later one where dependencies need it.
  phase: number;
}

export interface FixtureInput {
  format: TournamentFormat;
  teams: SeededTeam[]; // seed order
  groups?: { count: number; advancePerGroup: number };
  thirdPlaceMatch?: boolean;
}

const GROUP_KEYS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

export function buildFixtures(input: FixtureInput): FixtureSpec[] {
  const teams = [...input.teams].sort((a, b) => a.seed - b.seed);
  switch (input.format) {
    case TournamentFormat.KNOCKOUT:
      return knockout(teams.map((team): Side => ({ kind: 'team', team })), 'KO', input.thirdPlaceMatch === true, 1);
    case TournamentFormat.LEAGUE:
      return league(teams);
    case TournamentFormat.GROUPS_KNOCKOUT:
      return groupsThenKnockout(teams, input.groups!, input.thirdPlaceMatch === true);
  }
}

// ─── Seeding helpers ───────────────────────────────────────────────────────

// Standard bracket order of seeds: size 8 → [1,8,4,5,2,7,3,6], so 1 and 2
// can only meet in the final, 1–4 not before the semis, and so on.
export function bracketOrder(size: number): number[] {
  let order = [1];
  while (order.length < size) {
    const next = order.length * 2 + 1;
    order = order.flatMap((s) => [s, next - s]);
  }
  return order;
}

export const nextPowerOfTwo = (n: number) => 2 ** Math.ceil(Math.log2(Math.max(2, n)));

// Serpentine: seeds 1..g into groups A..g, the next g back from g to A, …
// keeping each group within its size.
export function serpentine(teams: SeededTeam[], count: number): SeededTeam[][] {
  const sizes = groupSizes(teams.length, count);
  const groups: SeededTeam[][] = sizes.map(() => []);
  let forward = true;
  let i = 0;
  while (i < teams.length) {
    const order = forward ? [...groups.keys()] : [...groups.keys()].reverse();
    for (const g of order) {
      if (i >= teams.length) break;
      if (groups[g].length < sizes[g]) groups[g].push(teams[i++]);
    }
    forward = !forward;
  }
  return groups;
}

// Round robin by the circle method: rounds of pairs (indexes into `n` items);
// an odd count gives one item a bye each round.
export function roundRobin(n: number): Array<Array<[number, number]>> {
  const ids: Array<number | null> = Array.from({ length: n }, (_, i) => i);
  if (ids.length % 2) ids.push(null);
  const m = ids.length;
  const rounds: Array<Array<[number, number]>> = [];
  let ring = ids.slice(1);
  for (let r = 0; r < m - 1; r++) {
    const line = [ids[0], ...ring];
    const pairs: Array<[number, number]> = [];
    for (let i = 0; i < m / 2; i++) {
      const a = line[i];
      const b = line[m - 1 - i];
      if (a === null || b === null) continue;
      // Alternate who is "home" so nobody is always teamOne.
      pairs.push(r % 2 ? [b, a] : [a, b]);
    }
    rounds.push(pairs);
    ring = [ring[ring.length - 1], ...ring.slice(0, -1)];
  }
  return rounds;
}

// ─── Formats ───────────────────────────────────────────────────────────────

function stageFor(teamsInRound: number): TOURNAMENT_STAGE {
  if (teamsInRound <= 2) return TOURNAMENT_STAGE.FINAL;
  if (teamsInRound <= 4) return TOURNAMENT_STAGE.SF;
  if (teamsInRound <= 8) return TOURNAMENT_STAGE.QF;
  if (teamsInRound <= 16) return TOURNAMENT_STAGE.R16;
  return TOURNAMENT_STAGE.R32;
}

const STAGE_NAME: Record<TOURNAMENT_STAGE, string> = {
  [TOURNAMENT_STAGE.FINAL]: 'Final',
  [TOURNAMENT_STAGE.SF]: 'Semi-final',
  [TOURNAMENT_STAGE.QF]: 'Quarter-final',
  [TOURNAMENT_STAGE.R16]: 'Round of 16',
  [TOURNAMENT_STAGE.R32]: 'Round of 32',
  [TOURNAMENT_STAGE.THIRD]: 'Third place',
  [TOURNAMENT_STAGE.GROUP]: 'Group',
  [TOURNAMENT_STAGE.LEAGUE]: 'Matchday',
};

const sideLabel = (side: Side): string | null => {
  if (side.kind === 'team') return String(side.team.seed);
  if (side.kind === 'group') return `${side.groupKey}${side.place}`;
  return null;
};

// A knockout of `entrants` (seed order). Not a power of 2 → the top entrants
// get byes (no bye matches; they start in round 2). `firstPhase` = where it
// sits in the scheduling order.
export function knockout(entrants: Side[], prefix: string, thirdPlace: boolean, firstPhase: number): FixtureSpec[] {
  const size = nextPowerOfTwo(entrants.length);
  const order = bracketOrder(size);
  // Current round's slots in bracket order: an entrant, or null for a bye.
  let slots: Array<Side | null> = order.map((seed) => (seed <= entrants.length ? entrants[seed - 1] : null));
  avoidSameGroup(slots);

  const specs: FixtureSpec[] = [];
  let round = 1;
  let teamsInRound = size;
  let semis: FixtureSpec[] = [];
  while (slots.length > 1) {
    const stage = stageFor(teamsInRound);
    const next: Array<Side | null> = [];
    let n = 0;
    for (let i = 0; i < slots.length; i += 2) {
      const a = slots[i];
      const b = slots[i + 1];
      if (!a || !b) {
        next.push(a ?? b); // bye: straight through
        continue;
      }
      n++;
      const key = `${prefix}-R${round}-M${n}`;
      const seeds = [sideLabel(a), sideLabel(b)];
      const name = stage === TOURNAMENT_STAGE.FINAL ? 'Final' : `${STAGE_NAME[stage]} ${n}`;
      specs.push({
        key,
        stage,
        round,
        order: n,
        label: seeds[0] && seeds[1] ? `${name} · ${seeds[0]} v ${seeds[1]}` : name,
        teamOne: a,
        teamTwo: b,
        phase: firstPhase + round - 1,
      });
      next.push({ kind: 'match', key, result: FEEDER_RESULT.WINNER });
    }
    if (stage === TOURNAMENT_STAGE.SF) semis = specs.filter((s) => s.stage === TOURNAMENT_STAGE.SF && s.key.startsWith(`${prefix}-R${round}-`));
    slots = next;
    teamsInRound /= 2;
    round++;
  }

  if (thirdPlace && semis.length === 2) {
    const final = specs[specs.length - 1];
    specs.splice(specs.length - 1, 0, {
      key: `${prefix}-THIRD`,
      stage: TOURNAMENT_STAGE.THIRD,
      round: final.round,
      order: 1,
      label: 'Third place',
      teamOne: { kind: 'match', key: semis[0].key, result: FEEDER_RESULT.LOSER },
      teamTwo: { kind: 'match', key: semis[1].key, result: FEEDER_RESULT.LOSER },
      phase: final.phase,
    });
    final.order = 2;
  }
  return specs;
}

// Knockout entrants from groups: keep two teams of the same group apart in
// round 1 where a swap with another pair fixes it.
function avoidSameGroup(slots: Array<Side | null>): void {
  const groupOf = (s: Side | null) => (s?.kind === 'group' ? s.groupKey : null);
  const clash = (i: number) => {
    const a = groupOf(slots[i]);
    return a !== null && a === groupOf(slots[i + 1]);
  };
  for (let i = 0; i < slots.length; i += 2) {
    if (!clash(i)) continue;
    for (let j = 0; j < slots.length; j += 2) {
      if (j === i || !slots[j + 1]) continue;
      [slots[i + 1], slots[j + 1]] = [slots[j + 1], slots[i + 1]];
      if (!clash(i) && !clash(j)) break;
      [slots[i + 1], slots[j + 1]] = [slots[j + 1], slots[i + 1]]; // undo, try the next pair
    }
  }
}

function league(teams: SeededTeam[]): FixtureSpec[] {
  return roundRobin(teams.length).flatMap((pairs, r) =>
    pairs.map(([a, b], i) => ({
      key: `L-R${r + 1}-M${i + 1}`,
      stage: TOURNAMENT_STAGE.LEAGUE,
      round: r + 1,
      order: i + 1,
      label: `Matchday ${r + 1}`,
      teamOne: { kind: 'team', team: teams[a] } as Side,
      teamTwo: { kind: 'team', team: teams[b] } as Side,
      phase: r + 1,
    })),
  );
}

function groupsThenKnockout(teams: SeededTeam[], groups: { count: number; advancePerGroup: number }, thirdPlace: boolean): FixtureSpec[] {
  const drawn = serpentine(teams, groups.count);
  const specs: FixtureSpec[] = [];
  let lastPhase = 0;
  drawn.forEach((members, g) => {
    const groupKey = GROUP_KEYS[g];
    roundRobin(members.length).forEach((pairs, r) => {
      pairs.forEach(([a, b], i) => {
        specs.push({
          key: `G${groupKey}-R${r + 1}-M${i + 1}`,
          stage: TOURNAMENT_STAGE.GROUP,
          round: r + 1,
          order: i + 1,
          label: `Group ${groupKey} · Matchday ${r + 1}`,
          groupKey,
          teamOne: { kind: 'team', team: members[a] },
          teamTwo: { kind: 'team', team: members[b] },
          phase: r + 1,
        });
        lastPhase = Math.max(lastPhase, r + 1);
      });
    });
  });

  if (pairsGroups(groups)) return [...specs, ...paired(drawn.length, thirdPlace, lastPhase + 1)];

  // Group winners first (A1, B1, …), then runners-up (A2, B2, …): with the
  // bracket order this crosses groups (A1 v D2, B1 v C2 …).
  const entrants: Side[] = [];
  for (let place = 1; place <= groups.advancePerGroup; place++) {
    drawn.forEach((_, g) => entrants.push({ kind: 'group', groupKey: GROUP_KEYS[g], place }));
  }
  return [...specs, ...knockout(entrants, 'KO', thirdPlace, lastPhase + 1)];
}

// See pairsGroups. Round 1: each two groups play both ways, A1 v B2 and
// A2 v B1 (then C and D, …). The A1 v B2 games go in the top half of the
// draw and the A2 v B1 games in the bottom, so two teams from the same group
// can only meet again in the final. 6 groups: 6 winners, so the winners of
// the first two games (A1 v B2, A2 v B1) get byes into the semi-finals.
function paired(count: number, thirdPlace: boolean, firstPhase: number): FixtureSpec[] {
  const stage = stageFor(nextPowerOfTwo(count * 2));
  const group = (g: number, place: number): Side => ({ kind: 'group', groupKey: GROUP_KEYS[g], place });
  const game = (one: [number, number], two: [number, number], n: number): FixtureSpec => ({
    key: `KO-R1-M${n}`,
    stage,
    round: 1,
    order: n,
    label: `${STAGE_NAME[stage]} ${n} · ${GROUP_KEYS[one[0]]}${one[1]} v ${GROUP_KEYS[two[0]]}${two[1]}`,
    teamOne: group(...one),
    teamTwo: group(...two),
    phase: firstPhase,
  });
  const top: FixtureSpec[] = [];
  const bottom: FixtureSpec[] = [];
  for (let g = 0; g < count; g += 2) {
    top.push(game([g, 1], [g + 1, 2], top.length + bottom.length + 1));
    bottom.push(game([g, 2], [g + 1, 1], top.length + bottom.length + 1));
  }
  // Seeds for the next rounds: the top half's seeds go to `top`, in order.
  const size = nextPowerOfTwo(count);
  const half = bracketOrder(size).slice(0, size / 2).filter((s) => s <= count).sort((a, b) => a - b);
  const seeds = new Array<FixtureSpec>(count);
  let t = 0;
  let b = 0;
  for (let s = 1; s <= count; s++) seeds[s - 1] = half.includes(s) ? top[t++] : bottom[b++];
  const winners = seeds.map((m): Side => ({ kind: 'match', key: m.key, result: FEEDER_RESULT.WINNER }));
  return [...top.flatMap((m, i) => [m, bottom[i]]), ...knockout(winners, 'KO-N', thirdPlace, firstPhase + 1)];
}
