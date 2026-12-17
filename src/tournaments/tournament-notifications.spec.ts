import { Types } from 'mongoose';
import { Tournament, TournamentPitch, TournamentPitchStatus } from '@app/common';
import { TOURNAMENT_EMAIL_FIELDS } from '@app/common/utils/mail/templates';
import { NOTIFICATION_TYPE } from 'src/notifications/notification.types';
import { TournamentAnnouncer } from './tournament-announcer';

// Every tournament notification goes out as in-app + push (outbox) and as an
// email, once.
type Announce = (t: Tournament, items: Array<Record<string, unknown>>) => Promise<void>;

describe('tournament notifications', () => {
  const ownerA = new Types.ObjectId();
  const ownerB = new Types.ObjectId();
  const pitch = (owner: Types.ObjectId, name: string, hireTotal: number | null): TournamentPitch => ({
    _id: new Types.ObjectId(), location: new Types.ObjectId(), owner, name,
    hirePerHour: hireTotal === null ? null : hireTotal / 3, hireTotal, status: TournamentPitchStatus.PENDING, days: [],
  });
  const lakowe = pitch(ownerA, 'Lakowe Turf', 2_400_000);
  const tiger = pitch(ownerB, 'Tiger Sports', null);
  const tournament = {
    _id: new Types.ObjectId(),
    name: 'Lekki Super Cup',
    days: [{ date: '2026-11-21', startTime: '14:00', mustFinishBy: '17:00', startsAt: new Date('2026-11-21T13:00:00Z'), endsAt: new Date('2026-11-21T16:00:00Z') }],
    pitches: [lakowe, tiger],
  } as unknown as Tournament;

  let outbox: { enqueueManyReturningKeys: jest.Mock };
  let users: { contactsOf: jest.Mock };
  let announcer: TournamentAnnouncer;
  let announce: Announce;

  beforeEach(() => {
    outbox = { enqueueManyReturningKeys: jest.fn(async (items: Array<{ options: { dedupeKey: string } }>) => new Set(items.map((i) => i.options.dedupeKey))) };
    users = {
      contactsOf: jest.fn().mockResolvedValue(
        new Map([
          [ownerA.toString(), { email: 'a@example.com', firstName: 'Ade' }],
          [ownerB.toString(), { email: 'b@example.com' }],
        ]),
      ),
    };
    announcer = new TournamentAnnouncer(outbox as never, users as never);
    announce = announcer.announce.bind(announcer) as unknown as Announce;
  });

  const requests = () =>
    [lakowe, tiger].map((p) => ({
      to: p.owner, type: NOTIFICATION_TYPE.TOURNAMENT_BOOKING_REQUEST, title: `Tournament booking request: ${p.name}`,
      body: 'x', key: `tournament-booking-request:${p._id}`, pitch: p, payload: { bookingId: p._id.toString() },
    }));
  type Queued = { params: { targetUserId: string; payload: Record<string, string> }; options: { dedupeKey: string; email?: { type: string; to: string; variables: Record<string, string> } } };
  const queuedItems = (): Queued[] => outbox.enqueueManyReturningKeys.mock.calls[0][0];

  it('queues in-app + push + the email for each owner, in one insert (sent and retried by the outbox)', async () => {
    await announce(tournament, requests());

    expect(outbox.enqueueManyReturningKeys).toHaveBeenCalledTimes(1);
    const items = queuedItems();
    expect(items).toHaveLength(2);
    expect(items[0].params).toMatchObject({ targetUserId: ownerA.toString(), payload: { tournamentId: tournament._id.toString(), bookingId: lakowe._id.toString() } });

    const emails = items.map((i) => i.options.email!);
    expect(emails.map((e) => [e.type, e.to])).toEqual([
      [NOTIFICATION_TYPE.TOURNAMENT_BOOKING_REQUEST, 'a@example.com'],
      [NOTIFICATION_TYPE.TOURNAMENT_BOOKING_REQUEST, 'b@example.com'],
    ]);
    expect(emails[0].variables).toMatchObject({ firstName: 'Ade', pitchName: 'Lakowe Turf', hire: '₦24,000 (paid directly to the owner)' });
    expect(emails[1].variables).toMatchObject({ firstName: 'there', hire: 'Not set — agree it with the owner' });
    expect(emails[0].variables.when).toMatch(/^Sat 21 Nov, 2:00 PM – 5:00 PM$/);
  });

  it('every email carries every tournament email field, whatever the provider', async () => {
    await announce(tournament, requests());
    for (const item of queuedItems()) {
      expect(Object.keys(item.options.email!.variables).sort()).toEqual([...TOURNAMENT_EMAIL_FIELDS].sort());
    }
  });

  it('no email for noEmail items or people without an address (push + in-app still queued)', async () => {
    users.contactsOf.mockResolvedValue(new Map([[ownerB.toString(), {}]]));
    const [a, b] = requests();
    await announce(tournament, [{ ...a, noEmail: true }, b]);
    expect(queuedItems().map((i) => i.options.email)).toEqual([undefined, undefined]);
    expect(users.contactsOf).toHaveBeenCalledWith([ownerB]);
  });

  it('queue() writes inside the caller\'s transaction', async () => {
    const tx = { id: 'tx' };
    await announcer.queue(tournament, requests() as never, tx as never);
    expect(outbox.enqueueManyReturningKeys.mock.calls[0][1]).toBe(tx);
  });

  it('never throws — the change that caused it already happened', async () => {
    outbox.enqueueManyReturningKeys.mockRejectedValueOnce(new Error('db down'));
    await expect(announce(tournament, requests())).resolves.toBeUndefined();
  });
});
