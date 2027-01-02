import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Types } from 'mongoose';
import {
  CustomHttpException,
  internationalisePhoneNumber,
  MATCH_STATUS,
  PUBLIC_USER_FIELDS,
  REFEREE_MODE,
  REFEREE_STATUS,
  Tournament,
  TournamentMatch,
  TournamentPitchStatus,
  TournamentReferee,
  TournamentStatus,
} from '@app/common';
import { NotificationOutboxService } from 'src/notifications/notification-outbox.service';
import { NOTIFICATION_TYPE } from 'src/notifications/notification.types';
import { UserRepository } from 'src/users/users.repository';
import { TeamRepository } from '../teams.repository';
import { TournamentRepository } from '../tournaments.repository';
import { TournamentMatchRepository } from '../fixtures/tournament-match.repository';
import { TournamentRefereeRepository } from './tournament-referee.repository';
import { TournamentMatchEventService } from '../matches/tournament-match-event.service';

const S = TournamentStatus;
// Referees can be lined up from when entries open until play ends.
const MANAGEABLE = [S.OPEN, S.AWAITING_DECISION, S.TEAMS_LOCKED, S.SCHEDULED, S.LIVE];
// Before the schedule is published, an entry can simply be removed.
const BEFORE_PUBLISH = [S.OPEN, S.AWAITING_DECISION, S.TEAMS_LOCKED];
// NDPR: guest referees' phone numbers are kept this long after the end.
export const GUEST_PHONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const bad = (message: string) => new CustomHttpException(message, HttpStatus.BAD_REQUEST);
const forbidden = (message: string) => new CustomHttpException(message, HttpStatus.FORBIDDEN);
const notFound = (what: string) => new CustomHttpException(`${what} not found`, HttpStatus.NOT_FOUND);
const oid = (id: string | Types.ObjectId) => {
  if (!Types.ObjectId.isValid(id)) throw bad('Invalid id');
  return new Types.ObjectId(id.toString());
};
const isDuplicate = (error: unknown) => (error as { code?: number })?.code === 11000;

// A tournament's referees, per pitch — the session referee rules
// (src/referees/referees.service.ts) with the organiser (and, for referees on
// their phone, the tournament's captains) in the session captain's place:
//   - invite an i-One user to referee on their own phone (they accept/decline);
//   - a guest referees on the organiser's or a captain's phone (accepted at once,
//     linked to an account when the phone matches one).
// Nobody playing in the tournament can referee it.
// A referee's tournament is still on.
const ON_STATUSES: TournamentStatus[] = [TournamentStatus.TEAMS_LOCKED, TournamentStatus.SCHEDULED, TournamentStatus.LIVE];

@Injectable()
export class TournamentRefereesService {
  private readonly logger = new Logger(TournamentRefereesService.name);

  constructor(
    private readonly tournaments: TournamentRepository,
    private readonly teams: TeamRepository,
    private readonly referees: TournamentRefereeRepository,
    private readonly matches: TournamentMatchRepository,
    private readonly users: UserRepository,
    private readonly outbox: NotificationOutboxService,
    private readonly matchEvents: TournamentMatchEventService,
  ) {}

  // Organiser picks an i-One user to referee a pitch on their own phone.
  async invite(tournamentId: string, organiserId: string, bookingId: string, userId: string) {
    const t = await this.manageable(tournamentId);
    if (!t.organizer.equals(oid(organiserId))) throw forbidden('Only the organiser can invite referees');
    const booking = this.booking(t, bookingId);
    const invitee = await this.users.findOne({ _id: oid(userId) });
    if (!invitee) throw notFound('User');
    await this.assertNotPlaying(t._id, invitee._id as Types.ObjectId);

    const key = { tournament: t._id, bookingId: booking._id, user: invitee._id as Types.ObjectId };
    const existing = await this.referees.findOne(key);
    if (existing && existing.status !== REFEREE_STATUS.DECLINED) throw bad('This person is already on the referee list for this pitch');
    const fields = { mode: REFEREE_MODE.OWN_PHONE, status: REFEREE_STATUS.INVITED, invitedBy: oid(organiserId) };
    let entry: TournamentReferee;
    if (existing) {
      // Re-inviting someone who declined; filtered on DECLINED so a racing accept can't be overwritten.
      entry = await this.referees.findOneAndUpdate(
        { _id: existing._id, status: REFEREE_STATUS.DECLINED },
        { ...fields, $unset: { respondedAt: 1, deviceOwner: 1 } },
      );
      if (!entry) throw bad('This person is already on the referee list for this pitch');
    } else {
      entry = await this.create({ ...key, ...fields });
    }

    this.outbox
      .enqueue({
        type: NOTIFICATION_TYPE.REFEREE_INVITE,
        targetUserId: invitee._id.toString(),
        title: 'Referee invite',
        body: `You've been picked to referee at ${t.name} (${booking.name}). Tap to accept or decline.`,
        payload: { tournamentId: t._id.toString(), refereeId: entry._id.toString() },
      })
      .catch((error: Error) => this.logger.error(`Failed to queue REFEREE_INVITE: ${error.message}`));
    return this.toPublic(entry, t);
  }

  async respond(refereeId: string, userId: string, accept: boolean) {
    const entry = await this.referees.findOne({ _id: oid(refereeId) });
    if (!entry || !entry.user?.equals(oid(userId))) throw notFound('Referee invite');
    if (accept) await this.assertNotPlaying(entry.tournament, oid(userId));
    const updated = await this.referees.respond(entry._id as Types.ObjectId, oid(userId), accept);
    if (!updated) throw new CustomHttpException('This invite has already been answered', HttpStatus.CONFLICT);
    const t = await this.tournaments.findRaw().findById(entry.tournament).lean<Tournament>().exec();
    return this.toPublic(updated, t);
  }

  // The organiser or a captain hands their phone to a referee (Referee mode).
  async addOnDevice(tournamentId: string, ownerId: string, bookingId: string, guestName: string, rawPhone: string) {
    const t = await this.manageable(tournamentId);
    const owner = oid(ownerId);
    const isCaptain = (await this.teams.findActive(t._id)).some((team) => team.captain.equals(owner));
    if (!t.organizer.equals(owner) && !isCaptain) throw forbidden("Only the organiser or a captain can add a referee on their phone");
    const booking = this.booking(t, bookingId);

    // Strip spacing here too: internationalisePhoneNumber works on digit counts.
    const guestPhone = internationalisePhoneNumber(rawPhone.replace(/[\s-]/g, ''));
    const linked = await this.users.findOne({ phoneNumber: guestPhone });
    if (linked) await this.assertNotPlaying(t._id, linked._id as Types.ObjectId);

    const key = linked
      ? { tournament: t._id, bookingId: booking._id, user: linked._id as Types.ObjectId }
      : { tournament: t._id, bookingId: booking._id, guestPhone };
    const existing = await this.referees.findOne(key);
    if (existing?.status === REFEREE_STATUS.ACCEPTED && existing.mode === REFEREE_MODE.OWN_PHONE) {
      throw bad('This person is already refereeing this pitch on their own phone');
    }
    const fields = {
      guestName: guestName.trim(),
      guestPhone,
      mode: REFEREE_MODE.CAPTAIN_DEVICE,
      deviceOwner: owner,
      status: REFEREE_STATUS.ACCEPTED,
      invitedBy: owner,
      respondedAt: new Date(),
    };
    const entry = existing ? await this.referees.findOneAndUpdate({ _id: existing._id }, fields) : await this.create({ ...key, ...fields });
    return this.toPublic(entry, t);
  }

  // The roster: for the organiser, captains and the referees themselves.
  async roster(tournamentId: string, viewerId: string) {
    const t = await this.tournaments.findRaw().findById(oid(tournamentId)).lean<Tournament>().exec();
    if (!t) throw notFound('Tournament');
    const viewer = oid(viewerId);
    const entries = await this.referees.forTournament(t._id);
    const isCaptain = (await this.teams.findActive(t._id)).some((team) => team.captain.equals(viewer));
    const onRoster = entries.some((e) => e.user?.equals(viewer) || e.deviceOwner?.equals(viewer));
    if (!t.organizer.equals(viewer) && !isCaptain && !onRoster) throw forbidden('Only the organiser, captains and referees can see the referees');
    const people = await this.users
      .findRaw()
      .find({ _id: { $in: entries.flatMap((e) => [e.user, e.deviceOwner]).filter(Boolean) } })
      .select(PUBLIC_USER_FIELDS)
      .lean<Array<{ _id: Types.ObjectId }>>()
      .exec();
    const person = (id?: Types.ObjectId) => (id ? people.find((p) => p._id.equals(id)) ?? null : null);
    return entries.map((e) => ({ ...this.toPublic(e, t), user: person(e.user), deviceOwner: person(e.deviceOwner) }));
  }

  // Before the schedule is published; afterwards swap a match's referee instead.
  async remove(tournamentId: string, organiserId: string, refereeId: string) {
    const t = await this.tournaments.findRaw().findById(oid(tournamentId)).lean<Tournament>().exec();
    if (!t) throw notFound('Tournament');
    if (!t.organizer.equals(oid(organiserId))) throw forbidden('Only the organiser can remove referees');
    if (!BEFORE_PUBLISH.includes(t.status)) throw bad('Referees can be removed until the schedule is published; after that, swap the referee on a match');
    const entry = await this.referees.findOne({ _id: oid(refereeId), tournament: t._id });
    if (!entry) throw notFound('Referee');
    await this.referees.findRaw().deleteOne({ _id: entry._id }).exec();
    return { removed: true };
  }

  // A user's tournament refereeing: on their own phone, or guests on their phone.
  // Each entry says whether it's still on (fix #2: the refereeing status
  // kept showing after the match ended): `active` while accepted, the
  // tournament is on and one of its matches isn't over; `liveMatch` while
  // it's refereeing one now. Two reads after the entries, in parallel.
  async mine(userId: string) {
    const entries = await this.referees.forUser(oid(userId));
    if (!entries.length) return [];
    const ids = [...new Set(entries.map((e) => e.tournament.toString()))].map((id) => new Types.ObjectId(id));
    const [tournaments, open] = await Promise.all([
      this.tournaments.findRaw().find({ _id: { $in: ids } }).lean<Tournament[]>().exec(),
      this.matches
        .findRaw()
        .find({ referee: { $in: entries.map((e) => e._id) }, status: { $in: [MATCH_STATUS.SCHEDULED, MATCH_STATUS.LIVE] } })
        .select('referee status label')
        .lean<Array<Pick<TournamentMatch, '_id' | 'referee' | 'status' | 'label'>>>()
        .exec(),
    ]);
    const byId = new Map(tournaments.map((t) => [t._id.toString(), t]));
    const live = new Map<string, { matchId: string; label: string }>();
    const upcoming = new Set<string>();
    for (const m of open) {
      const ref = String(m.referee);
      if (m.status === MATCH_STATUS.LIVE) live.set(ref, { matchId: m._id.toString(), label: m.label });
      upcoming.add(ref);
    }
    return entries.map((e) => {
      const t = byId.get(e.tournament.toString()) ?? null;
      const key = e._id.toString();
      const on = e.status === REFEREE_STATUS.ACCEPTED && !!t && ON_STATUSES.includes(t.status) && upcoming.has(key);
      return {
        ...this.toPublic(e, t),
        tournament: t ? { _id: t._id.toString(), name: t.name, status: t.status, startsAt: t.startsAt } : null,
        active: on,
        liveMatch: on ? (live.get(key) ?? null) : null,
      };
    });
  }

  // Swap (or remove, refereeId null) a match's referee — the organiser, or the
  // current referee acting through their own login or the phone they're on.
  async swapMatchReferee(matchId: string, actorId: string, refereeId: string | null) {
    const match = await this.matches.findOne({ _id: oid(matchId) });
    if (!match) throw notFound('Match');
    const t = await this.tournaments.findRaw().findById(match.tournament).lean<Tournament>().exec();
    if (!t) throw notFound('Tournament');
    const actor = oid(actorId);
    const current = match.referee ? await this.referees.findOne({ _id: match.referee }) : null;
    if (!t.organizer.equals(actor) && !(current && actsAs(current).equals(actor))) {
      throw forbidden("Only the organiser or the match's referee can change the referee");
    }
    let next: TournamentReferee | null = null;
    if (refereeId) {
      next = await this.referees.findOne({ _id: oid(refereeId), tournament: t._id });
      if (!next || next.status !== REFEREE_STATUS.ACCEPTED) throw bad('Pick a referee who has accepted');
      if (!next.bookingId.equals(match.bookingId)) throw bad("That referee is on another pitch — add them to this match's pitch first");
    }
    const updated = await this.matches.swapReferee(
      match._id as Types.ObjectId,
      match.referee,
      next ? (next._id as Types.ObjectId) : null,
      actor,
    );
    if (!updated) throw new CustomHttpException('This match just changed — refresh and try again', HttpStatus.CONFLICT);
    await this.matchEvents.emit({
      type: 'referee_changed',
      matchId: updated._id.toString(),
      tournamentId: t._id.toString(),
      referee: next ? next._id.toString() : null,
    });
    return { matchId: updated._id.toString(), referee: next ? this.toPublic(next, t) : null };
  }

  // Throws if this user plays in an active team of the tournament.
  async assertNotPlaying(tournament: Types.ObjectId, userId: Types.ObjectId): Promise<void> {
    if (await this.teams.findActiveForPlayer(tournament, userId)) throw bad("Players in this tournament can't referee it");
  }

  // NDPR: guest referees' phone numbers, 30 days after the tournament ended or was cancelled.
  @Cron(CronExpression.EVERY_DAY_AT_3AM, { name: 'tournament-referee-guest-phones' })
  async forgetGuestPhones(now = new Date()): Promise<number> {
    const ended = await this.tournaments
      .findRaw()
      .find({ status: { $in: [S.COMPLETED, S.CANCELLED] }, statusChangedAt: { $lte: new Date(now.getTime() - GUEST_PHONE_RETENTION_MS) } })
      .select('_id')
      .lean<Array<{ _id: Types.ObjectId }>>()
      .exec();
    const forgotten = await this.referees.forgetGuestPhones(ended.map((t) => t._id));
    if (forgotten) this.logger.log(`Forgot ${forgotten} guest referee phone number(s)`);
    return forgotten;
  }

  private async manageable(tournamentId: string): Promise<Tournament> {
    const t = await this.tournaments.findRaw().findById(oid(tournamentId)).lean<Tournament>().exec();
    if (!t) throw notFound('Tournament');
    if (!MANAGEABLE.includes(t.status)) throw bad(`Referees can't be added to a ${t.status} tournament`);
    return t;
  }

  private booking(t: Tournament, bookingId: string) {
    const booking = t.pitches.find((p) => p._id.equals(oid(bookingId)) && p.status === TournamentPitchStatus.APPROVED);
    if (!booking) throw notFound('Pitch');
    return booking;
  }

  private async create(doc: Partial<TournamentReferee>): Promise<TournamentReferee> {
    try {
      return await this.referees.create(doc);
    } catch (error) {
      if (isDuplicate(error)) throw bad('This person is already on the referee list for this pitch');
      throw error;
    }
  }

  // Never expose a guest's phone number.
  private toPublic(entry: TournamentReferee, t: Tournament | null) {
    const pitch = t?.pitches.find((p) => p._id.equals(entry.bookingId));
    return {
      _id: entry._id.toString(),
      tournamentId: entry.tournament.toString(),
      bookingId: entry.bookingId.toString(),
      pitchName: pitch?.name ?? null,
      mode: entry.mode,
      status: entry.status,
      user: entry.user ?? null,
      guestName: entry.guestName ?? null,
      deviceOwner: entry.deviceOwner ?? null,
      respondedAt: entry.respondedAt ?? null,
    };
  }
}

// Whose login a referee's requests arrive with (as the session rule `actsAs`).
export function actsAs(referee: TournamentReferee): Types.ObjectId {
  return referee.mode === REFEREE_MODE.CAPTAIN_DEVICE ? referee.deviceOwner! : referee.user!;
}
