import { Injectable, Logger } from '@nestjs/common';
import { ClientSession, Types } from 'mongoose';
import { Tournament, TournamentPitch } from '@app/common';
import { lagosTimeLabel } from '@app/common/utils/lagos-time';
import { NotificationOutboxService } from 'src/notifications/notification-outbox.service';
import { EmailBatchParams, NOTIFICATION_TYPE } from 'src/notifications/notification.types';
import { NotificationService } from 'src/notifications/notification.service';
import { UserRepository } from 'src/users/users.repository';

export interface Announcement {
  to: Types.ObjectId;
  type: NOTIFICATION_TYPE;
  title: string; // push / in-app
  body: string;
  key: string; // dedupe: the same key is never sent twice
  pitch?: TournamentPitch; // fills the email's pitch and hire rows
  payload?: Record<string, string>;
  email?: Partial<Record<'decision' | 'reasonLine' | 'nextLine', string>>; // per-person email wording
  noEmail?: boolean; // push + in-app only
}

const dayLabel = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', weekday: 'short', day: 'numeric', month: 'short' });
export const formatNaira = (kobo: number) => `₦${(kobo / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;

// "Sat 21 Nov" in Lagos time.
export const dateLabel = (at: Date) => dayLabel.format(at);

// "Sat 21 Nov, 2:00 PM" in Lagos time (one match slot).
export const slotLabel = (at: Date) => `${dayLabel.format(at)}, ${lagosTimeLabel(at)}`;

// "Sat 21 Nov, 2:00 PM – 5:00 PM (+1 more day)" in Lagos time.
export function whenLabel(t: { days: Array<{ startsAt: Date; endsAt: Date }> }): string {
  const first = t.days[0];
  if (!first) return '';
  const more = t.days.length > 1 ? ` (+${t.days.length - 1} more day${t.days.length > 2 ? 's' : ''})` : '';
  return `${dayLabel.format(new Date(first.startsAt))}, ${lagosTimeLabel(new Date(first.startsAt))} – ${lagosTimeLabel(new Date(first.endsAt))}${more}`;
}

const hireLabel = (pitch: TournamentPitch) =>
  pitch.hireTotal === null || pitch.hireTotal === undefined ? 'Not set — agree it with the owner' : `${formatNaira(pitch.hireTotal)} (paid directly to the owner)`;

@Injectable()
export class TournamentAnnouncer {
  private readonly logger = new Logger(TournamentAnnouncer.name);

  constructor(
    private readonly outbox: NotificationOutboxService,
    private readonly notifications: NotificationService,
    private readonly users: UserRepository,
  ) {}

  // Every tournament notification goes out three ways, like session ones:
  // in-app (the user's notifications stream) and push via the outbox, and an
  // email. Emails go only for notifications newly queued (the dedupe key), so
  // a retried request never emails twice. Never throws: the change that
  // caused it has already happened.
  async announce(t: Tournament, items: Announcement[]): Promise<void> {
    if (!items.length) return;
    try {
      await this.emailQueued(t, items, await this.queue(t, items));
    } catch (error) {
      this.logger.error(`Failed to send tournament notifications for ${t._id}: ${(error as Error).message}`);
    }
  }

  // Push + in-app rows into the outbox (its dispatcher delivers and retries
  // them). With `tx`, inside the caller's transaction: saved with the change
  // or not at all; keys must then be new (see enqueueManyReturningKeys).
  // Returns the keys newly queued. Throws.
  queue(t: Tournament, items: Announcement[], tx?: ClientSession): Promise<Set<string>> {
    if (!items.length) return Promise.resolve(new Set());
    return this.outbox.enqueueManyReturningKeys(
      items.map((item) => ({
        params: {
          type: item.type,
          targetUserId: item.to.toString(),
          title: item.title,
          body: item.body,
          payload: { tournamentId: t._id.toString(), ...item.payload },
        },
        options: { dedupeKey: item.key },
      })),
      tx,
    );
  }

  // The emails for the items just queued (one provider batch per type).
  // Never throws. Not retried if the provider fails.
  async emailQueued(t: Tournament, items: Announcement[], queued: Set<string>): Promise<void> {
    try {
      const contacts = await this.users.contactsOf(items.map((item) => item.to));
      const byType = new Map<NOTIFICATION_TYPE, EmailBatchParams['recipients']>();
      for (const item of items.filter((i) => queued.has(i.key) && !i.noEmail)) {
        const contact = contacts.get(item.to.toString());
        if (!contact?.email) continue;
        const recipients = byType.get(item.type) ?? [];
        recipients.push({
          to: contact.email,
          // Every recipient gets every field (TOURNAMENT_EMAIL_FIELDS): batch
          // providers take the field names from the first recipient.
          variables: {
            firstName: contact.firstName || 'there',
            tournamentName: t.name,
            // About one pitch: that booking's own days.
            when: whenLabel(item.pitch?.days?.length ? item.pitch : t),
            pitchName: item.pitch?.name ?? '',
            hire: item.pitch ? hireLabel(item.pitch) : '',
            decision: '',
            reasonLine: '',
            nextLine: '',
            ...item.email,
          },
        });
        byType.set(item.type, recipients);
      }
      for (const [type, recipients] of byType) await this.notifications.sendEmailBatch({ type, recipients });
    } catch (error) {
      this.logger.error(`Failed to send tournament notifications for ${t._id}: ${(error as Error).message}`);
    }
  }
}
