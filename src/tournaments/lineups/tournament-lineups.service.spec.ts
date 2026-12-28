import { Types } from 'mongoose';
import { MATCH_STATUS, TournamentMatch, TournamentStatus } from '@app/common';
import { TournamentLineupsService } from './tournament-lineups.service';

// When a captain can submit (and change) a team sheet: any time until 30
// minutes before kick-off, then never. The database write re-checks the same
// deadline, so the mock below applies the update's filter like Mongo would.
const tournamentId = new Types.ObjectId();
const matchId = new Types.ObjectId();
const captain = new Types.ObjectId();
const squad = [captain, ...Array.from({ length: 6 }, () => new Types.ObjectId())];
const [lions, eagles] = [new Types.ObjectId(), new Types.ObjectId()];
// Discovery Park, Group B · Matchday 1: 18:24 Lagos (17:24Z).
const kickOff = new Date('2026-12-16T17:24:00Z');

describe('TournamentLineupsService.submit — the 30-minute deadline', () => {
  let match: TournamentMatch;
  const tournaments = { findRaw: () => ({ findById: () => ({ lean: () => ({ exec: async () => ({ _id: tournamentId, name: 'Discovery Park Tournament', status: TournamentStatus.LIVE, playersPerSide: 5 }) }) }) }) };
  const teams = {
    findById: jest.fn(async (id: Types.ObjectId) =>
      id.equals(lions) ? { _id: lions, name: 'i-One FC', captain, players: squad } : { _id: eagles, name: 'Eagles', captain: new Types.ObjectId(), players: [] },
    ),
  };
  const update = jest.fn(async (filter: { status: MATCH_STATUS; slotStart: { $gt: Date } }, change: { $set: Record<string, unknown> }) => {
    const lockedKey = Object.keys(filter).find((k) => k.endsWith('.lockedAt'));
    const locked = lockedKey && match.lineups?.teamOne?.lockedAt;
    if (match.status !== filter.status || !(match.slotStart > filter.slotStart.$gt) || locked) return null;
    match = { ...match, lineups: { ...match.lineups, teamOne: change.$set['lineups.teamOne'] } } as TournamentMatch;
    return match;
  });
  const matches = { findRaw: () => ({ findOne: () => ({ lean: () => ({ exec: async () => match }) }) }), findOneAndUpdate: update };
  const users = { findRaw: () => ({ find: () => ({ select: () => ({ lean: () => ({ exec: async () => [] }) }) }) }) };
  const state = { publish: jest.fn() };
  const announcer = { announce: jest.fn() };
  const service = new TournamentLineupsService(matches as never, teams as never, tournaments as never, users as never, state as never, announcer as never);

  const at = (iso: string) => jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'] }).setSystemTime(new Date(iso));
  const submit = (starters = squad.slice(0, 5), subs = squad.slice(5)) =>
    service.submit(tournamentId.toString(), matchId.toString(), captain.toString(), starters.map(String), subs.map(String));
  const locked = { status: 409, response: expect.objectContaining({ details: { code: 'LINEUP_LOCKED' } }) };

  beforeEach(() => {
    jest.clearAllMocks();
    match = {
      _id: matchId, tournament: tournamentId, label: 'Group B · Matchday 1', stage: 'GROUP', status: MATCH_STATUS.SCHEDULED,
      slotStart: kickOff, slotEnd: new Date(kickOff.getTime() + 14 * 60_000), teamOne: lions, teamTwo: eagles,
    } as unknown as TournamentMatch;
  });
  afterEach(() => jest.useRealTimers());

  it('2 hours before kick-off (16:24 Lagos): accepted', async () => {
    at('2026-12-16T15:24:00Z');
    await expect(submit()).resolves.toMatchObject({ status: 'IN', dueAt: '2026-12-16T16:54:00.000Z' });
    expect(match.lineups?.teamOne?.starters).toHaveLength(5);
  });

  it('a sheet already in can still be changed 2 hours before', async () => {
    at('2026-12-15T13:44:00Z');
    await submit();
    at('2026-12-16T15:24:00Z');
    const changed = [squad[0], squad[1], squad[2], squad[3], squad[6]];
    await expect(submit(changed, [squad[4], squad[5]])).resolves.toMatchObject({ status: 'IN' });
    expect(match.lineups?.teamOne?.starters.map(String)).toEqual(changed.map(String));
  });

  it('31 minutes before: accepted; 30 minutes before and after: locked', async () => {
    at('2026-12-16T16:53:00Z');
    await expect(submit()).resolves.toMatchObject({ status: 'IN' });
    at('2026-12-16T16:54:00Z');
    await expect(submit()).rejects.toMatchObject(locked);
    at('2026-12-16T17:10:00Z');
    await expect(submit()).rejects.toMatchObject(locked);
  });

  it('once the lock job has locked it: refused even if the clock says otherwise', async () => {
    at('2026-12-16T15:24:00Z');
    match = { ...match, lineups: { teamOne: { starters: squad.slice(0, 5), subs: [], submittedAt: new Date(), source: 'CAPTAIN', lockedAt: new Date() } } } as unknown as TournamentMatch;
    await expect(submit()).rejects.toMatchObject(locked);
  });
});
