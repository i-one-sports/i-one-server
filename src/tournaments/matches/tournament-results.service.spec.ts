import { Types, UpdateQuery } from 'mongoose';
import {
  FEEDER_RESULT,
  MATCH_DECIDED_BY,
  MATCH_EVENT_TYPE,
  MATCH_RESULT_STATUS,
  MATCH_STATUS,
  TOURNAMENT_STAGE,
  TournamentCorrectionKind,
  TournamentMatch,
  TournamentStatus,
} from '@app/common';
import { TeamRepository } from '../teams.repository';
import { TournamentRepository } from '../tournaments.repository';
import { TournamentStateService } from '../tournament-state.service';
import { TournamentAnnouncer } from '../tournament-announcer';
import { TournamentMatchRepository } from '../fixtures/tournament-match.repository';
import { TournamentStatsService } from '../stats/tournament-stats.service';
import { TournamentAwardsService } from '../awards/tournament-awards.service';
import { TournamentRefereeRepository } from '../referees/tournament-referee.repository';
import { TournamentMatchEventService } from './tournament-match-event.service';
import { TournamentResultsService } from './tournament-results.service';

// Organiser corrections after full time (fix #8: the announced winner follows
// a corrected score; fix #11: goals and assists can be added, changed, removed).
describe('TournamentResultsService corrections', () => {
  const id = () => new Types.ObjectId();
  const tid = id();
  const organiser = id();
  const [teamA, teamB, teamC, teamD] = [id(), id(), id(), id()];
  const [ada, bayo, chidi, dayo] = [id(), id(), id(), id()];

  type M = TournamentMatch & { _id: Types.ObjectId };
  const match = (over: Partial<TournamentMatch> = {}): M =>
    ({
      _id: id(),
      tournament: tid,
      stage: TOURNAMENT_STAGE.FINAL,
      label: 'Final',
      teamOne: teamA,
      teamTwo: teamB,
      teamOneScore: 0,
      teamTwoScore: 0,
      status: MATCH_STATUS.FINISHED,
      resultStatus: MATCH_RESULT_STATUS.CONFIRMED,
      scoreVersion: 0,
      goalScorers: [],
      events: [],
      ...over,
    }) as M;
  const goalEvent = (eventId: string, team: 'teamOne' | 'teamTwo', scorer?: Types.ObjectId) => ({
    eventId, type: MATCH_EVENT_TYPE.GOAL, team, scorer, recordedByUser: id(), referee: null, at: new Date(),
  });

  let t: { _id: Types.ObjectId; organizer: Types.ObjectId; status: TournamentStatus };
  let all: M[];
  let writes: Array<{ filter: Record<string, unknown>; update: UpdateQuery<TournamentMatch>; options: Record<string, unknown> }>;
  let fillSide: jest.Mock;
  let forTournament: jest.Mock;
  let publish: jest.Mock;
  let emit: jest.Mock;
  let refreshPodium: jest.Mock;
  let syncMatch: jest.Mock;
  let appearances: jest.Mock;
  let service: TournamentResultsService;

  // Applies the guarded write the way Mongo would, enough for these tests.
  const apply = (m: M, update: UpdateQuery<TournamentMatch>): M => {
    const next = { ...m, ...Object.fromEntries(Object.entries(update.$set ?? {}).filter(([k]) => !k.startsWith('events.'))) } as M;
    next.scoreVersion = (m.scoreVersion ?? 0) + 1;
    return next;
  };

  beforeEach(() => {
    t = { _id: tid, organizer: organiser, status: TournamentStatus.COMPLETED };
    writes = [];
    forTournament = jest.fn(() => Promise.resolve(all.map((m) => ({ ...m }))));
    fillSide = jest.fn().mockResolvedValue(true);
    publish = jest.fn();
    emit = jest.fn();
    refreshPodium = jest.fn().mockResolvedValue(true);
    syncMatch = jest.fn().mockResolvedValue(undefined);
    appearances = jest.fn().mockResolvedValue({ teamOne: [ada, bayo].map(String), teamTwo: [chidi, dayo].map(String) });
    const findOneAndUpdate = jest.fn((filter: Record<string, unknown>, update: UpdateQuery<TournamentMatch>, options: Record<string, unknown>) => {
      writes.push({ filter, update, options });
      const m = all.find((x) => x._id.equals(filter._id as Types.ObjectId));
      return { lean: () => ({ exec: () => Promise.resolve(m ? apply(m, update) : null) }) };
    });
    const tournamentFind = jest.fn(() => ({ lean: () => ({ exec: () => Promise.resolve(t) }) }));
    service = new TournamentResultsService(
      { findRaw: () => ({ findById: tournamentFind }) } as unknown as TournamentRepository,
      {} as TeamRepository,
      { forTournament, fillSide, findRaw: () => ({ findOneAndUpdate }) } as unknown as TournamentMatchRepository,
      { publish, transition: jest.fn().mockResolvedValue(null) } as unknown as TournamentStateService,
      {} as TournamentAnnouncer,
      {} as TournamentRefereeRepository,
      { syncMatch, appearances, syncQuietly: jest.fn() } as unknown as TournamentStatsService,
      { refreshPodium, openQuietly: jest.fn() } as unknown as TournamentAwardsService,
      { emit } as unknown as TournamentMatchEventService,
    );
  });

  describe('the final: a goal recorded for the wrong team (the Discovery Park final)', () => {
    let final: M;
    beforeEach(() => {
      // Recorded 1–0 to A (Ada); it was B's goal, by Chidi.
      final = match({
        teamOneScore: 1, winner: teamA, decidedBy: MATCH_DECIDED_BY.NORMAL_TIME, scoreVersion: 3,
        goalScorers: [{ player: ada, team: 'teamOne', eventId: 'g1' }], events: [goalEvent('g1', 'teamOne', ada)],
      });
      all = [final];
    });

    it('moving the goal flips the winner, re-does the podium, sends one snapshot and the stream event', async () => {
      const res = await service.changeGoal(tid.toString(), final._id.toString(), organiser.toString(), 'g1', { team: 'teamTwo', playerId: chidi.toString(), expectedScoreVersion: 3 });

      expect(res).toMatchObject({ teamOneScore: 0, teamTwoScore: 1, winner: teamB.toString(), scoreVersion: 4, eventId: 'g1' });
      const [{ filter, update, options }] = writes;
      expect(filter).toMatchObject({ status: MATCH_STATUS.FINISHED, scoreVersion: 3 });
      expect(update.$set).toMatchObject({ winner: teamB, goalScorers: [{ player: chidi, team: 'teamTwo', eventId: 'g1' }], 'events.$[goal].team': 'teamTwo', 'events.$[goal].scorer': chidi });
      expect(options.arrayFilters).toEqual([{ 'goal.eventId': 'g1', 'goal.type': MATCH_EVENT_TYPE.GOAL }]);
      expect(update.$push.corrections).toMatchObject({ kind: TournamentCorrectionKind.GOAL_CHANGED, eventId: 'g1', before: { winner: teamA }, after: { winner: teamB }, by: organiser });

      expect(syncMatch).toHaveBeenCalledWith(expect.objectContaining({ winner: teamB }));
      expect(refreshPodium).toHaveBeenCalledWith(t, [expect.objectContaining({ winner: teamB })]);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish).toHaveBeenCalledWith(t, 'result.corrected', { matches: [expect.objectContaining({ winner: teamB })] });
      expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'result_corrected', winner: teamB.toString(), teamTwoScore: 1, scoreVersion: 4 }));
      expect(forTournament).toHaveBeenCalledTimes(1);
    });

    it('moving a goal to the other side drops a scorer that never played there', async () => {
      await service.changeGoal(tid.toString(), final._id.toString(), organiser.toString(), 'g1', { team: 'teamTwo', expectedScoreVersion: 3 });
      expect(writes[0].update.$set).toMatchObject({ goalScorers: [], 'events.$[goal].scorer': null });
    });

    it('a stale screen is refused before writing', async () => {
      await expect(service.changeGoal(tid.toString(), final._id.toString(), organiser.toString(), 'g1', { team: 'teamTwo', expectedScoreVersion: 2 })).rejects.toMatchObject({
        status: 409, response: expect.objectContaining({ details: { code: 'SCORE_VERSION_STALE' } }),
      });
      expect(writes).toHaveLength(0);
    });

    it('only the organiser corrects', async () => {
      await expect(service.changeGoal(tid.toString(), final._id.toString(), ada.toString(), 'g1', { team: 'teamTwo', expectedScoreVersion: 3 })).rejects.toMatchObject({ status: 403 });
    });

    it('a knockout left drawn needs the shoot-out winner', async () => {
      await expect(service.removeGoal(tid.toString(), final._id.toString(), organiser.toString(), 'g1', { expectedScoreVersion: 3 })).rejects.toMatchObject({
        response: expect.objectContaining({ details: { code: 'PENALTY_WINNER_REQUIRED' } }),
      });
      const res = await service.removeGoal(tid.toString(), final._id.toString(), organiser.toString(), 'g1', { expectedScoreVersion: 3, penaltyWinner: 'teamTwo' });
      expect(res).toMatchObject({ teamOneScore: 0, teamTwoScore: 0, winner: teamB.toString(), decidedBy: MATCH_DECIDED_BY.PENALTIES });
      // The log keeps the goal; an UNDO cancels it.
      expect(writes[0].update.$push.events).toMatchObject({ type: MATCH_EVENT_TYPE.UNDO, undoes: 'g1', team: 'teamOne', recordedByUser: organiser, referee: null });
      expect(writes[0].update.$set.goalScorers).toEqual([]);
    });

    it('a goal that was already removed can\'t be edited', async () => {
      all = [match({ ...final, goalScorers: [], events: [goalEvent('g1', 'teamOne'), { ...goalEvent('u1', 'teamOne'), type: MATCH_EVENT_TYPE.UNDO, undoes: 'g1' }] })];
      await expect(service.removeGoal(tid.toString(), all[0]._id.toString(), organiser.toString(), 'g1', { expectedScoreVersion: 3 })).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('goals and assists after a game (fix #11)', () => {
    let game: M;
    beforeEach(() => {
      game = match({ stage: TOURNAMENT_STAGE.GROUP, groupKey: 'A', teamOneScore: 1, winner: teamA, goalScorers: [{ player: ada, team: 'teamOne', eventId: 'g1' }], events: [goalEvent('g1', 'teamOne', ada)] });
      all = [game];
      t.status = TournamentStatus.LIVE;
    });

    it('adds an assist, then removes it; stats follow', async () => {
      await service.changeGoal(tid.toString(), game._id.toString(), organiser.toString(), 'g1', { assistedBy: bayo.toString(), expectedScoreVersion: 0 });
      expect(writes[0].update.$set.goalScorers).toEqual([expect.objectContaining({ player: ada, assistedBy: bayo, eventId: 'g1' })]);
      expect(syncMatch).toHaveBeenCalledTimes(1);

      all = [apply(game, writes[0].update)];
      await service.changeGoal(tid.toString(), game._id.toString(), organiser.toString(), 'g1', { assistedBy: null, expectedScoreVersion: 1 });
      expect(writes[1].update.$set.goalScorers[0].assistedBy).toBeUndefined();
      // A live tournament has no podium yet.
      expect(refreshPodium).not.toHaveBeenCalled();
    });

    it('the assister must have played for the scorer\'s side, and not be the scorer', async () => {
      const change = (assistedBy: string) => service.changeGoal(tid.toString(), game._id.toString(), organiser.toString(), 'g1', { assistedBy, expectedScoreVersion: 0 });
      await expect(change(chidi.toString())).rejects.toMatchObject({ response: expect.objectContaining({ details: { code: 'NOT_IN_MATCH' } }) });
      await expect(change(ada.toString())).rejects.toMatchObject({ status: 400 });
      await expect(service.addGoal(tid.toString(), game._id.toString(), organiser.toString(), { team: 'teamTwo', playerId: ada.toString(), expectedScoreVersion: 0 })).rejects.toMatchObject({
        response: expect.objectContaining({ details: { code: 'NOT_IN_MATCH' } }),
      });
      expect(writes).toHaveLength(0);
    });

    it('adds a missed goal with its assist: +1, logged as a GOAL by the organiser', async () => {
      const res = await service.addGoal(tid.toString(), game._id.toString(), organiser.toString(), { team: 'teamTwo', playerId: chidi.toString(), assistedBy: dayo.toString(), expectedScoreVersion: 0 });
      expect(res).toMatchObject({ teamOneScore: 1, teamTwoScore: 1, winner: null, decidedBy: MATCH_DECIDED_BY.DRAW });
      const { update } = writes[0];
      expect(update.$set.goalScorers).toHaveLength(2);
      expect(update.$push.events).toMatchObject({ eventId: res.eventId, type: MATCH_EVENT_TYPE.GOAL, team: 'teamTwo', scorer: chidi, assistedBy: dayo, recordedByUser: organiser });
      // An old match without scoreVersion still matches version 0.
      expect(writes[0].filter.scoreVersion).toEqual({ $in: [0, null] });
    });

    it('a walkover has no goals to edit', async () => {
      all = [match({ ...game, walkover: true })];
      await expect(service.addGoal(tid.toString(), game._id.toString(), organiser.toString(), { team: 'teamOne', expectedScoreVersion: 0 })).rejects.toMatchObject({
        response: expect.objectContaining({ details: { code: 'WALKOVER' } }),
      });
    });

    it('resolve can\'t lower a score below its named scorers', async () => {
      await expect(service.resolve(tid.toString(), game._id.toString(), organiser.toString(), { teamOneScore: 0, teamTwoScore: 0 })).rejects.toMatchObject({
        response: expect.objectContaining({ details: { code: 'SCORE_BELOW_SCORERS' } }),
      });
    });
  });

  describe('who went through', () => {
    it('a corrected semi-final moves the new winner into the final, if it hasn\'t started', async () => {
      const semi = match({ stage: TOURNAMENT_STAGE.SF, label: 'Semi-final 1', teamOneScore: 2, teamTwoScore: 1, winner: teamA });
      const final = match({ status: MATCH_STATUS.SCHEDULED, teamOne: teamA, teamTwo: teamC, teamOneFrom: { match: semi._id, result: FEEDER_RESULT.WINNER } });
      all = [semi, final];
      t.status = TournamentStatus.LIVE;

      await service.resolve(tid.toString(), semi._id.toString(), organiser.toString(), { teamOneScore: 1, teamTwoScore: 2 });
      expect(fillSide).toHaveBeenCalledWith(final._id, 'teamOne', teamB);
      expect(publish).toHaveBeenCalledWith(t, 'result.corrected', { matches: [expect.anything(), expect.objectContaining({ teamOne: teamB })] });
    });

    it('…but not once the final has kicked off', async () => {
      const semi = match({ stage: TOURNAMENT_STAGE.SF, teamOneScore: 2, teamTwoScore: 1, winner: teamA });
      const final = match({ status: MATCH_STATUS.LIVE, teamOne: teamA, teamTwo: teamC, teamOneFrom: { match: semi._id, result: FEEDER_RESULT.WINNER } });
      all = [semi, final];
      await expect(service.resolve(tid.toString(), semi._id.toString(), organiser.toString(), { teamOneScore: 1, teamTwoScore: 2 })).rejects.toMatchObject({
        status: 409, response: expect.objectContaining({ details: { code: 'NEXT_MATCH_STARTED' } }),
      });
      expect(writes).toHaveLength(0);
      // A correction that keeps the same winner is fine.
      await service.resolve(tid.toString(), semi._id.toString(), organiser.toString(), { teamOneScore: 3, teamTwoScore: 1 });
      expect(fillSide).not.toHaveBeenCalled();
    });

    // Group A (A, B, C): A beat B, A beat C, B beat C → A 1st, B 2nd.
    const groupOf = (bc: [number, number]) => [
      match({ stage: TOURNAMENT_STAGE.GROUP, groupKey: 'A', teamOne: teamA, teamTwo: teamB, teamOneScore: 1, teamTwoScore: 0, winner: teamA }),
      match({ stage: TOURNAMENT_STAGE.GROUP, groupKey: 'A', teamOne: teamA, teamTwo: teamC, teamOneScore: 1, teamTwoScore: 0, winner: teamA }),
      match({ stage: TOURNAMENT_STAGE.GROUP, groupKey: 'A', teamOne: teamB, teamTwo: teamC, teamOneScore: bc[0], teamTwoScore: bc[1], winner: bc[0] > bc[1] ? teamB : teamC }),
    ];

    it('a corrected group result re-seeds a knockout match that hasn\'t started', async () => {
      const group = groupOf([1, 0]);
      const semi = match({ stage: TOURNAMENT_STAGE.SF, status: MATCH_STATUS.SCHEDULED, teamOne: teamB, teamTwo: teamD, teamOneFrom: { groupKey: 'A', place: 2 } });
      all = [...group, semi];
      t.status = TournamentStatus.LIVE;
      // It was C 1–0 over B: C is 2nd, not B.
      await service.resolve(tid.toString(), group[2]._id.toString(), organiser.toString(), { teamOneScore: 0, teamTwoScore: 1 });
      expect(fillSide).toHaveBeenCalledWith(semi._id, 'teamOne', teamC);
    });

    it('…and is refused if that knockout match has started', async () => {
      const group = groupOf([1, 0]);
      const semi = match({ stage: TOURNAMENT_STAGE.SF, status: MATCH_STATUS.LIVE, teamOne: teamB, teamTwo: teamD, teamOneFrom: { groupKey: 'A', place: 2 } });
      all = [...group, semi];
      await expect(service.resolve(tid.toString(), group[2]._id.toString(), organiser.toString(), { teamOneScore: 0, teamTwoScore: 1 })).rejects.toMatchObject({
        response: expect.objectContaining({ details: { code: 'NEXT_MATCH_STARTED' } }),
      });
      // Same places (B still 2nd): allowed.
      await service.resolve(tid.toString(), group[2]._id.toString(), organiser.toString(), { teamOneScore: 2, teamTwoScore: 0 });
      expect(writes).toHaveLength(1);
    });
  });
});
