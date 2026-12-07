import { Injectable } from '@nestjs/common';
import { Types } from 'mongoose';
import { MATCH_OUTCOME, TOURNAMENT_AWARD, TournamentPlayerStat } from '@app/common';
import { PlayerMatchStatRepository } from './player-match-stat.repository';
import { TournamentPlayerStatRepository } from './tournament-player-stat.repository';
import { TournamentAwardResultsRepository } from './tournament-accolade.repository';
import { VotesService } from 'src/votes/votes.service';

// The player rating (out of 10), from the profile designs. Every part is
// "how far toward its cap", times its weight. Same weights for every
// position; clean sheets only ever exist on defenders' rows, so a
// defender's contribution includes them and everyone else's doesn't.
export const RATING = {
  WINDOW_SESSIONS: 20,
  CONTRIBUTION: { max: 3.5, capPerSession: 3 }, // goals + assists (+ clean sheets) per session
  SET_WIN: { max: 2 }, // games won / games played
  SESSION_WIN: { max: 1.5 }, // sessions where the player's team won the most games
  VOTES: { max: 2, capShare: 0.3 }, // average share of Player of the Session votes
  EXPERIENCE: { max: 1 }, // sessions played / WINDOW_SESSIONS
} as const;

const round1 = (n: number) => Math.round(n * 10) / 10;
const part = (fraction: number, max: number) => Math.min(Math.max(fraction, 0), 1) * max;

export interface RatingInputs {
  sessions: number; // counted sessions in the window
  contributions: number; // goals + assists + clean sheets
  gamesPlayed: number;
  gamesWon: number;
  sessionsWon: number;
  voteShare: number; // average share of votes, 0–1
}

// The formula on its own, so it can be checked against the designs.
export function scoreRating(i: RatingInputs) {
  const perSession = i.sessions ? i.contributions / i.sessions : 0;
  const setWinPct = i.gamesPlayed ? i.gamesWon / i.gamesPlayed : 0;
  const sessionWinPct = i.sessions ? i.sessionsWon / i.sessions : 0;
  const components = [
    { key: 'contribution', score: part(perSession / RATING.CONTRIBUTION.capPerSession, RATING.CONTRIBUTION.max), max: RATING.CONTRIBUTION.max },
    { key: 'setWin', score: part(setWinPct, RATING.SET_WIN.max), max: RATING.SET_WIN.max },
    { key: 'sessionWin', score: part(sessionWinPct, RATING.SESSION_WIN.max), max: RATING.SESSION_WIN.max },
    { key: 'votes', score: part(i.voteShare / RATING.VOTES.capShare, RATING.VOTES.max), max: RATING.VOTES.max },
    { key: 'experience', score: part(i.sessions / RATING.WINDOW_SESSIONS, RATING.EXPERIENCE.max), max: RATING.EXPERIENCE.max },
  ];
  return {
    rating: i.sessions ? round1(components.reduce((n, c) => n + c.score, 0)) : null,
    perSession,
    setWinPct,
    sessionWinPct,
    components: components.map((c) => ({ ...c, score: round1(c.score) })),
  };
}

// Built only from counted (officiated, not disputed) match rows, over the
// player's last 20 "units", newest first: a session with such a match, or a
// tournament match (each counts like one session, and like one set: one game
// played, won if it was won). Calculated on every request, so there's
// nothing stored to go stale. With no tournament matches this is exactly the
// session-only rating.
@Injectable()
export class RatingService {
  constructor(
    private readonly statRepository: PlayerMatchStatRepository,
    private readonly votes: VotesService,
    private readonly tournamentStats: TournamentPlayerStatRepository,
    private readonly awardResults: TournamentAwardResultsRepository,
  ) {}

  async rating(userId: string) {
    const user = new Types.ObjectId(userId);

    // The last 20 units, newest first: sessions and tournament matches.
    const [recentSessions, recentTournament] = await Promise.all([
      this.statRepository.recentSessions(user, RATING.WINDOW_SESSIONS),
      this.tournamentStats.recentFor(user, RATING.WINDOW_SESSIONS),
    ]);
    const units = [
      ...recentSessions.map((s) => ({ at: new Date(s.lastPlayed).getTime(), session: s, match: null })),
      ...recentTournament.map((m) => ({ at: new Date(m.playedAt).getTime(), session: null, match: m })),
    ]
      .sort((a, b) => b.at - a.at)
      .slice(0, RATING.WINDOW_SESSIONS);
    const recent = units.flatMap((u) => (u.session ? [u.session] : []));
    const tournamentRows = units.flatMap((u) => (u.match ? [u.match] : []));
    const sessionIds = recent.map((s) => s._id);
    const sessions = units.length;

    const [rows, teamWins, sessionShares, tournamentShares] = await Promise.all([
      this.statRepository.forUserInSessions(user, sessionIds),
      this.teamWinsBySession(sessionIds),
      this.votes.voteShares(userId, sessionIds),
      this.tournamentVoteShares(userId, tournamentRows),
    ]);
    const shares = [...sessionShares, ...tournamentShares];

    const goals = rows.reduce((n, r) => n + (r.goals ?? 0), 0) + tournamentRows.reduce((n, r) => n + r.goals, 0);
    const assists = rows.reduce((n, r) => n + (r.assists ?? 0), 0) + tournamentRows.reduce((n, r) => n + r.assists, 0);
    const cleanSheets = rows.filter((r) => r.cleanSheet === true).length + tournamentRows.filter((r) => r.cleanSheet).length;
    const tournamentWins = tournamentRows.filter((r) => r.result === MATCH_OUTCOME.WON).length;
    const gamesPlayed = rows.length + tournamentRows.length;
    const gamesWon = rows.filter((r) => r.result === MATCH_OUTCOME.WON).length + tournamentWins;

    // A session counts as won only if the player's team won strictly more
    // games than every other team in it. A tie for most: nobody.
    // A tournament match won counts as a session won.
    const sessionsWon =
      recent.filter(({ _id, team }) => {
        const wins = teamWins.get(_id.toString()) ?? new Map<string, number>();
        const mine = wins.get(team.toString()) ?? 0;
        return mine > 0 && [...wins].every(([t, w]) => t === team.toString() || w < mine);
      }).length + tournamentWins;

    const voteShare = shares.length ? shares.reduce((a, b) => a + b, 0) / shares.length : 0;
    const scored = scoreRating({
      sessions,
      contributions: goals + assists + cleanSheets,
      gamesPlayed,
      gamesWon,
      sessionsWon,
      voteShare,
    });

    return {
      userId,
      // null until the player has a counted session.
      rating: scored.rating,
      window: { sessions, of: RATING.WINDOW_SESSIONS, tournamentMatches: tournamentRows.length },
      totals: {
        goals,
        assists,
        cleanSheets,
        gamesPlayed,
        gamesWon,
        contributionsPerSession: round1(scored.perSession),
        setWinPct: round1(scored.setWinPct * 100),
        sessionsWon,
        sessionWinPct: round1(scored.sessionWinPct * 100),
        voteSharePct: round1(voteShare * 100),
        votesCounted: shares.length,
      },
      components: scored.components,
    };
  }

  // One share per tournament in the window: the player's share of its Player
  // of the Tournament votes. Closed votes with at least one vote cast only,
  // whatever the turnout (as sessions).
  private async tournamentVoteShares(userId: string, rows: TournamentPlayerStat[]): Promise<number[]> {
    const ids = [...new Map(rows.map((r) => [r.tournament.toString(), r.tournament])).values()];
    const polls = await this.awardResults.closedFor(ids);
    return polls.flatMap((poll) => {
      const result = poll.ballots.find((b) => b.award === TOURNAMENT_AWARD.PLAYER_OF_TOURNAMENT)?.result;
      if (!result?.votesCast) return [];
      const mine = result.tallies.find((t) => t.nominee.toString() === userId)?.votes ?? 0;
      return [mine / result.votesCast];
    });
  }

  // session -> team -> games won, across every team in each session (counted
  // matches only).
  private async teamWinsBySession(sessionIds: Types.ObjectId[]) {
    const wins = await this.statRepository.teamWins(sessionIds);
    const bySession = new Map<string, Map<string, number>>();
    for (const { _id, wins: n } of wins) {
      const key = _id.session.toString();
      if (!bySession.has(key)) bySession.set(key, new Map());
      bySession.get(key).set(_id.team.toString(), n);
    }
    return bySession;
  }
}
