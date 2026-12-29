// How a session's players are split into teams: as many full teams as there
// are players for (players ÷ players per team, rounded down, at most
// `setNumber` when an older session has one). The players left over are a
// team too, still short, at the back of the queue: sessions have no subs.
// When its game comes up it borrows players from teams not in that game
// (see MatchesService.lendPlayer). Sessions from before players-per-team
// existed (`playersPerTeam` 0) deal everyone into `setNumber` teams, as
// they always did.
//
// Full teams are dealt in the order given (check-in order, or join order when
// nobody checked in), one per team in turn; the last to arrive make up the
// short team: 14 players at 4-a-side → Teams 1–3 of 4 and Team 4 of 2.
export const MIN_TEAMS = 2;

export interface TeamPlan {
  teams: string[][];
  // How many of `teams` are full. At least MIN_TEAMS are needed to play.
  full: number;
  // Players with no team: only when an older session's `setNumber` cap is reached.
  bench: string[];
}

export function planTeams(players: string[], { playersPerTeam, setNumber }: { playersPerTeam: number; setNumber: number }): TeamPlan {
  if (!(playersPerTeam > 0)) {
    if (!(setNumber > 0)) return { teams: [], full: 0, bench: players };
    const teams: string[][] = Array.from({ length: setNumber }, () => []);
    players.forEach((player, i) => teams[i % setNumber].push(player));
    return { teams, full: setNumber, bench: [] };
  }

  const fits = Math.floor(players.length / playersPerTeam);
  const full = setNumber > 0 ? Math.min(setNumber, fits) : fits;
  if (!(full > 0)) return { teams: [], full: 0, bench: players };

  const teams: string[][] = Array.from({ length: full }, () => []);
  players.slice(0, full * playersPerTeam).forEach((player, i) => teams[i % full].push(player));
  const left = players.slice(full * playersPerTeam);
  // Room for one more team (no cap, or under it): the leftovers are it.
  if (left.length > 0 && !(setNumber > 0 && full >= setNumber)) {
    return { teams: [...teams, left.slice(0, playersPerTeam)], full, bench: left.slice(playersPerTeam) };
  }
  return { teams, full, bench: left };
}
