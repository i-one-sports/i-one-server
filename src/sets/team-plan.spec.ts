import { planTeams } from './team-plan';

const players = (n: number) => Array.from({ length: n }, (_, i) => `p${i + 1}`);

describe('planTeams', () => {
  it('15 at 4-a-side (up to 5 teams): 3 teams of 4, 3 on the bench', () => {
    const plan = planTeams(players(15), { playersPerTeam: 4, setNumber: 5 });
    expect(plan.teams.map((t) => t.length)).toEqual([4, 4, 4]);
    expect(plan.teams[0]).toEqual(['p1', 'p4', 'p7', 'p10']); // dealt in the order given
    expect(plan.bench).toEqual(['p13', 'p14', 'p15']);
  });

  it('never makes more teams than the session allows', () => {
    const plan = planTeams(players(19), { playersPerTeam: 4, setNumber: 4 });
    expect(plan.teams).toHaveLength(4);
    expect(plan.bench).toEqual(['p17', 'p18', 'p19']);
  });

  it('no team limit (setNumber 0): as many full teams as there are players for', () => {
    expect(planTeams(players(23), { playersPerTeam: 4, setNumber: 0 }).teams).toHaveLength(5);
  });

  it('a session from before players-per-team deals everyone into setNumber teams', () => {
    const plan = planTeams(players(5), { playersPerTeam: 0, setNumber: 2 });
    expect(plan.teams.map((t) => t.length)).toEqual([3, 2]);
    expect(plan.bench).toEqual([]);
  });

  it('too few for one team: no teams, everyone on the bench', () => {
    expect(planTeams(players(3), { playersPerTeam: 4, setNumber: 5 })).toEqual({ teams: [], bench: players(3) });
  });
});
