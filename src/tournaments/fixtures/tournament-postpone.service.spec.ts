import { Types } from 'mongoose';
import { MATCH_STATUS, REFEREE_STATUS, TournamentPitchDayStatus, TournamentPitchStatus, TournamentStatus } from '@app/common';
import { NOTIFICATION_TYPE } from 'src/notifications/notification.types';
import { PostponeDto } from '../dto/results.dto';
import { TournamentPostponeService } from './tournament-postpone.service';

// Discovery Park Tournament: Wed 16, Fri 18, Sun 20 Dec, 18:00–21:00 Lagos
// (17:00–20:00Z), one owned pitch; 14-min matches + 10-min changeover.
const tournamentId = new Types.ObjectId();
const organiser = new Types.ObjectId();
const owner = new Types.ObjectId();
const bookingId = new Types.ObjectId();
const locationId = new Types.ObjectId();
const [ada, bayo, chidi, dayo] = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()];
const [lions, eagles] = [new Types.ObjectId(), new Types.ObjectId()];
const [userRef, guestRef] = [new Types.ObjectId(), new Types.ObjectId()];
const refUser = new Types.ObjectId();
const now = new Date('2026-12-17T12:00:00Z');

const day = (date: string) => ({
  date, startTime: '18:00', mustFinishBy: '21:00',
  startsAt: new Date(`${date}T17:00:00Z`), endsAt: new Date(`${date}T20:00:00Z`),
});
const tournament = (over = {}) => ({
  _id: tournamentId,
  name: 'Discovery Park Tournament',
  organizer: organiser,
  status: TournamentStatus.LIVE,
  matchLengthMin: 14,
  changeoverMin: 10,
  days: ['2026-12-16', '2026-12-18', '2026-12-20'].map(day),
  pitches: [{
    _id: bookingId, location: locationId, owner, name: 'Discovery Park', hirePerHour: null, hireTotal: null,
    status: TournamentPitchStatus.APPROVED,
    days: ['2026-12-16', '2026-12-18', '2026-12-20'].map((d) => ({ ...day(d), status: TournamentPitchDayStatus.APPROVED })),
  }],
  ...over,
});
const match = (label: string, start: string, over = {}) => ({
  _id: new Types.ObjectId(),
  tournament: tournamentId,
  label,
  bookingId,
  slotStart: new Date(start),
  slotEnd: new Date(new Date(start).getTime() + 14 * 60_000),
  status: MATCH_STATUS.SCHEDULED,
  teamOne: null,
  teamTwo: null,
  referee: null,
  ...over,
});

describe('TournamentPostponeService', () => {
  let found: { tournament: ReturnType<typeof tournament> | null; matches: Array<ReturnType<typeof match>> };
  let fridayOne: ReturnType<typeof match>;
  let fridayTwo: ReturnType<typeof match>;
  let final: ReturnType<typeof match>;
  const tx = { id: 'tx' };
  const tournamentUpdate = jest.fn();
  const bulkWrite = jest.fn();
  const tournaments = {
    findRaw: () => ({
      findById: () => ({ session: () => ({ lean: () => ({ exec: async () => found.tournament }) }) }),
      updateOne: (...args: unknown[]) => ({ exec: () => tournamentUpdate(...args) }),
    }),
  };
  const matches = { forTournament: jest.fn(async () => found.matches), findRaw: () => ({ bulkWrite }) };
  const teams = {
    findActive: jest.fn(async () => [
      { _id: lions, name: 'Lions', players: [ada, bayo] },
      { _id: eagles, name: 'Eagles', players: [chidi, dayo] },
    ]),
  };
  // The guest referees on Ada's phone (Ada is also a Lions player).
  const guest: { _id: Types.ObjectId; bookingId: Types.ObjectId; guestName: string; guestPhone: string; deviceOwner: Types.ObjectId; status: REFEREE_STATUS } = {
    _id: guestRef, bookingId, guestName: 'Tunde', guestPhone: '08030000000', deviceOwner: ada, status: REFEREE_STATUS.ACCEPTED,
  };
  const refereeRows = [{ _id: userRef, bookingId, user: refUser, status: REFEREE_STATUS.ACCEPTED }, guest];
  const referees = { findRaw: () => ({ find: () => ({ session: () => ({ lean: () => ({ exec: async () => refereeRows }) }) }) }) };
  const locations = { findListed: jest.fn(async () => [{ _id: locationId, name: 'Discovery Park' }]) };
  const holds = { assertFree: jest.fn() };
  const state = { publish: jest.fn(), pitchesChanged: jest.fn() };
  const announcer = { queue: jest.fn(async () => new Set<string>()) };
  const users = { contactsOf: jest.fn(async () => new Map([[ada.toString(), { firstName: 'Ada' }]])) };
  const connection = { transaction: async (fn: (session: object) => Promise<unknown>) => fn(tx) };
  const service = new TournamentPostponeService(
    tournaments as never, matches as never, teams as never, referees as never, locations as never,
    holds as never, state as never, announcer as never, users as never, connection as never,
  );
  const postpone = (dto: Partial<PostponeDto>, by = organiser) =>
    service.postpone(tournamentId.toString(), by.toString(), { toDate: '2026-12-19', startTime: '18:00', ...dto } as PostponeDto, now);

  beforeEach(() => {
    jest.clearAllMocks();
    fridayOne = match('Group A · Matchday 3', '2026-12-18T17:24:00Z', { teamOne: lions, teamTwo: eagles, referee: userRef });
    fridayTwo = match('Group B · Matchday 3', '2026-12-18T17:48:00Z', { referee: guestRef });
    final = match('Final', '2026-12-20T17:00:00Z');
    found = { tournament: tournament(), matches: [match('Group B · Matchday 2', '2026-12-18T17:00:00Z', { status: MATCH_STATUS.FINISHED }), fridayOne, fridayTwo, final] };
    tournamentUpdate.mockResolvedValue({ matchedCount: 1 });
    bulkWrite.mockResolvedValue({ matchedCount: 2 });
  });

  it("Friday → new Saturday: matches moved, day added (pitch checked free), everyone told in the transaction", async () => {
    const result = await postpone({ fromDate: '2026-12-18', mustFinishBy: '21:00', reason: 'Rain' });

    expect(result.moved.map((m) => [m.label, m.from, m.slotStart])).toEqual([
      ['Group A · Matchday 3', '2026-12-18T17:24:00.000Z', '2026-12-19T17:00:00.000Z'],
      ['Group B · Matchday 3', '2026-12-18T17:48:00.000Z', '2026-12-19T17:24:00.000Z'],
    ]);
    expect(result.newDay).toEqual({ bookingId: bookingId.toString(), pitchName: 'Discovery Park', date: '2026-12-19', startTime: '18:00', mustFinishBy: '21:00' });

    // The new day: held only after checking the pitch is free, APPROVED, in the tournament's days.
    const [held, , heldTx] = holds.assertFree.mock.calls[0];
    expect(held).toEqual([expect.objectContaining({ location: locationId, day: expect.objectContaining({ date: '2026-12-19' }) })]);
    expect(heldTx).toBe(tx);
    const [, { $set }, { session }] = tournamentUpdate.mock.calls[0];
    expect(session).toBe(tx);
    expect($set.pitches[0].days.map((d: { date: string; status: string }) => `${d.date} ${d.status}`)).toEqual([
      '2026-12-16 APPROVED', '2026-12-18 APPROVED', '2026-12-19 APPROVED', '2026-12-20 APPROVED',
    ]);
    expect($set.days.map((d: { date: string }) => d.date)).toEqual(['2026-12-16', '2026-12-18', '2026-12-19', '2026-12-20']);

    // Each match only if still SCHEDULED at its old time; marked postponed.
    const [ops, opts] = bulkWrite.mock.calls[0];
    expect(opts).toEqual({ session: tx });
    expect(ops[0].updateOne.filter).toEqual({ _id: fridayOne._id, status: MATCH_STATUS.SCHEDULED, slotStart: fridayOne.slotStart });
    expect(ops[0].updateOne.update.$set).toEqual(expect.objectContaining({
      slotStart: new Date('2026-12-19T17:00:00Z'), postponedFrom: fridayOne.slotStart, postponedAt: now, postponeReason: 'Rain',
    }));

    // One notice per person, queued in the same transaction.
    const [, items, queueTx] = announcer.queue.mock.calls[0] as unknown as [unknown, Array<{ to: Types.ObjectId; type: string; key: string; body: string; noEmail?: boolean }>, unknown];
    expect(queueTx).toBe(tx);
    const to = items.map((i) => i.to.toString());
    expect(new Set(to).size).toBe(to.length);
    expect(to.sort()).toEqual([ada, bayo, chidi, dayo, refUser, owner, organiser].map(String).sort());
    // Ada plays and lends her phone to the guest referee: one notice, both lines.
    const forAda = items.find((i) => i.to.equals(ada))!;
    expect(forAda.body).toBe(
      'Group A · Matchday 3 postponed from Fri 18 Dec, 6:24 PM to Sat 19 Dec, 6:00 PM. Reason: Rain. ' +
        'Tunde (guest referee, on your phone) referees 1 match on Discovery Park, now on Sat 19 Dec from 6:24 PM. Please let them know. Reason: Rain.',
    );
    expect(items.find((i) => i.to.equals(refUser))!.body).toBe('Your match on Discovery Park moved to Sat 19 Dec from 6:00 PM. Reason: Rain.');
    const forOwner = items.find((i) => i.to.equals(owner))!;
    expect(forOwner.type).toBe(NOTIFICATION_TYPE.TOURNAMENT_BOOKING_UPDATE);
    expect(forOwner.body).toBe('Discovery Park Tournament will also use Discovery Park on Sat 19 Dec, 18:00–21:00: 2 postponed matches.');
    expect(items.find((i) => i.to.equals(organiser))!.noEmail).toBe(true);

    // Guests are listed too, with who was asked to pass it on.
    expect(result.callReferees).toEqual([{ name: 'Tunde', phone: '08030000000', pitchName: 'Discovery Park', relayedTo: { userId: ada.toString(), name: 'Ada' } }]);

    // Friday keeps its played match, so it stays booked.
    expect(result.releasedDays).toEqual([]);

    // After the commit: live update.
    expect(state.pitchesChanged).toHaveBeenCalled();
    expect(state.publish).toHaveBeenCalledWith(tournamentId, 'schedule.postponed');
  });

  it('a day the pitch already has: its hours apply, no new day, no free check', async () => {
    bulkWrite.mockResolvedValue({ matchedCount: 1 });
    const result = await postpone({ matchIds: [fridayTwo._id.toString()], toDate: '2026-12-20', startTime: '19:00' });
    expect(result.newDay).toBeNull();
    expect(result.moved[0].slotStart).toBe('2026-12-20T18:00:00.000Z');
    expect(holds.assertFree).not.toHaveBeenCalled();
    expect(tournamentUpdate).not.toHaveBeenCalled();
  });

  it('a second postponement keeps the first kick-off; no reason clears the old one', async () => {
    const first = new Date('2026-12-16T18:00:00Z');
    found.matches = [{ ...fridayTwo, postponedFrom: first, postponeReason: 'Rain' } as never, final];
    bulkWrite.mockResolvedValue({ matchedCount: 1 });
    await postpone({ fromDate: '2026-12-18', mustFinishBy: '21:00' });
    const [ops] = bulkWrite.mock.calls[0];
    expect(ops[0].updateOne.update.$set.postponedFrom).toBe(first);
    expect(ops[0].updateOne.update.$unset).toEqual(expect.objectContaining({ postponeReason: '' }));
  });

  it('only the organiser', async () => {
    await expect(postpone({ fromDate: '2026-12-18', mustFinishBy: '21:00' }, ada)).rejects.toMatchObject({ status: 403 });
    expect(bulkWrite).not.toHaveBeenCalled();
  });

  it('a live or finished match is refused', async () => {
    found.matches = [{ ...fridayOne, status: MATCH_STATUS.LIVE }, final];
    await expect(postpone({ matchIds: [fridayOne._id.toString()], mustFinishBy: '21:00' })).rejects.toMatchObject({ status: 400 });
    expect(bulkWrite).not.toHaveBeenCalled();
  });

  it('a whole day and picked matches at once is refused; a new day needs its finish time', async () => {
    await expect(postpone({ fromDate: '2026-12-18', matchIds: [fridayOne._id.toString()] })).rejects.toMatchObject({ status: 400 });
    await expect(postpone({ fromDate: '2026-12-18' })).rejects.toMatchObject({ status: 400 });
  });

  it('the pitch is busy that day → 409, nothing moved, nobody told', async () => {
    holds.assertFree.mockRejectedValueOnce(Object.assign(new Error('Discovery Park already has a session booked'), { status: 409 }));
    await expect(postpone({ fromDate: '2026-12-18', mustFinishBy: '21:00' })).rejects.toMatchObject({ status: 409 });
    expect(bulkWrite).not.toHaveBeenCalled();
    expect(announcer.queue).not.toHaveBeenCalled();
    expect(state.publish).not.toHaveBeenCalled();
  });

  it('a match changed meanwhile → 409 and the whole postponement aborts', async () => {
    bulkWrite.mockResolvedValue({ matchedCount: 1 });
    await expect(postpone({ fromDate: '2026-12-18', mustFinishBy: '21:00' })).rejects.toMatchObject({ status: 409 });
    expect(announcer.queue).not.toHaveBeenCalled();
    expect(state.publish).not.toHaveBeenCalled();
  });

  it('a refused plan (too late for the day) → 409 with its code', async () => {
    await expect(postpone({ fromDate: '2026-12-18', startTime: '20:30', mustFinishBy: '21:00' })).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ details: expect.objectContaining({ code: 'RESCHEDULE_TOO_LATE' }) }),
    });
  });

  describe('releasing a day nothing is left on', () => {
    const itemsQueued = () => (announcer.queue.mock.calls[0] as unknown as [unknown, Array<{ to: Types.ObjectId; body: string }>])[1];

    it('Friday with only moved matches is released: free for sessions, out of the tournament days, owner told', async () => {
      found.matches = [fridayOne, fridayTwo, final]; // nothing played on Friday
      const result = await postpone({ fromDate: '2026-12-18', mustFinishBy: '21:00' });

      expect(result.releasedDays).toEqual([{ bookingId: bookingId.toString(), pitchName: 'Discovery Park', date: '2026-12-18' }]);
      const [, { $set }] = tournamentUpdate.mock.calls[0];
      expect($set.pitches[0].days.map((d: { date: string; status: string }) => `${d.date} ${d.status}`)).toEqual([
        '2026-12-16 APPROVED', '2026-12-18 RELEASED', '2026-12-19 APPROVED', '2026-12-20 APPROVED',
      ]);
      expect($set.days.map((d: { date: string }) => d.date)).toEqual(['2026-12-16', '2026-12-19', '2026-12-20']);
      expect(state.pitchesChanged).toHaveBeenCalled();
      expect(itemsQueued().find((i) => i.to.equals(owner))!.body).toBe(
        'Discovery Park Tournament will also use Discovery Park on Sat 19 Dec, 18:00–21:00: 2 postponed matches. Fri 18 Dec is free again for sessions.',
      );
    });

    it('released even when moving onto a day the pitch already has (the only write is the release)', async () => {
      found.matches = [fridayTwo, final];
      bulkWrite.mockResolvedValue({ matchedCount: 1 });
      const result = await postpone({ fromDate: '2026-12-18', toDate: '2026-12-20', startTime: '19:00' });
      expect(result.newDay).toBeNull();
      expect(result.releasedDays.map((d) => d.date)).toEqual(['2026-12-18']);
      expect(holds.assertFree).not.toHaveBeenCalled();
      expect(tournamentUpdate).toHaveBeenCalledTimes(1);
    });

    it('a released day can be postponed back onto (a new day again, after the free check)', async () => {
      found.tournament = tournament();
      found.tournament.pitches[0].days[1] = { ...found.tournament.pitches[0].days[1], status: TournamentPitchDayStatus.RELEASED };
      const sunday = match('Group B · Matchday 3', '2026-12-20T18:00:00Z');
      found.matches = [sunday, final];
      bulkWrite.mockResolvedValue({ matchedCount: 1 });
      const result = await postpone({ matchIds: [sunday._id.toString()], toDate: '2026-12-18', mustFinishBy: '21:00' });
      expect(result.newDay?.date).toBe('2026-12-18');
      expect(holds.assertFree).toHaveBeenCalled();
      const [, { $set }] = tournamentUpdate.mock.calls[0];
      expect($set.pitches[0].days.find((d: { date: string }) => d.date === '2026-12-18').status).toBe('APPROVED');
    });
  });

  it("a guest on the organiser's phone: the line goes into the organiser's notice", async () => {
    guest.deviceOwner = organiser;
    try {
      await postpone({ fromDate: '2026-12-18', mustFinishBy: '21:00' });
      const items = (announcer.queue.mock.calls[0] as unknown as [unknown, Array<{ to: Types.ObjectId; body: string }>])[1];
      const forOrganiser = items.filter((i) => i.to.equals(organiser));
      expect(forOrganiser).toHaveLength(1);
      expect(forOrganiser[0].body).toBe(
        'Tunde (guest referee, on your phone) referees 1 match on Discovery Park, now on Sat 19 Dec from 6:24 PM. Please let them know. 2 matches moved to Sat 19 Dec.',
      );
    } finally {
      guest.deviceOwner = ada;
    }
  });
});
