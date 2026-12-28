// How a session's players are split into teams: as many full teams as there
// are players for — players ÷ players per team, rounded down, at most
// `setNumber` when the session has one — and the rest sit on the bench.
// Sessions from before players-per-team existed (`playersPerTeam` 0) deal
// everyone into `setNumber` teams, as they always did.
//
// Players are dealt in the order given (check-in order, or join order when
// nobody checked in), one per team in turn:
// 15 players at 4-a-side → Teams 1–3 of 4, 3 on the bench.
export const MIN_TEAMS = 2;

export interface TeamPlan {
  teams: string[][];
  bench: string[];
}

export function planTeams(players: string[], { playersPerTeam, setNumber }: { playersPerTeam: number; setNumber: number }): TeamPlan {
  const legacy = !(playersPerTeam > 0);
  const fits = legacy ? setNumber : Math.floor(players.length / playersPerTeam);
  const teamCount = setNumber > 0 ? Math.min(setNumber, fits) : fits;
  if (!(teamCount > 0)) return { teams: [], bench: players };
  const playing = legacy ? players : players.slice(0, teamCount * playersPerTeam);
  const teams: string[][] = Array.from({ length: teamCount }, () => []);
  playing.forEach((player, i) => teams[i % teamCount].push(player));
  return { teams, bench: players.slice(playing.length) };
}
