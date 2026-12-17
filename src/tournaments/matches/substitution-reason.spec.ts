import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Types } from 'mongoose';
import { MATCH_STATUS, SubstitutionReason, TournamentMatch, TournamentSubstitution } from '@app/common';
import { SubstitutionDto } from '../dto/results.dto';
import { TournamentRecordingService } from './tournament-recording.service';

// A substitution can say why the player went off: INJURY or TACTICAL (optional).
const ids = Array.from({ length: 7 }, () => new Types.ObjectId());
const [ada, bola, chi, dayo, ese, femi, gbenga] = ids;
const matchId = new Types.ObjectId();
const tournamentId = new Types.ObjectId();
const referee = new Types.ObjectId();

describe('SubstitutionDto.reason', () => {
  const body = (reason?: string) =>
    plainToInstance(SubstitutionDto, { eventId: 'sub-7f3a9c2e', team: 'teamOne', off: bola.toString(), on: gbenga.toString(), reason });

  it.each(['INJURY', 'TACTICAL', undefined])('accepts %s', async (reason) => {
    expect(await validate(body(reason))).toHaveLength(0);
  });

  it('refuses anything else', async () => {
    const errors = await validate(body('CRAMP'));
    expect(errors.map((e) => e.property)).toEqual(['reason']);
  });
});

describe('TournamentRecordingService.substitute — reason', () => {
  const match = {
    _id: matchId,
    tournament: tournamentId,
    status: MATCH_STATUS.LIVE,
    lineups: { teamOne: { starters: [ada, bola, chi, dayo, ese], subs: [femi, gbenga], lockedAt: new Date() } },
    substitutions: [],
  } as unknown as TournamentMatch;
  const findOneAndUpdate = jest.fn(async (_filter: unknown, update: { $push: { substitutions: TournamentSubstitution } }) => ({
    ...match,
    substitutions: [update.$push.substitutions],
  }));
  const emit = jest.fn();
  const service = new TournamentRecordingService(
    { findOneAndUpdate } as never,
    {} as never,
    {} as never,
    {} as never,
    { publish: jest.fn() } as never,
    { emit } as never,
    {} as never,
    {} as never,
  );
  const internals = service as unknown as { officiate: jest.Mock; detail: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    internals.officiate = jest.fn(async () => ({ match, referee: { _id: referee } }));
    internals.detail = jest.fn(async () => ({ _id: matchId }));
  });

  const sub = (reason?: SubstitutionReason) =>
    service.substitute(matchId.toString(), referee.toString(), { eventId: 'sub-7f3a9c2e', team: 'teamOne', off: bola.toString(), on: gbenga.toString(), reason });

  it('12\': Bola off injured, Gbenga on: stored and sent on the match stream', async () => {
    await sub(SubstitutionReason.INJURY);
    expect(findOneAndUpdate.mock.calls[0][1].$push.substitutions).toMatchObject({ kind: 'SUB', off: bola, on: gbenga, reason: 'INJURY' });
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ type: 'substitution', reason: 'INJURY', off: bola.toString(), on: gbenga.toString() }));
  });

  it('without a reason: none stored, null on the stream', async () => {
    await sub();
    expect(findOneAndUpdate.mock.calls[0][1].$push.substitutions).not.toHaveProperty('reason');
    expect(emit).toHaveBeenCalledWith(expect.objectContaining({ reason: null }));
  });
});
