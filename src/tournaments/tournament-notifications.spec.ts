import { Types } from 'mongoose';
import { Tournament, TournamentPitch, TournamentPitchStatus } from '@app/common';
import { TOURNAMENT_EMAIL_FIELDS } from '@app/common/utils/mail/templates';
import { NOTIFICATION_TYPE } from 'src/notifications/notification.types';
import { TournamentsService } from './tournaments.service';

// Every tournament notification goes out as in-app + push (outbox) and as an
// email, once.
type Announce = (t: Tournament, items: Array<Record<string, unknown>>) => Promise<void>;

describe('tournament notifications', () => {
  const ownerA = new Types.ObjectId();
  const ownerB = new Types.ObjectId();
  const pitch = (owner: Types.ObjectId, name: string, hireTotal: number | null): TournamentPitch => ({
    _id: new Types.ObjectId(), location: new Types.ObjectId(), owner, name,
    hirePerHour: hireTotal === null ? null : hireTotal / 3, hireTotal, status: TournamentPitchStatus.PENDING,
  });
  const lakowe = pitch(ownerA, 'Lakowe Turf', 2_400_000);
  const tiger = pitch(ownerB, 'Tiger Sports', null);
  const tournament = {
    _id: new Types.ObjectId(),
    name: 'Lekki Super Cup',
    days: [{ date: '2026-11-21', startTime: '14:00', mustFinishBy: '17:00', startsAt: new Date('2026-11-21T13:00:00Z'), endsAt: new Date('2026-11-21T16:00:00Z') }],
    pitches: [lakowe, tiger],
  } as unknown as Tournament;

  let queued: Set<string>;
  let outbox: { enqueueManyReturningKeys: jest.Mock };
  let notifications: { sendEmailBatch: jest.Mock };
  let users: { contactsOf: jest.Mock };
  let announce: Announce;

  beforeEach(() => {
    queued = new Set();
    outbox = { enqueueManyReturningKeys: jest.fn(async (items: Array<{ options: { dedupeKey: string } }>) => new Set([...items.map((i) => i.options.dedupeKey)].filter((k) => !queued.has(k)))) };
    notifications = { sendEmailBatch: jest.fn().mockResolvedValue({ sent: 1, failed: 0 }) };
    users = {
      contactsOf: jest.fn().mockResolvedValue(
        new Map([
          [ownerA.toString(), { email: 'a@example.com', firstName: 'Ade' }],
          [ownerB.toString(), { email: 'b@example.com' }],
        ]),
      ),
    };
    const service = new TournamentsService(
      {} as never, {} as never, {} as never, {} as never,
      outbox as never, notifications as never, users as never, {} as never,
    );
    announce = (service as unknown as { announce: Announce }).announce.bind(service);
  });

  const requests = () =>
    [lakowe, tiger].map((p) => ({
      to: p.owner, type: NOTIFICATION_TYPE.TOURNAMENT_BOOKING_REQUEST, title: `Tournament booking request: ${p.name}`,
      body: 'x', key: `tournament-booking-request:${p._id}`, pitch: p, payload: { bookingId: p._id.toString() },
    }));

  it('queues in-app + push for each owner and emails them in one batch', async () => {
    await announce(tournament, requests());

    const [items] = outbox.enqueueManyReturningKeys.mock.calls[0];
    expect(items).toHaveLength(2);
    expect(items[0].params).toMatchObject({ targetUserId: ownerA.toString(), payload: { tournamentId: tournament._id.toString(), bookingId: lakowe._id.toString() } });

    expect(notifications.sendEmailBatch).toHaveBeenCalledTimes(1);
    const { type, recipients } = notifications.sendEmailBatch.mock.calls[0][0];
    expect(type).toBe(NOTIFICATION_TYPE.TOURNAMENT_BOOKING_REQUEST);
    expect(recipients.map((r: { to: string }) => r.to)).toEqual(['a@example.com', 'b@example.com']);
    expect(recipients[0].variables).toMatchObject({ firstName: 'Ade', pitchName: 'Lakowe Turf', hire: '₦24,000 (paid directly to the owner)' });
    expect(recipients[1].variables).toMatchObject({ firstName: 'there', hire: 'Not set — agree it with the owner' });
    expect(recipients[0].variables.when).toMatch(/^Sat 21 Nov, 2:00 PM – 5:00 PM$/);
  });

  it('every recipient carries every tournament email field, whatever the provider', async () => {
    await announce(tournament, requests());
    for (const r of notifications.sendEmailBatch.mock.calls[0][0].recipients) {
      expect(Object.keys(r.variables).sort()).toEqual([...TOURNAMENT_EMAIL_FIELDS].sort());
    }
  });

  it('a notification already queued (retry) is not emailed again', async () => {
    queued.add(`tournament-booking-request:${lakowe._id}`);
    await announce(tournament, requests());
    const { recipients } = notifications.sendEmailBatch.mock.calls[0][0];
    expect(recipients.map((r: { to: string }) => r.to)).toEqual(['b@example.com']);
  });

  it('never throws — the change that caused it already happened', async () => {
    outbox.enqueueManyReturningKeys.mockRejectedValueOnce(new Error('db down'));
    await expect(announce(tournament, requests())).resolves.toBeUndefined();
    expect(notifications.sendEmailBatch).not.toHaveBeenCalled();
  });
});
