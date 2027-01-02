import { Types } from 'mongoose';
import { MATCH_STATUS, TournamentMatch } from '@app/common';
import { TournamentRecordingService } from './tournament-recording.service';
import { forGuests, TournamentMatchStreamEvent } from './tournament-match-event.service';

// Fix #1 (23 Dec): the live match shows who scored.
const [ada, bola] = [new Types.ObjectId(), new Types.ObjectId()];
const [lions, tigers] = [new Types.ObjectId(), new Types.ObjectId()];
const matchId = new Types.ObjectId();
const tournamentId = new Types.ObjectId();
const refUser = new Types.ObjectId().toString();

describe('TournamentRecordingService.goal — the score event names the scorer', () => {
  const match = { _id: matchId, tournament: tournamentId, status: MATCH_STATUS.LIVE, scoreVersion: 0, events: [], teamOne: lions, teamTwo: tigers } as unknown as TournamentMatch;
  const findOneAndUpdate = jest.fn(async () => ({ ...match, teamOneScore: 1, teamTwoScore: 0, scoreVersion: 1 }));
  const emit = jest.fn();
  const findById = jest.fn();
  const service = new TournamentRecordingService(
    { findOneAndUpdate } as never,
    {} as never,
    { findById } as never,
    {} as never,
    { publish: jest.fn() } as never,
    { emit } as never,
    {} as never,
    {} as never,
  );
  const internals = service as unknown as { officiate: jest.Mock; playersOf: jest.Mock; detail: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    internals.officiate = jest.fn(async () => ({ match, referee: { _id: new Types.ObjectId() } }));
    internals.playersOf = jest.fn(async () => ({ teamOne: new Set([ada, bola].map(String)), teamTwo: new Set<string>() }));
    // What the answer reads anyway: teams and scorers populated.
    internals.detail = jest.fn(async () => ({
      _id: matchId,
      teamOne: { _id: lions, name: 'Lekki Lions' },
      teamTwo: { _id: tigers, name: 'Ajah Tigers' },
      goalScorers: [{ player: { _id: ada, nickname: 'ada9' }, assistedBy: { _id: bola, firstName: 'Bola', lastName: 'Tinubu' }, team: 'teamOne', eventId: 'g-1' }],
    }));
  });

  it('names the scorer and the assist, and the teams, from the answer\'s own read', async () => {
    await service.goal(matchId.toString(), refUser, { team: 'teamOne', playerId: ada.toString(), assistedBy: bola.toString(), eventId: 'g-1', expectedScoreVersion: 0 });
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({
      type: 'score',
      teamOne: { id: lions.toString(), name: 'Lekki Lions' },
      teamTwo: { id: tigers.toString(), name: 'Ajah Tigers' },
      latestScorer: { player: ada.toString(), team: 'teamOne', name: 'ada9', assist: { player: bola.toString(), name: 'Bola Tinubu' } },
    }));
    expect(findById).not.toHaveBeenCalled(); // no team reads of its own
    expect(internals.detail).toHaveBeenCalledTimes(1);
  });

  it('a goal with no named scorer sends no latestScorer', async () => {
    await service.goal(matchId.toString(), refUser, { team: 'teamOne', eventId: 'g-2', expectedScoreVersion: 0 });
    expect(emit.mock.calls[0][0]).not.toHaveProperty('latestScorer');
  });
});

describe('forGuests — the match stream never shows a guest a person', () => {
  const base = { matchId: 'm', tournamentId: 't' };
  const team = { id: 'x', name: 'Lions' };

  it('score: which team scored, never who', () => {
    const e: TournamentMatchStreamEvent = { ...base, type: 'score', teamOne: team, teamTwo: team, teamOneScore: 1, teamTwoScore: 0, scoreVersion: 1, latestScorer: { player: 'u', team: 'teamOne', name: 'ada9', assist: { player: 'v', name: 'Bola' } } };
    expect(forGuests(e)).toEqual({ ...e, latestScorer: { team: 'teamOne' } });
  });

  it('match_started without the referee; referee changes and substitutions not sent', () => {
    expect(forGuests({ ...base, type: 'match_started', label: 'Final', teamOne: team, teamTwo: team, referee: 'r', startedAt: new Date(0) })).toMatchObject({ referee: null });
    expect(forGuests({ ...base, type: 'referee_changed', referee: 'r' })).toBeNull();
    expect(forGuests({ ...base, type: 'substitution', kind: 'SUB', team: 'teamOne', off: 'a', on: 'b', reason: null, undone: false, onPitch: { teamOne: [], teamTwo: [] } })).toBeNull();
  });

  it('results (no people) go as they are', () => {
    const e: TournamentMatchStreamEvent = { ...base, type: 'result_corrected', teamOneScore: 1, teamTwoScore: 0, scoreVersion: 2, winner: 'x', decidedBy: 'NORMAL_TIME' };
    expect(forGuests(e)).toBe(e);
  });
});
