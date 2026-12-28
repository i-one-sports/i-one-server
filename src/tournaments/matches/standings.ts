import { MATCH_RESULT_STATUS, MATCH_STATUS, Team, TournamentMatch, TOURNAMENT_STAGE } from '@app/common';

// Pure: a league or group table. Win 3, draw 1, loss 0. Order: points →
// goal difference → goals scored → head-to-head among the teams still tied
// (points, then goal difference, in the matches between them) → seed.

export interface StandingTeam {
  id: string;
  seed: number;
}

export interface Result {
  teamOne: string;
  teamTwo: string;
  teamOneScore: number;
  teamTwoScore: number;
}

export interface StandingRow {
  teamId: string;
  seed: number;
  position: number;
  played: number;
  won: number;
  drawn: number;
  lost: number;
  goalsFor: number;
  goalsAgainst: number;
  goalDifference: number;
  points: number;
}

type Tally = Omit<StandingRow, 'position'>;

function tally(teams: StandingTeam[], results: Result[]): Map<string, Tally> {
  const rows = new Map<string, Tally>(
    teams.map((t) => [t.id, { teamId: t.id, seed: t.seed, played: 0, won: 0, drawn: 0, lost: 0, goalsFor: 0, goalsAgainst: 0, goalDifference: 0, points: 0 }]),
  );
  for (const r of results) {
    const one = rows.get(r.teamOne);
    const two = rows.get(r.teamTwo);
    if (!one || !two) continue; // a result involving a team outside this table
    for (const [row, gf, ga] of [[one, r.teamOneScore, r.teamTwoScore], [two, r.teamTwoScore, r.teamOneScore]] as const) {
      row.played++;
      row.goalsFor += gf;
      row.goalsAgainst += ga;
      row.goalDifference = row.goalsFor - row.goalsAgainst;
      if (gf > ga) {
        row.won++;
        row.points += 3;
      } else if (gf === ga) {
        row.drawn++;
        row.points += 1;
      } else {
        row.lost++;
      }
    }
  }
  return rows;
}

export function standings(teams: StandingTeam[], results: Result[]): StandingRow[] {
  const rows = [...tally(teams, results).values()];
  const key = (r: Tally) => `${r.points}|${r.goalDifference}|${r.goalsFor}`;
  rows.sort((a, b) => b.points - a.points || b.goalDifference - a.goalDifference || b.goalsFor - a.goalsFor);

  // Break ties on the first three with a mini-table of the matches between them.
  const ordered: Tally[] = [];
  for (let i = 0; i < rows.length; ) {
    let j = i + 1;
    while (j < rows.length && key(rows[j]) === key(rows[i])) j++;
    const tied = rows.slice(i, j);
    if (tied.length > 1) {
      const ids = new Set(tied.map((t) => t.teamId));
      const mini = tally(
        tied.map((t) => ({ id: t.teamId, seed: t.seed })),
        results.filter((r) => ids.has(r.teamOne) && ids.has(r.teamTwo)),
      );
      tied.sort((a, b) => {
        const ma = mini.get(a.teamId)!;
        const mb = mini.get(b.teamId)!;
        return mb.points - ma.points || mb.goalDifference - ma.goalDifference || a.seed - b.seed;
      });
    }
    ordered.push(...tied);
    i = j;
  }
  return ordered.map((r, i) => ({ ...r, position: i + 1 }));
}

// ─── Tables from tournament matches ────────────────────────────────────────
// Only finished, undisputed results count.
export const isCounted = (m: TournamentMatch) => m.status === MATCH_STATUS.FINISHED && m.resultStatus !== MATCH_RESULT_STATUS.DISPUTED;

export function tableFor(matches: TournamentMatch[]): StandingRow[] {
  const seeds = new Map<string, number>();
  for (const m of matches) {
    if (m.teamOne) seeds.set(m.teamOne.toString(), m.teamOneSeed ?? 99);
    if (m.teamTwo) seeds.set(m.teamTwo.toString(), m.teamTwoSeed ?? 99);
  }
  return standings(
    [...seeds.entries()].map(([id, seed]) => ({ id, seed })),
    matches.filter(isCounted).map((m) => ({
      teamOne: m.teamOne!.toString(),
      teamTwo: m.teamTwo!.toString(),
      teamOneScore: m.teamOneScore,
      teamTwoScore: m.teamTwoScore,
    })),
  );
}

export interface StandingTable {
  groupKey: string | null;
  rows: Array<StandingRow & { name: string }>;
}

// The league table, or one table per group (empty for a straight knockout).
export function tablesFor(matches: TournamentMatch[], teams: Team[]): StandingTable[] {
  const names = new Map(teams.map((team) => [team._id.toString(), team.name]));
  const withNames = (rows: StandingRow[]) => rows.map((r) => ({ ...r, name: names.get(r.teamId) ?? 'Team' }));
  const league = matches.filter((m) => m.stage === TOURNAMENT_STAGE.LEAGUE);
  if (league.length) return [{ groupKey: null, rows: withNames(tableFor(league)) }];
  const keys = [...new Set(matches.filter((m) => m.groupKey).map((m) => m.groupKey!))].sort();
  return keys.map((groupKey) => ({ groupKey, rows: withNames(tableFor(matches.filter((m) => m.groupKey === groupKey))) }));
}
