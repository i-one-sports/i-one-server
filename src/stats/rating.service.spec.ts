import { Types } from 'mongoose';
import { AWARD_METHOD, AWARD_POLL_STATUS, MATCH_OUTCOME, TOURNAMENT_AWARD, TournamentAwardPoll, TournamentPlayerStat } from '@app/common';
import { RatingService, scoreRating } from './rating.service';
import { PlayerMatchStatRepository } from './player-match-stat.repository';
import { TournamentPlayerStatRepository } from './tournament-player-stat.repository';
import { TournamentAwardResultsRepository } from './tournament-accolade.repository';
import { VotesService } from '../votes/votes.service';

describe('scoreRating', () => {
  const byKey = (r: any) => Object.fromEntries(r.components.map((c: any) => [c.key, c.score]));

  it('reproduces the Forward profile design: 5.7', () => {
    // 12 sessions, 14 goals + 8 assists, 60% games won, 40% sessions won, 18% vote share
    const r = scoreRating({ sessions: 12, contributions: 22, gamesPlayed: 20, gamesWon: 12, sessionsWon: 4.8, voteShare: 0.18 });
    expect(r.rating).toBe(5.7);
    expect(byKey(r)).toEqual({ contribution: 2.1, setWin: 1.2, sessionWin: 0.6, votes: 1.2, experience: 0.6 });
  });

  it('reproduces the Defender profile design: 5.2 (clean sheets in contribution)', () => {
    // 12 sessions, 1 goal + 2 assists + 11 clean sheets, 65% games won, 60% sessions won, 15% vote share
    const r = scoreRating({ sessions: 12, contributions: 14, gamesPlayed: 20, gamesWon: 13, sessionsWon: 7.2, voteShare: 0.15 });
    expect(r.rating).toBe(5.2);
    expect(byKey(r)).toEqual({ contribution: 1.4, setWin: 1.3, sessionWin: 0.9, votes: 1.0, experience: 0.6 });
  });

  it('caps every part at its maximum: 10 is the ceiling', () => {
    const r = scoreRating({ sessions: 40, contributions: 400, gamesPlayed: 10, gamesWon: 10, sessionsWon: 40, voteShare: 0.9 });
    expect(r.rating).toBe(10);
  });

  it('no counted sessions: no rating', () => {
    expect(scoreRating({ sessions: 0, contributions: 0, gamesPlayed: 0, gamesWon: 0, sessionsWon: 0, voteShare: 0 }).rating).toBeNull();
  });
});

describe('RatingService.rating with tournament matches', () => {
  const user = new Types.ObjectId();
  const team = new Types.ObjectId();
  const day = (n: number) => new Date(Date.UTC(2026, 10, n, 18));

  // Two sessions: the player's team won both games of s1 (session won), lost s2.
  const s1 = new Types.ObjectId();
  const s2 = new Types.ObjectId();
  const sessions = [
    { _id: s2, team, lastPlayed: day(10) },
    { _id: s1, team, lastPlayed: day(5) },
  ];
  const sessionRows = [
    { session: s1, goals: 2, assists: 1, cleanSheet: false, result: MATCH_OUTCOME.WON },
    { session: s1, goals: 0, assists: 0, cleanSheet: false, result: MATCH_OUTCOME.WON },
    { session: s2, goals: 1, assists: 0, cleanSheet: false, result: MATCH_OUTCOME.LOST },
  ];
  const cup = new Types.ObjectId();
  const tRow = (n: number, result: MATCH_OUTCOME, goals = 0, cleanSheet = false, tournament = cup) =>
    ({ goals, assists: 0, cleanSheet, result, playedAt: day(n), tournament }) as unknown as TournamentPlayerStat;

  const build = (tournamentRows: TournamentPlayerStat[], recentSessions = sessions, polls: TournamentAwardPoll[] = []) => {
    const statRepository = {
      recentSessions: jest.fn().mockResolvedValue(recentSessions),
      forUserInSessions: jest.fn((_u: Types.ObjectId, ids: Types.ObjectId[]) =>
        Promise.resolve(sessionRows.filter((r) => ids.some((id) => id.equals(r.session)))),
      ),
      teamWins: jest.fn().mockResolvedValue([{ _id: { session: s1, team }, wins: 2 }]),
    };
    const votes = { voteShares: jest.fn().mockResolvedValue([0.2]) };
    const tournamentStats = { recentFor: jest.fn().mockResolvedValue(tournamentRows) };
    const awardResults = { closedFor: jest.fn().mockResolvedValue(polls) };
    return {
      service: new RatingService(
        statRepository as unknown as PlayerMatchStatRepository,
        votes as unknown as VotesService,
        tournamentStats as unknown as TournamentPlayerStatRepository,
        awardResults as unknown as TournamentAwardResultsRepository,
      ),
      statRepository,
      votes,
      awardResults,
    };
  };

  it('no tournament rows: the same numbers as sessions alone', async () => {
    const { service } = build([]);
    const r = await service.rating(user.toString());

    // Worked by hand from the session rows only.
    const expected = scoreRating({ sessions: 2, contributions: 4, gamesPlayed: 3, gamesWon: 2, sessionsWon: 1, voteShare: 0.2 });
    expect(r.rating).toBe(expected.rating);
    expect(r.components).toEqual(expected.components);
    expect(r.window).toEqual({ sessions: 2, of: 20, tournamentMatches: 0 });
    expect(r.totals).toMatchObject({ goals: 3, assists: 1, cleanSheets: 0, gamesPlayed: 3, gamesWon: 2, sessionsWon: 1 });
  });

  it('a tournament match is one unit: a game, and a session won if won', async () => {
    const { service, votes } = build([tRow(12, MATCH_OUTCOME.WON, 1), tRow(8, MATCH_OUTCOME.LOST, 0, true)]);
    const r = await service.rating(user.toString());

    expect(r.window).toEqual({ sessions: 4, of: 20, tournamentMatches: 2 });
    expect(r.totals).toMatchObject({ goals: 4, assists: 1, cleanSheets: 1, gamesPlayed: 5, gamesWon: 3, sessionsWon: 2 });
    expect(r.rating).toBe(
      scoreRating({ sessions: 4, contributions: 6, gamesPlayed: 5, gamesWon: 3, sessionsWon: 2, voteShare: 0.2 }).rating,
    );
    // Vote shares stay session-only.
    expect(votes.voteShares).toHaveBeenCalledWith(user.toString(), [s2, s1]);
  });

  it('keeps only the newest 20 units across both', async () => {
    // 20 tournament matches newer than both sessions: the sessions drop out.
    const rows = Array.from({ length: 20 }, (_, i) => tRow(11 + i, MATCH_OUTCOME.DRAWN));
    const { service, statRepository } = build(rows);
    const r = await service.rating(user.toString());

    expect(r.window).toEqual({ sessions: 20, of: 20, tournamentMatches: 20 });
    expect(statRepository.forUserInSessions).toHaveBeenCalledWith(user, []);
    expect(r.totals).toMatchObject({ gamesPlayed: 20, gamesWon: 0, sessionsWon: 0, goals: 0 });
  });

  const pottPoll = (votes: Record<string, number>, award = TOURNAMENT_AWARD.PLAYER_OF_TOURNAMENT): TournamentAwardPoll => {
    const tallies = Object.entries(votes).map(([nominee, n]) => ({ nominee: new Types.ObjectId(nominee), votes: n }));
    return {
      tournament: cup,
      status: AWARD_POLL_STATUS.CLOSED,
      ballots: [{ award, shortlist: [], result: { method: AWARD_METHOD.VOTE, votesCast: tallies.reduce((a, t) => a + t.votes, 0), tallies } }],
    } as unknown as TournamentAwardPoll;
  };

  it("a tournament's Player of the Tournament share joins the session shares (one per tournament)", async () => {
    const other = new Types.ObjectId().toString();
    const { service, awardResults } = build([tRow(12, MATCH_OUTCOME.WON), tRow(11, MATCH_OUTCOME.WON)], sessions, [pottPoll({ [user.toString()]: 5, [other]: 5 })]);
    const r = await service.rating(user.toString());

    expect(awardResults.closedFor).toHaveBeenCalledWith([cup]); // two matches, one tournament
    expect(r.totals).toMatchObject({ votesCounted: 2, voteSharePct: 35 }); // (20% + 50%) / 2
  });

  it('position awards and a vote nobody cast in are left out', async () => {
    const { service } = build([tRow(12, MATCH_OUTCOME.WON)], sessions, [pottPoll({}), pottPoll({ [user.toString()]: 3 }, TOURNAMENT_AWARD.BEST_MF)]);
    const r = await service.rating(user.toString());

    expect(r.totals).toMatchObject({ votesCounted: 1, voteSharePct: 20 });
  });

  it('no tournament polls: closedFor is asked about nothing and nothing changes', async () => {
    const { service, awardResults } = build([]);
    await service.rating(user.toString());
    expect(awardResults.closedFor).toHaveBeenCalledWith([]);
  });
});
