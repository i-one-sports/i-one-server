import { Types } from 'mongoose';
import { AWARD_METHOD, MATCH_RESULT_STATUS, MATCH_STATUS, PLAYER_POSITION, Team, TOURNAMENT_AWARD, TOURNAMENT_STAGE, TournamentMatch } from '@app/common';
import { decide, goldenBoot, PlayerLine, shortlist } from './awards';
import { podium } from './tournament-awards.service';

const line = (user: string, over: Partial<PlayerLine> = {}): PlayerLine => ({
  user, team: 't1', matches: 3, goals: 0, assists: 0, cleanSheets: 0, conceded: 0, wins: 0, ...over,
});
const users = (ps: PlayerLine[]) => ps.map((p) => p.user);
const teamMatches = new Map([['t1', 3], ['t2', 4]]);

describe('shortlist', () => {
  it('Player of the Tournament: top 5 by goals + assists + clean sheets, then goals', () => {
    const players = [
      line('a', { goals: 3 }), line('b', { assists: 4 }), line('c', { goals: 2, assists: 2 }), line('d', { cleanSheets: 1 }),
      line('e', { goals: 1 }), line('f', { goals: 1, assists: 1 }), line('g'),
    ];
    expect(users(shortlist(TOURNAMENT_AWARD.PLAYER_OF_TOURNAMENT, players, teamMatches))).toEqual(['c', 'b', 'a', 'f', 'e']) // e beats d on goals;
  });

  it('Best GK: keepers only, clean sheets then fewest conceded per match, top 3', () => {
    const gk = PLAYER_POSITION.GOALKEEPER;
    const players = [
      line('a', { position: gk, cleanSheets: 1, conceded: 6, matches: 3 }),
      line('b', { position: gk, cleanSheets: 1, conceded: 2, matches: 3 }),
      line('c', { position: gk, cleanSheets: 2, conceded: 9 }),
      line('d', { position: gk }),
      line('e', { position: PLAYER_POSITION.DEFENDER, cleanSheets: 3 }),
    ];
    expect(users(shortlist(TOURNAMENT_AWARD.BEST_GK, players, teamMatches))).toEqual(['c', 'b', 'a']);
  });

  it('Best DF: clean sheets then goals + assists; Best MF: goals + assists then team wins', () => {
    const df = PLAYER_POSITION.DEFENDER;
    const mf = PLAYER_POSITION.MIDFIELDER;
    const players = [
      line('a', { position: df, cleanSheets: 1, goals: 2 }), line('b', { position: df, cleanSheets: 1, goals: 3 }),
      line('c', { position: mf, goals: 1, wins: 1 }), line('d', { position: mf, assists: 1, wins: 3 }), line('e', { position: mf, goals: 2 }),
    ];
    expect(users(shortlist(TOURNAMENT_AWARD.BEST_DF, players, teamMatches))).toEqual(['b', 'a']);
    expect(users(shortlist(TOURNAMENT_AWARD.BEST_MF, players, teamMatches))).toEqual(['e', 'd', 'c']);
  });

  it('only players with at least half their team\'s matches; nobody of that position → empty', () => {
    const players = [line('a', { team: 't2', matches: 1, goals: 9 }), line('b', { team: 't2', matches: 2, goals: 1 })];
    expect(users(shortlist(TOURNAMENT_AWARD.PLAYER_OF_TOURNAMENT, players, teamMatches))).toEqual(['b']);
    expect(shortlist(TOURNAMENT_AWARD.BEST_GK, players, teamMatches)).toEqual([]);
  });

  it('a full tie is settled by user id, never by database order', () => {
    expect(users(shortlist(TOURNAMENT_AWARD.PLAYER_OF_TOURNAMENT, [line('b', { goals: 1 }), line('a', { goals: 1 })], teamMatches))).toEqual(['a', 'b']);
  });
});

describe('goldenBoot', () => {
  it('most goals → most assists → fewer matches', () => {
    expect(goldenBoot([line('a', { goals: 3, assists: 1, matches: 4 }), line('b', { goals: 3, assists: 1, matches: 3 }), line('c', { goals: 2, assists: 5 })])?.user).toBe('b');
  });
  it('nobody scored → no Golden Boot', () => {
    expect(goldenBoot([line('a', { assists: 2 })])).toBeNull();
    expect(goldenBoot([])).toBeNull();
  });
});

describe('decide', () => {
  const votes = (o: Record<string, number>) => new Map(Object.entries(o));

  it('the most votes wins when at least 40% voted', () => {
    expect(decide(['a', 'b', 'c'], votes({ b: 3, a: 1 }), 10)).toEqual({
      method: AWARD_METHOD.VOTE, winner: 'b', votesCast: 4,
      tallies: [{ nominee: 'b', votes: 3 }, { nominee: 'a', votes: 1 }, { nominee: 'c', votes: 0 }],
    });
  });

  it('under 40% turnout → the stats leader wins, "by stats"', () => {
    expect(decide(['a', 'b'], votes({ b: 3 }), 10)).toMatchObject({ method: AWARD_METHOD.STATS, winner: 'a', votesCast: 3 });
    expect(decide(['a', 'b'], votes({}), 10)).toMatchObject({ method: AWARD_METHOD.STATS, winner: 'a', votesCast: 0 });
  });

  it('a tie in votes → the higher stats rank', () => {
    expect(decide(['a', 'b', 'c'], votes({ c: 2, b: 2 }), 5)).toMatchObject({ method: AWARD_METHOD.VOTE, winner: 'b' });
  });

  it('an empty shortlist → not awarded', () => {
    expect(decide([], votes({}), 10)).toEqual({ method: AWARD_METHOD.NOT_AWARDED, winner: null, votesCast: 0, tallies: [] });
  });
});

describe('podium', () => {
  const [t1, t2, t3] = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()];
  const teams = [t1, t2, t3].map((_id, i) => ({ _id, name: `T${i}`, seed: i + 1 }) as unknown as Team);
  const m = (stage: TOURNAMENT_STAGE, one: Types.ObjectId, two: Types.ObjectId, a: number, b: number, winner: Types.ObjectId | null) =>
    ({ _id: new Types.ObjectId(), stage, teamOne: one, teamTwo: two, teamOneScore: a, teamTwoScore: b, winner, status: MATCH_STATUS.FINISHED, resultStatus: MATCH_RESULT_STATUS.CONFIRMED }) as unknown as TournamentMatch;

  it('knockout: the final winner and loser (penalties count)', () => {
    expect(podium([m(TOURNAMENT_STAGE.SF, t1, t3, 1, 0, t1), m(TOURNAMENT_STAGE.FINAL, t1, t2, 1, 1, t2)], teams)).toEqual({ champion: t2, runnerUp: t1 });
  });

  it('league: the top two of the table', () => {
    const matches = [
      m(TOURNAMENT_STAGE.LEAGUE, t1, t2, 0, 2, t2), m(TOURNAMENT_STAGE.LEAGUE, t2, t3, 1, 0, t2), m(TOURNAMENT_STAGE.LEAGUE, t3, t1, 0, 1, t1),
    ];
    expect(podium(matches, teams)).toEqual({ champion: t2, runnerUp: t1 });
  });
});
