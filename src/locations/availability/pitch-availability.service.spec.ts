import { Types } from 'mongoose';
import { Model } from 'mongoose';
import { Location, SESSION_STATUS, Tournament, TournamentPitchDayStatus as D, TournamentStatus } from '@app/common';
import { Session } from '@app/common/schemas/session.schema';
import { CacheService } from 'src/cache/cache.service';
import { monthRange, PitchAvailabilityService } from './pitch-availability.service';

// A tiny Redis stand-in.
class FakeCache {
  store = new Map<string, string>();
  get = jest.fn(async (k: string) => this.store.get(k) ?? null);
  getJson = jest.fn(async (k: string) => (this.store.has(k) ? JSON.parse(this.store.get(k)!) : null));
  setJson = jest.fn(async (k: string, v: unknown) => void this.store.set(k, JSON.stringify(v)));
  incr = jest.fn(async (k: string) => {
    const n = Number(this.store.get(k) ?? 0) + 1;
    this.store.set(k, String(n));
    return n;
  });
}

const chain = <T>(rows: T) => ({ select: () => ({ lean: () => ({ exec: () => Promise.resolve(rows) }) }) });

describe('PitchAvailabilityService', () => {
  const pitch = new Types.ObjectId();
  const now = new Date('2026-12-10T12:00:00Z');
  const at = (iso: string) => new Date(iso);
  let sessionRows: Array<{ startTime: Date; stopTime: Date }>;
  let tournamentRows: Array<{ pitches: Array<{ location: Types.ObjectId; days: Array<{ startsAt: Date; endsAt: Date; status: D }> }> }>;
  let sessions: { find: jest.Mock };
  let tournaments: { find: jest.Mock };
  let locations: { findById: jest.Mock };
  let cache: FakeCache;
  let service: PitchAvailabilityService;

  beforeEach(() => {
    sessionRows = [
      { startTime: at('2026-12-27T13:00:00Z'), stopTime: at('2026-12-27T15:00:00Z') },
      { startTime: at('2026-12-19T08:00:00Z'), stopTime: at('2026-12-19T10:00:00Z') },
    ];
    tournamentRows = [
      {
        pitches: [
          {
            location: pitch,
            days: [
              { startsAt: at('2026-11-30T09:00:00Z'), endsAt: at('2026-11-30T17:00:00Z'), status: D.APPROVED }, // November: left out
              { startsAt: at('2026-12-25T16:00:00Z'), endsAt: at('2026-12-25T21:00:00Z'), status: D.APPROVED },
              { startsAt: at('2026-12-26T08:00:00Z'), endsAt: at('2026-12-26T17:00:00Z'), status: D.DECLINED }, // declined: free
            ],
          },
          // The same tournament on another pitch: not this pitch's busy time.
          { location: new Types.ObjectId(), days: [{ startsAt: at('2026-12-28T08:00:00Z'), endsAt: at('2026-12-28T17:00:00Z'), status: D.APPROVED }] },
        ],
      },
    ];
    sessions = { find: jest.fn(() => chain(sessionRows)) };
    tournaments = { find: jest.fn(() => chain(tournamentRows)) };
    locations = { findById: jest.fn(() => chain({ openingHour: '06:00', closingHour: '23:00' })) };
    cache = new FakeCache();
    service = new PitchAvailabilityService(
      sessions as unknown as Model<Session>,
      tournaments as unknown as Model<Tournament>,
      locations as unknown as Model<Location>,
      cache as unknown as CacheService,
    );
  });

  it('the month as one sorted list of busy times, with the same rules as the clash checks', async () => {
    const r = await service.forMonth(pitch.toString(), '2026-12', now);

    expect(r).toEqual({
      locationId: pitch.toString(), month: '2026-12', timeZone: 'Africa/Lagos', openingHour: '06:00', closingHour: '23:00',
      busy: [
        { start: '2026-12-19T08:00:00.000Z', end: '2026-12-19T10:00:00.000Z', kind: 'SESSION' },
        { start: '2026-12-25T16:00:00.000Z', end: '2026-12-25T21:00:00.000Z', kind: 'TOURNAMENT' },
        { start: '2026-12-27T13:00:00.000Z', end: '2026-12-27T15:00:00.000Z', kind: 'SESSION' },
      ],
    });
    // Lagos month: 1 Dec 00:00 (= 30 Nov 23:00 UTC) to 1 Jan 00:00.
    const [sessionFilter] = sessions.find.mock.calls[0];
    expect(sessionFilter).toEqual({
      location: pitch,
      status: { $nin: [SESSION_STATUS.CANCELLED, SESSION_STATUS.REFUNDED] },
      startTime: { $lt: at('2026-12-31T23:00:00Z') },
      stopTime: { $gt: at('2026-11-30T23:00:00Z') },
    });
    const [tournamentFilter] = tournaments.find.mock.calls[0];
    expect(tournamentFilter.status.$in).toEqual(expect.arrayContaining([TournamentStatus.PENDING_PITCH_APPROVAL, TournamentStatus.LIVE]));
    expect(tournamentFilter.status.$in).not.toContain(TournamentStatus.DRAFT);
    // A held day of this pitch's own booking overlapping the month.
    expect(tournamentFilter.pitches.$elemMatch).toEqual({
      location: pitch,
      days: { $elemMatch: { status: { $in: [D.PENDING, D.APPROVED, D.SUGGESTED] }, startsAt: { $lt: at('2026-12-31T23:00:00Z') }, endsAt: { $gt: at('2026-11-30T23:00:00Z') } } },
    });
  });

  it('a second read comes from the cache, with no database query', async () => {
    await service.forMonth(pitch.toString(), '2026-12', now);
    await service.forMonth(pitch.toString(), '2026-12', now);
    expect(sessions.find).toHaveBeenCalledTimes(1);
    expect(cache.setJson).toHaveBeenCalledWith(expect.stringMatching(/^pitch-availability:.+:0:2026-12$/), expect.anything(), 300);
  });

  it('after changed() the next read recomputes (every month of that pitch)', async () => {
    await service.forMonth(pitch.toString(), '2026-12', now);
    await service.forMonth(pitch.toString(), '2027-01', now);
    sessionRows = [];
    await service.changed([pitch, pitch.toString(), null]); // duplicates and nulls ignored
    expect(cache.incr).toHaveBeenCalledTimes(1);

    const r = await service.forMonth(pitch.toString(), '2026-12', now);
    expect(r.busy.map((b) => b.kind)).toEqual(['TOURNAMENT']);
    await service.forMonth(pitch.toString(), '2027-01', now);
    expect(sessions.find).toHaveBeenCalledTimes(4);
  });

  it('Redis down: reads the database instead of failing; changed() never throws', async () => {
    cache.get.mockRejectedValue(new Error('ECONNREFUSED'));
    cache.getJson.mockRejectedValue(new Error('ECONNREFUSED'));
    cache.setJson.mockRejectedValue(new Error('ECONNREFUSED'));
    cache.incr.mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(service.forMonth(pitch.toString(), '2026-12', now)).resolves.toMatchObject({ busy: expect.any(Array) });
    await expect(service.changed([pitch])).resolves.toBeUndefined();
  });

  it('400 for a bad id or month, 404 for an unknown pitch', async () => {
    await expect(service.forMonth('nope', '2026-12', now)).rejects.toMatchObject({ status: 400 });
    await expect(service.forMonth(pitch.toString(), '2026-13', now)).rejects.toMatchObject({ status: 400 });
    locations.findById.mockReturnValue(chain(null));
    await expect(service.forMonth(pitch.toString(), '2026-12', now)).rejects.toMatchObject({ status: 404 });
  });
});

describe('monthRange', () => {
  const now = new Date('2026-12-10T12:00:00Z');
  it('Lagos month bounds, across the year end', () => {
    expect(monthRange('2026-12', now)).toEqual({ start: new Date('2026-11-30T23:00:00Z'), end: new Date('2026-12-31T23:00:00Z') });
  });
  it('from last month to 12 months ahead', () => {
    expect(() => monthRange('2026-11', now)).not.toThrow();
    expect(() => monthRange('2026-10', now)).toThrow();
    expect(() => monthRange('2027-12', now)).not.toThrow();
    expect(() => monthRange('2028-01', now)).toThrow();
    expect(() => monthRange('2026-1', now)).toThrow();
    expect(() => monthRange(undefined as unknown as string, now)).toThrow();
  });
});
