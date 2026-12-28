import { planTeams } from './team-plan';

const players = (n: number) => Array.from({ length: n }, (_, i) => `p${i + 1}`);

describe('planTeams', () => {
  it('locked with 15 at 4-a-side (max 5 teams): 3 teams of 4, 3 on the bench', () => {
    const plan = planTeams(players(15), { full: false, playersPerTeam: 4, setNumber: 5 });
    expect(plan.teams.map((t) => t.length)).toEqual([4, 4, 4]);
    expect(plan.teams[0]).toEqual(['p1', 'p4', 'p7', 'p10']); // dealt in join order
    expect(plan.bench).toEqual(['p13', 'p14', 'p15']);
  });

  it('never makes more teams than the session has', () => {
    const plan = planTeams(players(19), { full: false, playersPerTeam: 4, setNumber: 4 });
    expect(plan.teams).toHaveLength(4);
    expect(plan.bench).toEqual(['p17', 'p18', 'p19']);
  });

  it('a full session deals everyone into every team, as before', () => {
    const plan = planTeams(players(10), { full: true, playersPerTeam: 5, setNumber: 2 });
    expect(plan.teams.map((t) => t.length)).toEqual([5, 5]);
    expect(plan.bench).toEqual([]);
  });

  it('too few for one team: no teams, everyone on the bench', () => {
    expect(planTeams(players(3), { full: false, playersPerTeam: 4, setNumber: 5 })).toEqual({ teams: [], bench: players(3) });
  });
});
