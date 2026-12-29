import { planTeams } from './team-plan';

const players = (n: number) => Array.from({ length: n }, (_, i) => `p${i + 1}`);

describe('planTeams', () => {
  it('14 at 4-a-side: Teams 1–3 of 4, and the last 2 to arrive are Team 4, still short', () => {
    const plan = planTeams(players(14), { playersPerTeam: 4, setNumber: 0 });
    expect(plan.teams.map((t) => t.length)).toEqual([4, 4, 4, 2]);
    expect(plan.full).toBe(3);
    expect(plan.teams[0]).toEqual(['p1', 'p4', 'p7', 'p10']); // full teams dealt in the order given
    expect(plan.teams[3]).toEqual(['p13', 'p14']);
    expect(plan.bench).toEqual([]);
  });

  it('a whole number of teams: no short team', () => {
    const plan = planTeams(players(16), { playersPerTeam: 4, setNumber: 0 });
    expect(plan.teams.map((t) => t.length)).toEqual([4, 4, 4, 4]);
    expect(plan.full).toBe(4);
  });

  it('an older session (up to 5 teams): 15 at 4-a-side is 3 full teams and a short Team 4', () => {
    const plan = planTeams(players(15), { playersPerTeam: 4, setNumber: 5 });
    expect(plan.teams.map((t) => t.length)).toEqual([4, 4, 4, 3]);
    expect(plan.full).toBe(3);
  });

  it('an older session at its team limit: players over it get no team', () => {
    const plan = planTeams(players(19), { playersPerTeam: 4, setNumber: 4 });
    expect(plan.teams.map((t) => t.length)).toEqual([4, 4, 4, 4]);
    expect(plan.bench).toEqual(['p17', 'p18', 'p19']);
  });

  it('a session from before players-per-team deals everyone into setNumber teams', () => {
    const plan = planTeams(players(5), { playersPerTeam: 0, setNumber: 2 });
    expect(plan.teams.map((t) => t.length)).toEqual([3, 2]);
    expect(plan.full).toBe(2);
  });

  it('too few for one full team: no teams', () => {
    expect(planTeams(players(3), { playersPerTeam: 4, setNumber: 0 })).toEqual({ teams: [], full: 0, bench: players(3) });
  });

  it('one full team and 3 more: 2 teams, but only 1 full (not enough to play)', () => {
    const plan = planTeams(players(7), { playersPerTeam: 4, setNumber: 0 });
    expect(plan.teams.map((t) => t.length)).toEqual([4, 3]);
    expect(plan.full).toBe(1);
  });
});
