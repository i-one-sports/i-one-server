import { AWARD_METHOD, PLAYER_POSITION, TOURNAMENT_AWARD, VotedAward } from '@app/common';

// Pure award rules (context doc §9). No database, no clock.

export interface PlayerLine {
  user: string;
  team: string;
  position?: PLAYER_POSITION; // profile position when voting opens
  matches: number;
  goals: number;
  assists: number;
  cleanSheets: number;
  conceded: number;
  wins: number;
}

export const MIN_TURNOUT = 0.4;
// Shortlisted only if they played at least half their team's matches.
const MIN_SHARE_OF_TEAM_MATCHES = 0.5;

type Compare = (a: PlayerLine, b: PlayerLine) => number;
const desc = (f: (p: PlayerLine) => number): Compare => (a, b) => f(b) - f(a);
const asc = (f: (p: PlayerLine) => number): Compare => (a, b) => f(a) - f(b);
// Last resort so the order never depends on the database: user id.
const byId: Compare = (a, b) => (a.user < b.user ? -1 : a.user > b.user ? 1 : 0);
const chain = (...cs: Compare[]): Compare => (a, b) => {
  for (const c of [...cs, byId]) {
    const d = c(a, b);
    if (d) return d;
  }
  return 0;
};

const ga = (p: PlayerLine) => p.goals + p.assists;
const contribution = (p: PlayerLine) => p.goals + p.assists + p.cleanSheets;
const concededPerMatch = (p: PlayerLine) => (p.matches ? p.conceded / p.matches : Number.POSITIVE_INFINITY);

const RULES: Record<VotedAward, { size: number; position?: PLAYER_POSITION; order: Compare }> = {
  [TOURNAMENT_AWARD.PLAYER_OF_TOURNAMENT]: {
    size: 5,
    order: chain(desc(contribution), desc((p) => p.goals), desc((p) => p.assists), asc((p) => p.matches)),
  },
  [TOURNAMENT_AWARD.BEST_GK]: {
    size: 3,
    position: PLAYER_POSITION.GOALKEEPER,
    order: chain(desc((p) => p.cleanSheets), asc(concededPerMatch)),
  },
  [TOURNAMENT_AWARD.BEST_DF]: {
    size: 3,
    position: PLAYER_POSITION.DEFENDER,
    order: chain(desc((p) => p.cleanSheets), desc(ga)),
  },
  [TOURNAMENT_AWARD.BEST_MF]: {
    size: 3,
    position: PLAYER_POSITION.MIDFIELDER,
    order: chain(desc(ga), desc((p) => p.wins)),
  },
};

// The shortlist for a voted award, in stats order (first = the stats leader).
// `teamMatches`: counted matches per team id.
export function shortlist(award: VotedAward, players: PlayerLine[], teamMatches: Map<string, number>): PlayerLine[] {
  const rule = RULES[award];
  return players
    .filter((p) => p.matches > 0 && p.matches >= MIN_SHARE_OF_TEAM_MATCHES * (teamMatches.get(p.team) ?? 0))
    .filter((p) => !rule.position || p.position === rule.position)
    .sort(rule.order)
    .slice(0, rule.size);
}

// Most goals → most assists → fewer matches. Nobody scored → no Golden Boot.
export function goldenBoot(players: PlayerLine[]): PlayerLine | null {
  const [top] = [...players].sort(chain(desc((p) => p.goals), desc((p) => p.assists), asc((p) => p.matches)));
  return top && top.goals > 0 ? top : null;
}

export interface BallotOutcome {
  method: AWARD_METHOD;
  winner: string | null;
  votesCast: number;
  tallies: Array<{ nominee: string; votes: number }>;
}

// Closes one award. Under 40% of voters voting in it → the stats leader wins
// ("by stats"). A tie in votes → the higher stats rank (shortlist order).
export function decide(shortlisted: string[], votes: Map<string, number>, voterCount: number): BallotOutcome {
  if (!shortlisted.length) return { method: AWARD_METHOD.NOT_AWARDED, winner: null, votesCast: 0, tallies: [] };
  const rank = new Map(shortlisted.map((u, i) => [u, i]));
  const tallies = shortlisted
    .map((nominee) => ({ nominee, votes: votes.get(nominee) ?? 0 }))
    .sort((a, b) => b.votes - a.votes || rank.get(a.nominee)! - rank.get(b.nominee)!);
  const votesCast = tallies.reduce((n, t) => n + t.votes, 0);
  const enough = voterCount > 0 && votesCast > 0 && votesCast / voterCount >= MIN_TURNOUT;
  return enough
    ? { method: AWARD_METHOD.VOTE, winner: tallies[0].nominee, votesCast, tallies }
    : { method: AWARD_METHOD.STATS, winner: shortlisted[0], votesCast, tallies };
}
