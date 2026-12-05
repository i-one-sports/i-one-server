import { standings } from './standings';

const teams = ['A', 'B', 'C', 'D'].map((id, i) => ({ id, seed: i + 1 }));
const r = (teamOne: string, a: number, teamTwo: string, b: number) => ({ teamOne, teamTwo, teamOneScore: a, teamTwoScore: b });

describe('standings', () => {
  it('3 for a win, 1 for a draw; played, goals and difference', () => {
    const table = standings(teams, [r('A', 2, 'B', 0), r('C', 1, 'D', 1), r('A', 1, 'C', 1)]);
    expect(table.map((t) => [t.teamId, t.points, t.played, t.goalDifference])).toEqual([
      ['A', 4, 2, 2],
      ['C', 2, 2, 0],
      ['D', 1, 1, 0],
      ['B', 0, 1, -2],
    ]);
    expect(table[0]).toMatchObject({ position: 1, won: 1, drawn: 1, lost: 0, goalsFor: 3, goalsAgainst: 1 });
  });

  it('points → goal difference → goals scored', () => {
    // B and C both 3 pts; B +2, C +1. D and A level on points and GD; D scored more.
    const table = standings(teams, [r('B', 3, 'A', 1), r('C', 2, 'D', 1), r('D', 2, 'A', 2)]);
    expect(table.map((t) => t.teamId)).toEqual(['B', 'C', 'D', 'A']);
  });

  it('head-to-head decides between teams level on points, goal difference and goals', () => {
    // A: L 0-1 B, W 2-0 C, D 0-0 D → 4 pts, 2–1. B: W 1-0 A, D 1-1 C → 4 pts, 2–1.
    // Level on everything; B beat A, so B is above A even though A is seeded higher.
    const table = standings(teams, [r('B', 1, 'A', 0), r('A', 2, 'C', 0), r('A', 0, 'D', 0), r('B', 1, 'C', 1)]);
    const a = table.find((t) => t.teamId === 'A')!;
    const b = table.find((t) => t.teamId === 'B')!;
    expect([a.points, a.goalDifference, a.goalsFor]).toEqual([b.points, b.goalDifference, b.goalsFor]);
    expect(b.position).toBeLessThan(a.position);
  });

  it('still level after head-to-head (or nothing played) → seed', () => {
    const three = teams.slice(0, 3);
    // A 1-0 C, B 1-0 A, C 1-0 B: all 3 pts, 1–1, and level in the mini-table too.
    expect(standings(three, [r('A', 1, 'C', 0), r('B', 1, 'A', 0), r('C', 1, 'B', 0)]).map((t) => t.teamId)).toEqual(['A', 'B', 'C']);
    expect(standings(teams, []).map((t) => t.teamId)).toEqual(['A', 'B', 'C', 'D']);
  });
});
