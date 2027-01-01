import { Types } from 'mongoose';
import {
  AWARD_METHOD,
  AWARD_POLL_STATUS,
  MATCH_RESULT_STATUS,
  MATCH_STATUS,
  PLAYER_POSITION,
  REFEREE_MODE,
  TOURNAMENT_AWARD,
  TOURNAMENT_STAGE,
  TournamentAwardPoll,
  TournamentStatus,
} from '@app/common';
import { NotificationOutboxService } from 'src/notifications/notification-outbox.service';
import { TournamentAccoladeRepository } from 'src/stats/tournament-accolade.repository';
import { TournamentPlayerStatRepository } from 'src/stats/tournament-player-stat.repository';
import { UserRepository } from 'src/users/users.repository';
import { TournamentMatchRepository } from '../fixtures/tournament-match.repository';
import { TournamentRefereeRepository } from '../referees/tournament-referee.repository';
import { TeamRepository } from '../teams.repository';
import { TournamentStateService } from '../tournament-state.service';
import { TournamentRepository } from '../tournaments.repository';
import { TournamentAwardPollRepository, TournamentAwardVoteRepository } from './tournament-award.repository';
import { AWARDS_WINDOW_MS, TournamentAwardsService } from './tournament-awards.service';

describe('TournamentAwardsService', () => {
  const id = () => new Types.ObjectId();
  const tid = id();
  const [teamA, teamB] = [id(), id()];
  const [ada, bayo, chidi, dayo, ref] = [id(), id(), id(), id(), id()];
  const now = new Date('2026-12-06T18:00:00Z');
  const teams = [
    { _id: teamA, name: 'A', players: [ada, bayo] },
    { _id: teamB, name: 'B', players: [chidi, dayo] },
  ];
  // Final: A beat B 2–0, Ada twice. Its 10 minutes ended a minute ago.
  const final = (over: object = {}) => ({
    _id: id(), stage: TOURNAMENT_STAGE.FINAL, teamOne: teamA, teamTwo: teamB, teamOneScore: 2, teamTwoScore: 0, winner: teamA,
    status: MATCH_STATUS.FINISHED, resultStatus: MATCH_RESULT_STATUS.CONFIRMED, reviewUntil: new Date(now.getTime() - 60_000), ...over,
  });
  const lb = (user: Types.ObjectId, team: Types.ObjectId, over: object = {}) => ({ _id: user, team, matches: 1, goals: 0, assists: 0, cleanSheets: 0, conceded: 0, wins: 0, ...over });

  let matches: object[];
  let polls: Record<string, jest.Mock>;
  let votes: Record<string, jest.Mock>;
  let accolades: { award: jest.Mock; replace: jest.Mock };
  let leaderboard: jest.Mock;
  let outbox: { enqueueMany: jest.Mock };
  let state: { publish: jest.Mock };
  let service: TournamentAwardsService;
  let tournament: object;

  beforeEach(() => {
    matches = [final()];
    tournament = { _id: tid, name: 'Lekki Cup', status: TournamentStatus.COMPLETED };
    polls = {
      createIfMissing: jest.fn().mockResolvedValue(true),
      forTournament: jest.fn(),
      close: jest.fn().mockResolvedValue(true),
      claimReminder: jest.fn().mockResolvedValue(null),
    };
    votes = { cast: jest.fn().mockResolvedValue(true), mine: jest.fn().mockResolvedValue([]), tally: jest.fn().mockResolvedValue([]), countsByAward: jest.fn().mockResolvedValue(new Map()) };
    accolades = { award: jest.fn(), replace: jest.fn() };
    leaderboard = jest.fn().mockResolvedValue([
      lb(ada, teamA, { goals: 2, wins: 1 }), lb(bayo, teamA, { cleanSheets: 1, wins: 1 }), lb(chidi, teamB, { conceded: 2 }), lb(dayo, teamB, { conceded: 2 }),
    ]);
    outbox = { enqueueMany: jest.fn().mockResolvedValue(0) };
    state = { publish: jest.fn() };
    const findById = jest.fn(() => ({ lean: () => ({ exec: () => Promise.resolve(tournament) }) }));
    service = new TournamentAwardsService(
      polls as unknown as TournamentAwardPollRepository,
      votes as unknown as TournamentAwardVoteRepository,
      accolades as unknown as TournamentAccoladeRepository,
      { leaderboard } as unknown as TournamentPlayerStatRepository,
      { findRaw: () => ({ findById }) } as unknown as TournamentRepository,
      { findActive: jest.fn().mockResolvedValue(teams) } as unknown as TeamRepository,
      { forTournament: jest.fn(() => Promise.resolve(matches)) } as unknown as TournamentMatchRepository,
      {
        acceptedFor: jest.fn().mockResolvedValue([
          { mode: REFEREE_MODE.OWN_PHONE, user: ref },
          { mode: REFEREE_MODE.OWN_PHONE, user: ada }, // also a player: counted once
          { mode: REFEREE_MODE.CAPTAIN_DEVICE, guestName: 'Musa' },
        ]),
      } as unknown as TournamentRefereeRepository,
      {
        positionsOf: jest.fn().mockResolvedValue(new Map([[ada.toString(), PLAYER_POSITION.STRIKER], [bayo.toString(), PLAYER_POSITION.DEFENDER], [chidi.toString(), PLAYER_POSITION.GOALKEEPER], [dayo.toString(), PLAYER_POSITION.MIDFIELDER]])),
        publicProfiles: jest.fn().mockResolvedValue([]),
      } as unknown as UserRepository,
      outbox as unknown as NotificationOutboxService,
      state as unknown as TournamentStateService,
    );
  });

  describe('open', () => {
    it('waits while a result can still be disputed', async () => {
      matches = [final({ reviewUntil: new Date(now.getTime() + 60_000) })];
      await expect(service.open(tid, now)).resolves.toBe(false);
      matches = [final({ resultStatus: MATCH_RESULT_STATUS.DISPUTED })];
      await expect(service.open(tid, now)).resolves.toBe(false);
      tournament = { _id: tid, status: TournamentStatus.LIVE };
      matches = [final()];
      await expect(service.open(tid, now)).resolves.toBe(false);
      expect(polls.createIfMissing).not.toHaveBeenCalled();
    });

    it('writes champions, runners-up and Golden Boot, freezes shortlists, voters = players + own-account referees', async () => {
      await expect(service.open(tid, now)).resolves.toBe(true);

      const rows = accolades.award.mock.calls[0][0];
      const of = (award: TOURNAMENT_AWARD) => rows.filter((r: { award: string }) => r.award === award).map((r: { user: Types.ObjectId }) => r.user.toString());
      expect(of(TOURNAMENT_AWARD.TOURNAMENT_WINNER)).toEqual([ada, bayo].map(String));
      expect(of(TOURNAMENT_AWARD.TOURNAMENT_RUNNER_UP)).toEqual([chidi, dayo].map(String));
      expect(of(TOURNAMENT_AWARD.GOLDEN_BOOT)).toEqual([ada.toString()]);

      const [, poll] = polls.createIfMissing.mock.calls[0];
      expect(poll.voters.map(String).sort()).toEqual([ada, bayo, chidi, dayo, ref].map(String).sort());
      expect(poll.closesAt.getTime() - now.getTime()).toBe(AWARDS_WINDOW_MS);
      expect(poll).toMatchObject({ champion: teamA, runnerUp: teamB, goldenBoot: ada, season: 2026 });
      const ballot = (a: TOURNAMENT_AWARD) => poll.ballots.find((b: { award: string }) => b.award === a).shortlist.map((n: { user: Types.ObjectId }) => n.user.toString());
      expect(ballot(TOURNAMENT_AWARD.PLAYER_OF_TOURNAMENT)[0]).toBe(ada.toString());
      expect(ballot(TOURNAMENT_AWARD.BEST_GK)).toEqual([chidi.toString()]);
      expect(ballot(TOURNAMENT_AWARD.BEST_DF)).toEqual([bayo.toString()]);
      expect(ballot(TOURNAMENT_AWARD.BEST_MF)).toEqual([dayo.toString()]);

      expect(outbox.enqueueMany.mock.calls[0][0]).toHaveLength(5);
      expect(state.publish).toHaveBeenCalledWith(tid, 'awards.updated');
    });

    it('a second caller (poll already there) sends nothing', async () => {
      polls.createIfMissing.mockResolvedValue(false);
      await expect(service.open(tid, now)).resolves.toBe(false);
      expect(outbox.enqueueMany).not.toHaveBeenCalled();
      expect(state.publish).not.toHaveBeenCalled();
    });
  });

  describe('vote', () => {
    const openPoll = (over: Partial<TournamentAwardPoll> = {}) =>
      ({
        _id: id(), tournament: tid, status: AWARD_POLL_STATUS.OPEN, voters: [ada, bayo, chidi, ref], opensAt: now,
        closesAt: new Date(Date.now() + 60_000), season: 2026,
        ballots: [{ award: TOURNAMENT_AWARD.PLAYER_OF_TOURNAMENT, shortlist: [{ user: ada, team: teamA }, { user: chidi, team: teamB }] }],
        ...over,
      }) as unknown as TournamentAwardPoll;
    const POTT = TOURNAMENT_AWARD.PLAYER_OF_TOURNAMENT;

    beforeEach(() => polls.forTournament.mockResolvedValue(openPoll()));

    it('a voter votes for someone on the shortlist', async () => {
      const view = await service.vote(tid.toString(), ref.toString(), POTT, ada.toString());
      expect(votes.cast).toHaveBeenCalledWith(expect.objectContaining({ award: POTT, voter: ref, nominee: ada }));
      expect(view.awards[0]).toMatchObject({ award: POTT, result: null });
    });

    it('refuses: not a voter, self, not shortlisted, closed', async () => {
      await expect(service.vote(tid.toString(), dayo.toString(), POTT, ada.toString())).rejects.toMatchObject({ status: 403 });
      await expect(service.vote(tid.toString(), ada.toString(), POTT, ada.toString())).rejects.toMatchObject({ status: 400 });
      await expect(service.vote(tid.toString(), ref.toString(), POTT, bayo.toString())).rejects.toMatchObject({ status: 400 });
      polls.forTournament.mockResolvedValue(openPoll({ closesAt: new Date(Date.now() - 1) }));
      await expect(service.vote(tid.toString(), ref.toString(), POTT, ada.toString())).rejects.toMatchObject({ status: 400 });
      expect(votes.cast).not.toHaveBeenCalled();
    });

    it('the same vote again is answered as before; a different one is 409', async () => {
      votes.cast.mockResolvedValue(false);
      votes.mine.mockResolvedValue([{ award: POTT, nominee: ada }]);
      await expect(service.vote(tid.toString(), ref.toString(), POTT, ada.toString())).resolves.toBeDefined();
      await expect(service.vote(tid.toString(), ref.toString(), POTT, chidi.toString())).rejects.toMatchObject({ status: 409 });
    });

    it('while open, nobody sees the tally; my own vote is shown', async () => {
      votes.mine.mockResolvedValue([{ award: POTT, nominee: chidi }]);
      votes.countsByAward.mockResolvedValue(new Map([[POTT, 2]]));
      const view = await service.view(tid.toString(), ref.toString());
      expect(view.awards[0]).toMatchObject({ votesCast: 2, myVote: chidi, canVote: false, result: null });
      expect(JSON.stringify(view)).not.toContain('voter');
    });
  });

  describe('close', () => {
    const POTT = TOURNAMENT_AWARD.PLAYER_OF_TOURNAMENT;
    const poll = () =>
      ({
        _id: id(), tournament: tid, status: AWARD_POLL_STATUS.OPEN, voters: [ada, bayo, chidi, dayo, ref], season: 2026, opensAt: now, closesAt: now,
        ballots: [
          { award: POTT, shortlist: [{ user: ada, team: teamA }, { user: chidi, team: teamB }] },
          { award: TOURNAMENT_AWARD.BEST_GK, shortlist: [{ user: chidi, team: teamB }] },
          { award: TOURNAMENT_AWARD.BEST_MF, shortlist: [] },
        ],
      }) as unknown as TournamentAwardPoll;

    it('per award: vote winner, stats leader under 40%, not awarded when empty; accolades; pushes once', async () => {
      votes.tally.mockResolvedValue([
        { _id: { award: POTT, nominee: chidi }, votes: 2 },
        { _id: { award: POTT, nominee: ada }, votes: 1 },
        { _id: { award: TOURNAMENT_AWARD.BEST_GK, nominee: chidi }, votes: 1 },
      ]);
      await expect(service.close(poll(), now)).resolves.toBe(true);

      const [, ballots] = polls.close.mock.calls[0];
      const result = (a: TOURNAMENT_AWARD) => ballots.find((b: { award: string }) => b.award === a).result;
      expect(result(POTT)).toMatchObject({ method: AWARD_METHOD.VOTE, winner: chidi, votesCast: 3 }); // 3/5 = 60%
      expect(result(TOURNAMENT_AWARD.BEST_GK)).toMatchObject({ method: AWARD_METHOD.STATS, winner: chidi, votesCast: 1 }); // 20%
      expect(result(TOURNAMENT_AWARD.BEST_MF)).toMatchObject({ method: AWARD_METHOD.NOT_AWARDED });
      expect(accolades.award.mock.calls[0][0]).toEqual([
        expect.objectContaining({ user: chidi, award: POTT, method: AWARD_METHOD.VOTE, team: teamB }),
        expect.objectContaining({ user: chidi, award: TOURNAMENT_AWARD.BEST_GK, method: AWARD_METHOD.STATS }),
      ]);
      expect(outbox.enqueueMany).toHaveBeenCalledTimes(1);
      expect(state.publish).toHaveBeenCalledWith(tid, 'awards.updated');
    });

    it('already closed by another server: no pushes', async () => {
      polls.close.mockResolvedValue(false);
      await expect(service.close(poll(), now)).resolves.toBe(false);
      expect(outbox.enqueueMany).not.toHaveBeenCalled();
    });
  });

  it('reminds each poll once, only voters with awards left to vote in', async () => {
    const p = { _id: id(), tournament: tid, voters: [ada, ref], closesAt: new Date(now.getTime() + 3600_000), ballots: [{ award: TOURNAMENT_AWARD.PLAYER_OF_TOURNAMENT, shortlist: [{ user: ada }] }] };
    polls.claimReminder.mockResolvedValueOnce(p).mockResolvedValue(null);
    votes.mine.mockImplementation((_poll: Types.ObjectId, v: Types.ObjectId) => Promise.resolve(v.equals(ref) ? [{}] : []));
    await expect(service.remindDue(now)).resolves.toBe(1);
    expect(outbox.enqueueMany.mock.calls[0][0].map((i: { params: { targetUserId: string } }) => i.params.targetUserId)).toEqual([ada.toString()]);
  });

  describe('refreshPodium (a corrected result)', () => {
    const poll = (over: object = {}) => ({ tournament: tid, champion: teamA, runnerUp: teamB, goldenBoot: ada, season: 2026, ...over });
    beforeEach(() => {
      polls.setPodium = jest.fn();
    });

    it('does nothing before voting opened', async () => {
      polls.forTournament.mockResolvedValue(null);
      await expect(service.refreshPodium(tournament as never, [final()] as never)).resolves.toBe(false);
      expect(accolades.replace).not.toHaveBeenCalled();
    });

    it('does nothing when the podium is the same', async () => {
      polls.forTournament.mockResolvedValue(poll());
      await expect(service.refreshPodium(tournament as never, [final()] as never)).resolves.toBe(false);
      expect(accolades.replace).not.toHaveBeenCalled();
      expect(polls.setPodium).not.toHaveBeenCalled();
    });

    it('the final flipped: champions, runners-up and the poll follow, and the new champions hear it', async () => {
      polls.forTournament.mockResolvedValue(poll());
      // The goal was B's: B won 2–1; Chidi now tops the scoring.
      leaderboard.mockResolvedValue([lb(ada, teamA, { goals: 1 }), lb(bayo, teamA), lb(chidi, teamB, { goals: 2, wins: 1 }), lb(dayo, teamB, { wins: 1 })]);
      const flipped = final({ teamOneScore: 1, teamTwoScore: 2, winner: teamB });
      const organiser = id();
      tournament = { ...tournament, organizer: organiser };
      await expect(service.refreshPodium(tournament as never, [flipped] as never)).resolves.toBe(true);

      const [tour, awards, rows] = accolades.replace.mock.calls[0];
      expect(tour).toBe(tid);
      expect(awards).toEqual([TOURNAMENT_AWARD.TOURNAMENT_WINNER, TOURNAMENT_AWARD.TOURNAMENT_RUNNER_UP, TOURNAMENT_AWARD.GOLDEN_BOOT]);
      const of = (award: TOURNAMENT_AWARD) => rows.filter((r: { award: string }) => r.award === award).map((r: { user: Types.ObjectId }) => r.user.toString());
      expect(of(TOURNAMENT_AWARD.TOURNAMENT_WINNER)).toEqual([chidi, dayo].map(String));
      expect(of(TOURNAMENT_AWARD.TOURNAMENT_RUNNER_UP)).toEqual([ada, bayo].map(String));
      expect(of(TOURNAMENT_AWARD.GOLDEN_BOOT)).toEqual([chidi.toString()]);
      expect(polls.setPodium).toHaveBeenCalledWith(tid, { champion: teamB, runnerUp: teamA, goldenBoot: chidi });

      const sent = outbox.enqueueMany.mock.calls.flatMap(([items]) => items);
      expect(sent.map((n: { params: { targetUserId: string } }) => n.params.targetUserId)).toEqual([chidi, dayo, organiser].map(String));
      expect(sent.every((n: { options: { dedupeKey: string } }) => n.options.dedupeKey.includes(`champion-${teamB}`))).toBe(true);
    });

    it('only the Golden Boot moved: no champion push', async () => {
      polls.forTournament.mockResolvedValue(poll());
      leaderboard.mockResolvedValue([lb(ada, teamA, { goals: 1, wins: 1 }), lb(bayo, teamA, { goals: 2, wins: 1 }), lb(chidi, teamB), lb(dayo, teamB)]);
      await expect(service.refreshPodium(tournament as never, [final()] as never)).resolves.toBe(true);
      expect(polls.setPodium).toHaveBeenCalledWith(tid, { champion: teamA, runnerUp: teamB, goldenBoot: bayo });
      expect(outbox.enqueueMany).not.toHaveBeenCalled();
    });
  });
});
