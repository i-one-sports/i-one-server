import { Types } from 'mongoose';
import { MATCH_OUTCOME, MATCH_RESULT_STATUS, MATCH_STATUS, PLAYER_POSITION, TournamentMatch, TournamentPlayerStat } from '@app/common';
import { TournamentPlayerStatRepository } from 'src/stats/tournament-player-stat.repository';
import { UserRepository } from 'src/users/users.repository';
import { TeamRepository } from '../teams.repository';
import { TournamentRepository } from '../tournaments.repository';
import { TournamentMatchRepository } from '../fixtures/tournament-match.repository';
import { TournamentStatsService } from './tournament-stats.service';

describe('TournamentStatsService', () => {
  const id = () => new Types.ObjectId();
  const tournament = id();
  const [teamOne, teamTwo] = [id(), id()];
  const [ada, bayo, chidi, dayo] = [id(), id(), id(), id()];
  const squads = new Map([
    [teamOne.toString(), { _id: teamOne, players: [ada, bayo] }],
    [teamTwo.toString(), { _id: teamTwo, players: [chidi, dayo] }],
  ]);
  const positions = new Map<string, string>([
    [ada.toString(), PLAYER_POSITION.STRIKER],
    [bayo.toString(), PLAYER_POSITION.DEFENDER],
    [chidi.toString(), PLAYER_POSITION.GOALKEEPER],
    [dayo.toString(), PLAYER_POSITION.MIDFIELDER],
  ]);

  // 2–0 to team one: Ada twice (one assisted by Bayo).
  const match = (over: Partial<TournamentMatch> = {}) =>
    ({
      _id: id(),
      tournament,
      teamOne,
      teamTwo,
      teamOneScore: 2,
      teamTwoScore: 0,
      winner: teamOne,
      status: MATCH_STATUS.FINISHED,
      resultStatus: MATCH_RESULT_STATUS.PENDING_CONFIRMATION,
      endedAt: new Date('2026-12-05T17:00:00Z'),
      slotEnd: new Date('2026-12-05T17:00:00Z'),
      goalScorers: [
        { player: ada, team: teamOne, assistedBy: bayo },
        { player: ada, team: teamOne },
      ],
      ...over,
    }) as unknown as TournamentMatch;

  let stats: { syncMatch: jest.Mock; voidMatch: jest.Mock; removeMatch: jest.Mock; appearancesOf: jest.Mock };
  let teamReads: jest.Mock;
  let updateOne: jest.Mock;
  let current: TournamentMatch | null;
  let service: TournamentStatsService;

  beforeEach(() => {
    stats = { syncMatch: jest.fn(), voidMatch: jest.fn(), removeMatch: jest.fn(), appearancesOf: jest.fn().mockResolvedValue([]) };
    updateOne = jest.fn(() => ({ exec: jest.fn() }));
    const matches = { findOne: jest.fn(() => Promise.resolve(current)), findRaw: () => ({ updateOne }) };
    // One read for every squad it needs.
    teamReads = jest.fn((q: { _id: { $in: Types.ObjectId[] } }) => ({
      select: () => ({ lean: () => ({ exec: () => Promise.resolve(q._id.$in.map((t) => squads.get(t.toString())).filter(Boolean)) }) }),
    }));
    const teams = { findRaw: () => ({ find: teamReads }) };
    const users = { positionsOf: jest.fn().mockResolvedValue(positions) };
    service = new TournamentStatsService(
      stats as unknown as TournamentPlayerStatRepository,
      matches as unknown as TournamentMatchRepository,
      teams as unknown as TeamRepository,
      users as unknown as UserRepository,
      {} as TournamentRepository,
    );
  });

  const rowsWritten = (): Array<Partial<TournamentPlayerStat>> => stats.syncMatch.mock.calls[0][1];
  const rowOf = (u: Types.ObjectId) => rowsWritten().find((r) => r.user!.equals(u))!;

  it('a counted result: one row per squad player with goals, assists, clean sheets and result', async () => {
    current = match();
    await service.sync(current._id as Types.ObjectId);

    expect(stats.syncMatch).toHaveBeenCalledWith(current._id, expect.any(Array));
    expect(rowsWritten()).toHaveLength(4);
    expect(rowOf(ada)).toMatchObject({ goals: 2, assists: 0, conceded: 0, result: MATCH_OUTCOME.WON, side: 'teamOne', season: 2026, cleanSheet: false });
    expect(rowOf(bayo)).toMatchObject({ goals: 0, assists: 1, cleanSheet: true, result: MATCH_OUTCOME.WON }); // defender, nil conceded
    expect(rowOf(chidi)).toMatchObject({ conceded: 2, cleanSheet: false, result: MATCH_OUTCOME.LOST, team: teamTwo });
    expect(rowOf(dayo)).toMatchObject({ goals: 0, assists: 0, result: MATCH_OUTCOME.LOST });
    expect(updateOne).toHaveBeenCalledWith({ _id: current._id }, { $set: { statsSyncedAt: expect.any(Date) } }, { timestamps: false });
  });

  it('a knockout draw won on penalties: WON for the shootout winner, LOST for the other side', async () => {
    current = match({ teamOneScore: 1, teamTwoScore: 1, winner: teamTwo, goalScorers: [] } as Partial<TournamentMatch>);
    await service.sync(current._id as Types.ObjectId);

    expect(rowOf(chidi)).toMatchObject({ result: MATCH_OUTCOME.WON, goals: 0 });
    expect(rowOf(ada)).toMatchObject({ result: MATCH_OUTCOME.LOST });
  });

  it('a group draw: DRAWN for both', async () => {
    current = match({ teamOneScore: 0, teamTwoScore: 0, winner: undefined, goalScorers: [] } as Partial<TournamentMatch>);
    await service.sync(current._id as Types.ObjectId);

    expect(rowsWritten().every((r) => r.result === MATCH_OUTCOME.DRAWN)).toBe(true);
    expect(rowOf(chidi).cleanSheet).toBe(true); // keeper, nil conceded
  });

  it('confirmed counts the same as pending confirmation', async () => {
    current = match({ resultStatus: MATCH_RESULT_STATUS.CONFIRMED });
    await service.sync(current._id as Types.ObjectId);
    expect(stats.syncMatch).toHaveBeenCalled();
  });

  it('a disputed result is voided, not removed', async () => {
    current = match({ resultStatus: MATCH_RESULT_STATUS.DISPUTED });
    await service.sync(current._id as Types.ObjectId);

    expect(stats.voidMatch).toHaveBeenCalledWith(current._id);
    expect(stats.syncMatch).not.toHaveBeenCalled();
  });

  it('a walkover or an unfinished match leaves no rows', async () => {
    current = match({ walkover: true } as Partial<TournamentMatch>);
    await service.sync(current._id as Types.ObjectId);
    current = match({ status: MATCH_STATUS.LIVE } as Partial<TournamentMatch>);
    await service.sync(current._id as Types.ObjectId);

    expect(stats.removeMatch).toHaveBeenCalledTimes(2);
    expect(stats.syncMatch).not.toHaveBeenCalled();
  });

  it('a re-sync (a correction) keeps who played, not today\'s squad', async () => {
    const m = match();
    // Synced before: Ada and Bayo for team one, Chidi alone for team two.
    // Since then Bayo left and Dayo joined team two.
    stats.appearancesOf.mockResolvedValue([
      { user: ada, side: 'teamOne' },
      { user: bayo, side: 'teamOne' },
      { user: chidi, side: 'teamTwo' },
    ]);
    await expect(service.appearances(m)).resolves.toEqual({ teamOne: [ada, bayo].map(String), teamTwo: [chidi.toString()] });
    expect(teamReads).not.toHaveBeenCalled();
  });

  it('first sync without a sheet: the squads, read in one query; with both sheets: no reads', async () => {
    await expect(service.appearances(match())).resolves.toEqual({ teamOne: [ada, bayo].map(String), teamTwo: [chidi, dayo].map(String) });
    expect(teamReads).toHaveBeenCalledTimes(1);

    const sheet = (starters: Types.ObjectId[]) => ({ lockedAt: new Date(), starters, subs: [] });
    teamReads.mockClear();
    stats.appearancesOf.mockClear();
    const sheets = match({ lineups: { teamOne: sheet([ada]), teamTwo: sheet([dayo]) } } as unknown as Partial<TournamentMatch>);
    await expect(service.appearances(sheets)).resolves.toEqual({ teamOne: [ada.toString()], teamTwo: [dayo.toString()] });
    expect(teamReads).not.toHaveBeenCalled();
    expect(stats.appearancesOf).not.toHaveBeenCalled();
  });

  // Fix #9: a player who left the team keeps their numbers, marked.
  it('leaderboard: one read each for names and squads; a player no longer in the squad is marked leftTeam', async () => {
    const chainOf = <T>(v: T) => ({ select: () => ({ lean: () => ({ exec: () => Promise.resolve(v) }) }) });
    const rows = [
      { _id: ada, team: teamOne, matches: 2, goals: 3, assists: 0, cleanSheets: 0, wins: 2 },
      { _id: bayo, team: teamOne, matches: 1, goals: 1, assists: 1, cleanSheets: 0, wins: 1 },
    ];
    const userFind = jest.fn(() => chainOf([{ _id: ada, nickname: 'ada9' }, { _id: bayo, nickname: 'bayo' }]));
    // Bayo has since left team one.
    const squadFind = jest.fn(() => chainOf([{ _id: teamOne, players: [ada] }]));
    const board = new TournamentStatsService(
      { leaderboard: jest.fn().mockResolvedValue(rows) } as unknown as TournamentPlayerStatRepository,
      {} as TournamentMatchRepository,
      { findRaw: () => ({ find: squadFind }) } as unknown as TeamRepository,
      { findRaw: () => ({ find: userFind }) } as unknown as UserRepository,
      { findRaw: () => ({ findById: () => chainOf({ _id: tournament, status: 'LIVE' }) }) } as unknown as TournamentRepository,
    );
    const { players } = await board.leaderboard(tournament.toString());
    expect(players).toEqual([
      expect.objectContaining({ position: 1, user: { _id: ada, nickname: 'ada9' }, team: teamOne.toString(), leftTeam: false, goals: 3 }),
      expect.objectContaining({ position: 2, user: { _id: bayo, nickname: 'bayo' }, team: teamOne.toString(), leftTeam: true, goals: 1 }),
    ]);
    expect(userFind).toHaveBeenCalledTimes(1);
    expect(squadFind).toHaveBeenCalledTimes(1);
  });

  it('syncQuietly never throws', async () => {
    current = match();
    stats.syncMatch.mockRejectedValue(new Error('db down'));
    await expect(service.syncQuietly(current._id as Types.ObjectId)).resolves.toBeUndefined();
  });
});
