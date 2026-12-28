// How a session's players are split into teams. A full session gets every
// team (`setNumber` of them) with everyone in, as before. A session locked
// 20 min before kick-off with fewer players gets as many full teams as it
// can — players ÷ players per team, rounded down — and the rest sit on the
// bench (subs).
//
// Players are dealt in join order, one per team in turn:
// 15 players at 4-a-side → Teams 1–3 of 4, 3 on the bench.
export const MIN_TEAMS = 2;

export interface TeamPlan {
  teams: string[][];
  bench: string[];
}

export function planTeams(
  members: string[],
  { full, playersPerTeam, setNumber }: { full: boolean; playersPerTeam: number; setNumber: number },
): TeamPlan {
  const teamCount = full ? setNumber : Math.min(setNumber, Math.floor(members.length / Math.max(playersPerTeam || 0, 1)));
  if (teamCount <= 0) return { teams: [], bench: members };
  const playing = full ? members : members.slice(0, teamCount * playersPerTeam);
  const teams: string[][] = Array.from({ length: teamCount }, () => []);
  playing.forEach((player, i) => teams[i % teamCount].push(player));
  return { teams, bench: members.slice(playing.length) };
}
