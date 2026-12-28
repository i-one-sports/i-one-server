import { HttpStatus } from '@nestjs/common';
import { Types } from 'mongoose';
import { Tournament, TournamentStatus } from '@app/common';
import { TRANSITIONS, TournamentStateService, canMove } from './tournament-state.service';
import { TournamentRepository } from './tournaments.repository';
import { TournamentEventService } from './tournament-event.service';

const S = TournamentStatus;

const doc = (status: TournamentStatus): Tournament =>
  ({
    _id: new Types.ObjectId(),
    name: 'Lekki Super Cup',
    status,
    format: 'KNOCKOUT',
    teamCount: 8,
    squadSize: 7,
    playersPerSide: 5,
    matchLengthMin: 30,
    changeoverMin: 10,
    days: [],
    startsAt: new Date('2026-11-21T13:00:00Z'),
    endsAt: new Date('2026-11-21T16:00:00Z'),
    pitches: [],
    entry: { mode: 'FREE', amount: 0, closesAt: new Date('2026-11-19T20:00:00Z') },
    prize: { type: 'OTHER', places: [], description: 'Trophy' },
    registeredTeams: [],
  }) as unknown as Tournament;

describe('TournamentStateService', () => {
  let changed: jest.Mock;
  let updateResult: Tournament | null;
  let current: { status: TournamentStatus } | null;
  let findOneAndUpdate: jest.Mock;
  let emit: jest.Mock;
  let service: TournamentStateService;

  beforeEach(() => {
    updateResult = null;
    current = null;
    findOneAndUpdate = jest.fn(() => ({ exec: () => Promise.resolve(updateResult) }));
    const findById = jest.fn(() => ({
      select: () => ({ lean: () => Promise.resolve(current) }),
      lean: () => Promise.resolve(updateResult),
    }));
    emit = jest.fn().mockResolvedValue(undefined);
    changed = jest.fn().mockResolvedValue(undefined);
    service = new TournamentStateService(
      { findRaw: () => ({ findOneAndUpdate, findById }) } as unknown as TournamentRepository,
      { emit } as unknown as TournamentEventService,
      { findActive: jest.fn().mockResolvedValue([]) } as never,
      { forTournament: jest.fn().mockResolvedValue([]) } as never,
      { forTournament: jest.fn().mockResolvedValue(null) } as never,
      { changed } as never,
    );
  });

  it('the table: nothing leaves COMPLETED or CANCELLED, LIVE can only complete', () => {
    expect(TRANSITIONS[S.COMPLETED]).toEqual([]);
    expect(TRANSITIONS[S.CANCELLED]).toEqual([]);
    expect(TRANSITIONS[S.LIVE]).toEqual([S.COMPLETED]);
    expect(canMove(S.PENDING_PITCH_APPROVAL, S.DRAFT)).toBe(true);
    expect(canMove(S.OPEN, S.DRAFT)).toBe(false);
  });

  it('moves atomically from the expected status and publishes the snapshot', async () => {
    const id = new Types.ObjectId();
    updateResult = doc(S.OPEN);
    await service.transition(id, S.PENDING_PITCH_APPROVAL, S.OPEN, { where: { 'pitches.0': { $exists: true } } });

    const [filter, update] = findOneAndUpdate.mock.calls[0];
    expect(filter).toEqual({ 'pitches.0': { $exists: true }, _id: id, status: { $in: [S.PENDING_PITCH_APPROVAL] } });
    expect(update.$set).toMatchObject({ status: S.OPEN, statusChangedAt: expect.any(Date) });
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'status.changed', status: S.OPEN, snapshot: expect.objectContaining({ name: 'Lekki Super Cup' }) }),
    );
  });

  it("the caller's `where` can't widen the status or id condition", async () => {
    const id = new Types.ObjectId();
    updateResult = doc(S.OPEN);
    await service.transition(id, S.PENDING_PITCH_APPROVAL, S.OPEN, { where: { status: S.DRAFT, _id: new Types.ObjectId() } });
    expect(findOneAndUpdate.mock.calls[0][0]).toMatchObject({ _id: id, status: { $in: [S.PENDING_PITCH_APPROVAL] } });
  });

  it('inside a transaction it leaves publishing to the caller', async () => {
    updateResult = doc(S.PENDING_PITCH_APPROVAL);
    const tx = { id: 'tx' };
    await service.transition(new Types.ObjectId(), S.DRAFT, S.PENDING_PITCH_APPROVAL, { tx: tx as never });
    expect(findOneAndUpdate.mock.calls[0][2]).toMatchObject({ session: tx });
    expect(emit).not.toHaveBeenCalled();
  });

  it('a move into or out of holding the pitches tells their calendars; a move between holding statuses does not', async () => {
    const location = new Types.ObjectId();
    updateResult = { ...doc(S.DRAFT), pitches: [{ location }] } as unknown as Tournament;
    await service.transition(new Types.ObjectId(), S.PENDING_PITCH_APPROVAL, S.DRAFT); // declined: released
    expect(changed).toHaveBeenCalledWith([location]);

    changed.mockClear();
    updateResult = { ...doc(S.TEAMS_LOCKED), pitches: [{ location }] } as unknown as Tournament;
    await service.transition(new Types.ObjectId(), S.OPEN, S.TEAMS_LOCKED); // still held
    expect(changed).not.toHaveBeenCalled();
  });

  it('inside a transaction the calendars are left to the caller (after the commit)', async () => {
    updateResult = { ...doc(S.PENDING_PITCH_APPROVAL), pitches: [{ location: new Types.ObjectId() }] } as unknown as Tournament;
    await service.transition(new Types.ObjectId(), S.DRAFT, S.PENDING_PITCH_APPROVAL, { tx: { id: 'tx' } as never });
    expect(changed).not.toHaveBeenCalled();
  });

  it('409 naming the current status when someone moved it first', async () => {
    current = { status: S.OPEN };
    await expect(service.transition(new Types.ObjectId(), S.PENDING_PITCH_APPROVAL, S.DRAFT)).rejects.toMatchObject({
      status: HttpStatus.CONFLICT,
    });
    expect(emit).not.toHaveBeenCalled();
  });

  it('404 when the tournament is gone', async () => {
    await expect(service.transition(new Types.ObjectId(), S.OPEN, S.CANCELLED)).rejects.toMatchObject({ status: HttpStatus.NOT_FOUND });
  });

  it('refuses an illegal move before touching the database', async () => {
    await expect(service.transition(new Types.ObjectId(), S.COMPLETED, S.OPEN)).rejects.toThrow(/Illegal/);
    expect(findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('a failed publish never throws', async () => {
    emit.mockRejectedValueOnce(new Error('redis down'));
    await expect(service.publish(doc(S.OPEN), 'details.updated')).resolves.toBeUndefined();
  });
});
