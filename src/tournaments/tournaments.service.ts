import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import {
  CustomHttpException,
  PUBLIC_USER_FIELDS,
  Tournament,
  TournamentPitch,
  TournamentPrize,
  TournamentFormat,
  TournamentPitchStatus,
  TournamentStatus,
} from '@app/common';
import { lagosTimeLabel } from '@app/common/utils/lagos-time';
import { LocationRepository } from 'src/locations/locations.repository';
import { withinOpeningHours } from 'src/locations/opening-hours';
import { SessionRepository } from 'src/sessions/sessions.repository';
import { NotificationOutboxService } from 'src/notifications/notification-outbox.service';
import { EmailBatchParams, NOTIFICATION_TYPE } from 'src/notifications/notification.types';
import { NotificationService } from 'src/notifications/notification.service';
import { UserRepository } from 'src/users/users.repository';
import { DayInput, DayWindow } from './schedule/days';
import { estimate } from './schedule/estimate';
import {
  CreateTournamentDto,
  EstimateTournamentDto,
  ListTournamentsQueryDto,
  TournamentPrizeDto,
  UpdateTournamentDto,
} from './dto/tournament.dto';
import { SetupInput, setupProblem, timingProblem, windowsOrProblem } from './tournament-setup';
import { TournamentSnapshot, toTournamentSnapshot } from './tournament-snapshot';
import { TournamentStateService } from './tournament-state.service';
import { HOLDING_STATUSES, TournamentRepository } from './tournaments.repository';

const S = TournamentStatus;
// Once submitted, only these can change (the rest is what players and owners agreed to).
const EDITABLE_AFTER_SUBMIT = ['name', 'description', 'prize'] as const;
// The organiser can cancel any time before the first match.
const CANCELLABLE = [S.DRAFT, S.PENDING_PITCH_APPROVAL, S.OPEN, S.AWAITING_DECISION, S.TEAMS_LOCKED, S.SCHEDULED];
// Name, description and prize stay editable until play starts.
const EDITABLE_STATUSES = CANCELLABLE;

const bad = (message: string) => new CustomHttpException(message, HttpStatus.BAD_REQUEST);
const oid = (id: string | Types.ObjectId) => {
  if (!Types.ObjectId.isValid(id)) throw bad('Invalid id');
  return new Types.ObjectId(id.toString());
};

const toPrize = (prize: TournamentPrizeDto): TournamentPrize => ({
  type: prize.type,
  places: (prize.places ?? []).map(({ place, amount }) => ({ place, amount })),
  description: prize.description?.trim() || undefined,
});

interface Announcement {
  to: Types.ObjectId;
  type: NOTIFICATION_TYPE;
  title: string; // push / in-app
  body: string;
  key: string; // dedupe: the same key is never sent twice
  pitch?: TournamentPitch; // fills the email's pitch and hire rows
  payload?: Record<string, string>;
  email?: Partial<Record<'decision' | 'reasonLine' | 'nextLine', string>>; // per-person email wording
}

const dayLabel = new Intl.DateTimeFormat('en-GB', { timeZone: 'Africa/Lagos', weekday: 'short', day: 'numeric', month: 'short' });
const formatNaira = (kobo: number) => `₦${(kobo / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;

// "Sat 21 Nov, 2:00 PM – 5:00 PM (+1 more day)" in Lagos time.
function whenLabel(t: Pick<Tournament, 'days'>): string {
  const first = t.days[0];
  if (!first) return '';
  const more = t.days.length > 1 ? ` (+${t.days.length - 1} more day${t.days.length > 2 ? 's' : ''})` : '';
  return `${dayLabel.format(new Date(first.startsAt))}, ${lagosTimeLabel(new Date(first.startsAt))} – ${lagosTimeLabel(new Date(first.endsAt))}${more}`;
}

const hireLabel = (pitch: TournamentPitch) =>
  pitch.hireTotal === null || pitch.hireTotal === undefined ? 'Not set — agree it with the owner' : `${formatNaira(pitch.hireTotal)} (paid directly to the owner)`;

export interface TournamentDetail extends TournamentSnapshot {
  organizer: unknown;
  isOrganiser: boolean;
}

@Injectable()
export class TournamentsService {
  private readonly logger = new Logger(TournamentsService.name);

  constructor(
    private readonly tournaments: TournamentRepository,
    private readonly locations: LocationRepository,
    private readonly sessions: SessionRepository,
    private readonly state: TournamentStateService,
    private readonly outbox: NotificationOutboxService,
    private readonly notifications: NotificationService,
    private readonly users: UserRepository,
    @InjectConnection() private readonly connection: Connection,
  ) {}

  // ─── Estimate (T03) ──────────────────────────────────────────────────────
  estimate(dto: EstimateTournamentDto) {
    const days = windowsOrProblem(dto.days);
    if ('problem' in days) throw bad(days.problem);
    const result = estimate({ ...dto, changeoverMin: dto.changeoverMin ?? 10, days: days.windows });
    return { ...result, ...(dto.pitchCount && { pickedFits: result.options[dto.pitchCount - 1]?.fits ?? false }) };
  }

  // ─── Create / edit ───────────────────────────────────────────────────────
  async create(dto: CreateTournamentDto, organiserId: string): Promise<TournamentDetail> {
    const fields = await this.buildSetup(dto, oid(organiserId));
    const created = await this.tournaments.create({
      ...fields,
      name: dto.name.trim(),
      description: dto.description?.trim() ?? '',
      organizer: oid(organiserId),
      status: S.DRAFT,
      statusChangedAt: new Date(),
      registeredTeams: [],
    } as Tournament);
    return this.detail(created._id.toString(), organiserId);
  }

  async update(id: string, dto: UpdateTournamentDto, userId: string): Promise<TournamentDetail> {
    const current = await this.getOwnedByOrganiser(id, userId);

    if (current.status !== S.DRAFT) {
      if (!EDITABLE_STATUSES.includes(current.status)) throw bad(`A ${current.status} tournament can't be edited`);
      const locked = Object.keys(dto).filter(
        (key) => dto[key as keyof UpdateTournamentDto] !== undefined && !(EDITABLE_AFTER_SUBMIT as readonly string[]).includes(key),
      );
      if (locked.length) {
        throw bad(`Once sent for approval only the name, description and prize can change (not ${locked.join(', ')})`);
      }
    }

    const merged: CreateTournamentDto = {
      name: dto.name ?? current.name,
      description: dto.description ?? current.description,
      format: dto.format ?? current.format,
      teamCount: dto.teamCount ?? current.teamCount,
      groups: dto.groups !== undefined ? dto.groups : current.groups,
      thirdPlaceMatch: dto.thirdPlaceMatch ?? current.thirdPlaceMatch,
      squadSize: dto.squadSize ?? current.squadSize,
      playersPerSide: dto.playersPerSide ?? current.playersPerSide,
      matchLengthMin: dto.matchLengthMin ?? current.matchLengthMin,
      changeoverMin: dto.changeoverMin ?? current.changeoverMin,
      days: dto.days ?? current.days.map(({ date, startTime, mustFinishBy }) => ({ date, startTime, mustFinishBy })),
      city: dto.city ?? current.city,
      pitchIds: dto.pitchIds ?? current.pitches.map((p) => p.location.toString()),
      entry: dto.entry ?? current.entry,
      prize: dto.prize ?? current.prize,
    };

    let set: Partial<Tournament>;
    if (current.status === S.DRAFT) {
      const fields = await this.buildSetup(merged, current.organizer, current);
      set = { ...fields, name: merged.name.trim(), description: merged.description?.trim() ?? '' };
    } else {
      const problem = setupProblem(this.setupInput(merged));
      if (problem) throw bad(problem);
      set = { name: merged.name.trim(), description: merged.description?.trim() ?? '', prize: toPrize(merged.prize) };
    }

    // Guarded on the status we validated against, so a concurrent submit or
    // approval can't be overwritten with DRAFT-only changes.
    const updated = await this.tournaments
      .findRaw()
      .findOneAndUpdate({ _id: current._id, status: current.status }, { $set: set }, { new: true, lean: true })
      .exec();
    if (!updated) throw new CustomHttpException('This tournament just changed — refresh and try again', HttpStatus.CONFLICT);
    if (updated.status !== S.DRAFT) await this.state.publish(updated, 'details.updated');
    return this.detail(id, userId);
  }

  // ─── Submit (T04 "Send for approval") ────────────────────────────────────
  // Re-checks everything against the clock and the pitches as they are now,
  // then holds every pitch for every day in one transaction — the same
  // pattern as session booking (bump Location.bookingVersion first, so two
  // bookings of the same pitch serialise and the loser sees the winner).
  async submit(id: string, userId: string): Promise<TournamentDetail> {
    const current = await this.getOwnedByOrganiser(id, userId);
    if (current.status !== S.DRAFT) throw bad(`Only a draft can be sent for approval (this one is ${current.status})`);
    if (current.pitches.some((p) => p.status === TournamentPitchStatus.DECLINED)) {
      throw bad('Remove the pitches that were declined, or swap them for others, before sending again');
    }

    const now = new Date();
    const windows = this.windowsFrom(current.days);
    const timing = timingProblem(windows, new Date(current.entry.closesAt), now);
    if (timing) throw bad(timing);

    // Prices, owners and hours as they are right now.
    const fields = await this.buildSetup(this.toDto(current), current.organizer, current);
    const plan = estimate({ ...current, days: windows, pitchCount: fields.pitches.length });
    if (!plan.options[fields.pitches.length - 1]?.fits) {
      throw bad(
        plan.minPitches
          ? `This needs at least ${plan.minPitches} pitches to finish on time — add a pitch, shorten matches or extend the finish time`
          : "This can't finish in the time given — add a day, shorten matches or extend the finish time",
      );
    }

    const allOwn = fields.pitches.every((p) => p.status === TournamentPitchStatus.APPROVED);
    const to = allOwn ? S.OPEN : S.PENDING_PITCH_APPROVAL;

    // 3 operations however many pitches and days: bump every pitch at once
    // (so concurrent bookings of any of them serialise, as in session
    // booking), then one clash query against sessions and one against other
    // tournaments, covering every pitch × every day.
    const locationIds = fields.pitches.map((p) => p.location);
    const ranges = windows.map((w) => ({ start: w.startsAt, stop: w.endsAt }));
    const overlapping = (start: Date, stop: Date) => windows.find((w) => w.startsAt < stop && w.endsAt > start);
    const pitchName = (location: Types.ObjectId) => fields.pitches.find((p) => p.location.equals(location))?.name ?? 'A pitch';

    const submitted = await this.connection.transaction(async (tx) => {
      await this.locations.findRaw().updateMany({ _id: { $in: locationIds } }, { $inc: { bookingVersion: 1 } }, { session: tx });

      const session = await this.sessions.findAnyClash(locationIds, ranges, tx);
      if (session) {
        const day = overlapping(session.startTime, session.stopTime);
        throw new CustomHttpException(
          `${pitchName(session.location)} already has a session booked on ${day?.date} between ${day?.startTime} and ${day?.mustFinishBy}`,
          HttpStatus.CONFLICT,
        );
      }
      const other = await this.tournaments.findAnyClash(locationIds, ranges, tx, current._id);
      if (other) {
        const shared = other.pitches.find(
          (p) => p.status !== TournamentPitchStatus.DECLINED && locationIds.some((id) => id.equals(p.location)),
        );
        const day = other.days.map((d) => overlapping(d.startsAt, d.endsAt)).find(Boolean);
        throw new CustomHttpException(
          `${shared ? pitchName(shared.location) : 'A pitch'} is held for another tournament (${other.name}) on ${day?.date}`,
          HttpStatus.CONFLICT,
        );
      }
      return this.state.transition(current._id, S.DRAFT, to, {
        tx,
        set: { pitches: fields.pitches, submittedAt: now },
      });
    });

    await this.state.publish(submitted, 'status.changed');
    await this.notifyOwnersOfRequest(submitted);
    return this.detail(id, userId);
  }

  // ─── Owner approval (T05) ────────────────────────────────────────────────
  async ownerBookings(ownerId: string, status?: TournamentPitchStatus) {
    const owner = oid(ownerId);
    const found = await this.tournaments.findBookingsForOwner(owner, status);
    return found.flatMap((t) =>
      t.pitches
        .filter((p) => !!p.owner?.equals(owner) && (!status || p.status === status))
        .map((p) => ({
          bookingId: p._id.toString(),
          status: p.status,
          pitch: { locationId: p.location.toString(), name: p.name },
          hirePerHour: p.hirePerHour,
          hireTotal: p.hireTotal,
          decidedAt: p.decidedAt ?? null,
          tournament: {
            _id: t._id.toString(),
            name: t.name,
            status: t.status,
            organizer: t.organizer,
            days: toTournamentSnapshot(t).days,
          },
        })),
    );
  }

  async approveBooking(bookingId: string, ownerId: string) {
    const { tournament, pitch } = await this.getBookingForOwner(bookingId, ownerId);
    const now = new Date();

    const updated = await this.tournaments
      .findRaw()
      .findOneAndUpdate(
        {
          _id: tournament._id,
          status: S.PENDING_PITCH_APPROVAL,
          pitches: { $elemMatch: { _id: pitch._id, status: TournamentPitchStatus.PENDING } },
        },
        { $set: { 'pitches.$.status': TournamentPitchStatus.APPROVED, 'pitches.$.decidedAt': now } },
        { new: true, lean: true },
      )
      .exec();
    if (!updated) throw this.bookingNoLongerPending();

    // The last approval opens entries. Owners approving at the same moment
    // both try; the condition lets exactly one of them move it.
    let latest: Tournament = updated;
    if (updated.pitches.every((p) => p.status === TournamentPitchStatus.APPROVED)) {
      latest = await this.state
        .transition(updated._id, S.PENDING_PITCH_APPROVAL, S.OPEN, {
          where: { pitches: { $not: { $elemMatch: { status: { $ne: TournamentPitchStatus.APPROVED } } } } },
        })
        .catch(async () => (await this.tournaments.findRaw().findById(updated._id).lean<Tournament>()) ?? updated);
      if (latest.status === S.OPEN) {
        await this.announce(latest, [{
          to: latest.organizer, type: NOTIFICATION_TYPE.TOURNAMENT_OPEN,
          title: `${latest.name} is open for entries`, body: 'Every pitch owner approved. Teams can now register.',
          key: `tournament-open:${latest._id}:${latest.submittedAt?.getTime()}`,
        }]);
      }
    }
    if (latest.status !== S.OPEN) await this.state.publish(latest, 'pitch.updated');

    await this.announce(updated, [{
      to: updated.organizer, type: NOTIFICATION_TYPE.TOURNAMENT_BOOKING_DECIDED,
      title: `${pitch.name} approved`, body: `The owner approved your booking for ${updated.name}.`,
      key: `tournament-booking-decided:${pitch._id}:${now.getTime()}`, pitch,
      email: { decision: 'approved', nextLine: 'Entries open as soon as every pitch is approved.' },
    }]);
    return { bookingId, status: TournamentPitchStatus.APPROVED, tournamentStatus: latest.status };
  }

  // Declining sends the tournament back to DRAFT and releases every hold;
  // the organiser swaps the pitch and sends it again.
  async declineBooking(bookingId: string, ownerId: string, reason?: string) {
    const { tournament, pitch } = await this.getBookingForOwner(bookingId, ownerId);
    const now = new Date();

    const updated = await this.state
      .transition(tournament._id, S.PENDING_PITCH_APPROVAL, S.DRAFT, {
        where: { pitches: { $elemMatch: { _id: pitch._id, status: TournamentPitchStatus.PENDING } } },
        set: {
          'pitches.$[booking].status': TournamentPitchStatus.DECLINED,
          'pitches.$[booking].decidedAt': now,
          ...(reason?.trim() && { 'pitches.$[booking].declineReason': reason.trim() }),
        },
        arrayFilters: [{ 'booking._id': pitch._id }],
      })
      .catch(() => {
        throw this.bookingNoLongerPending();
      });

    await this.announce(updated, [{
      to: updated.organizer, type: NOTIFICATION_TYPE.TOURNAMENT_BOOKING_DECIDED,
      title: `${pitch.name} declined`,
      body: `The owner declined your booking for ${updated.name}${reason?.trim() ? `: ${reason.trim()}` : ''}. Pick another pitch and send it again.`,
      key: `tournament-booking-decided:${pitch._id}:${now.getTime()}`, pitch,
      email: {
        decision: 'declined',
        reasonLine: reason?.trim() ? ` Reason: ${reason.trim()}` : '',
        nextLine: 'Your tournament is back in draft. Pick another pitch in the i-One app and send it again.',
      },
    }]);
    return { bookingId, status: TournamentPitchStatus.DECLINED, tournamentStatus: updated.status };
  }

  // ─── Cancel ──────────────────────────────────────────────────────────────
  // Before any team can have paid (entries open in PR 2, which adds refunds
  // here). Releases every pitch hold.
  async cancel(id: string, userId: string, reason?: string): Promise<TournamentDetail> {
    const current = await this.getOwnedByOrganiser(id, userId);
    if (!CANCELLABLE.includes(current.status)) throw bad(`A ${current.status} tournament can't be cancelled`);
    if (current.registeredTeams.length) {
      throw bad('Teams have registered — cancelling with refunds is not available yet');
    }

    const cancelled = await this.state.transition(current._id, current.status, S.CANCELLED, {
      where: { registeredTeams: { $size: 0 } },
      set: { cancelledReason: reason?.trim() || 'Cancelled by the organiser' },
    });

    // Owners who were holding a slot for it hear that it's free again.
    if (HOLDING_STATUSES.includes(current.status)) {
      await this.announce(
        cancelled,
        cancelled.pitches
          .filter((p) => p.status !== TournamentPitchStatus.DECLINED && p.owner && !p.owner.equals(cancelled.organizer))
          .map((pitch) => ({
            to: pitch.owner!, type: NOTIFICATION_TYPE.TOURNAMENT_CANCELLED,
            title: `${cancelled.name} was cancelled`, body: `Your pitch ${pitch.name} is free again for those dates.`,
            key: `tournament-cancelled:${cancelled._id}:${pitch._id}`, pitch,
          })),
      );
    }
    return this.detail(id, userId);
  }

  // ─── Reading ─────────────────────────────────────────────────────────────
  async list(query: ListTournamentsQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const { tournaments, total } = await this.tournaments.listPublic({
      format: query.format,
      date: query.date,
      city: query.city,
      q: query.q?.trim() || undefined,
      page,
      limit,
    });
    return { tournaments: tournaments.map(toTournamentSnapshot), pagination: { page, limit, total } };
  }

  async mine(userId: string) {
    return (await this.tournaments.findOrganisedBy(oid(userId))).map(toTournamentSnapshot);
  }

  // Drafts are only visible to their organiser; a tournament waiting for
  // approval also to the owners asked.
  async detail(id: string, viewerId?: string): Promise<TournamentDetail> {
    const tournament = await this.tournaments
      .findRaw()
      .findById(oid(id))
      .populate('organizer', PUBLIC_USER_FIELDS)
      .lean<Omit<Tournament, 'organizer'> & { organizer: { _id: Types.ObjectId } | null }>()
      .exec();
    // The organiser can be null after their account was deleted.
    const organiserId = tournament?.organizer?._id.toString();
    if (!tournament || !this.canSee(tournament, viewerId, organiserId)) {
      throw new CustomHttpException('Tournament not found', HttpStatus.NOT_FOUND);
    }
    return {
      ...toTournamentSnapshot({ ...tournament, organizer: tournament.organizer?._id } as Tournament),
      organizer: tournament.organizer,
      isOrganiser: !!viewerId && organiserId === viewerId,
    };
  }

  // For guests: the public snapshot only, and only once it's listed.
  async publicSnapshot(id: string): Promise<TournamentSnapshot> {
    const tournament = await this.tournaments.findRaw().findById(oid(id)).lean<Tournament>().exec();
    if (!tournament || !this.canSee(tournament)) throw new CustomHttpException('Tournament not found', HttpStatus.NOT_FOUND);
    return toTournamentSnapshot(tournament);
  }

  // Who may open the live stream: anyone who may see the tournament.
  async assertCanWatch(id: string, viewerId?: string): Promise<void> {
    const tournament = await this.tournaments.findRaw().findById(oid(id)).select('status organizer pitches.owner').lean<Tournament>().exec();
    if (!tournament || !this.canSee(tournament, viewerId, tournament.organizer?.toString())) {
      throw new CustomHttpException('Tournament not found', HttpStatus.NOT_FOUND);
    }
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────
  private canSee(t: Pick<Tournament, 'status' | 'pitches'>, viewerId?: string, organiserId?: string): boolean {
    if (viewerId && organiserId === viewerId) return true;
    if (t.status === S.DRAFT) return false;
    if (t.status === S.PENDING_PITCH_APPROVAL) return !!viewerId && t.pitches.some((p) => p.owner?.toString() === viewerId);
    return true;
  }

  private async getOwnedByOrganiser(id: string, userId: string): Promise<Tournament> {
    const tournament = await this.tournaments.findRaw().findById(oid(id)).lean<Tournament>().exec();
    if (!tournament) throw new CustomHttpException('Tournament not found', HttpStatus.NOT_FOUND);
    if (tournament.organizer.toString() !== userId) {
      throw new CustomHttpException('Only the organiser can do this', HttpStatus.FORBIDDEN);
    }
    return tournament;
  }

  private async getBookingForOwner(bookingId: string, ownerId: string) {
    const tournament = await this.tournaments.findByBookingId(oid(bookingId));
    const pitch = tournament?.pitches.find((p) => p._id.toString() === bookingId);
    if (!tournament || !pitch) throw new CustomHttpException('Booking not found', HttpStatus.NOT_FOUND);
    if (pitch.owner?.toString() !== ownerId) {
      throw new CustomHttpException('Only the owner of this pitch can decide this booking', HttpStatus.FORBIDDEN);
    }
    return { tournament, pitch };
  }

  private bookingNoLongerPending() {
    return new CustomHttpException('This booking has already been decided or withdrawn', HttpStatus.CONFLICT);
  }

  private windowsFrom(days: DayInput[]): DayWindow[] {
    const result = windowsOrProblem(days.map(({ date, startTime, mustFinishBy }) => ({ date, startTime, mustFinishBy })));
    if ('problem' in result) throw bad(result.problem);
    return result.windows;
  }

  private setupInput(dto: CreateTournamentDto): SetupInput {
    return {
      format: dto.format,
      teamCount: dto.teamCount,
      groups: dto.groups,
      thirdPlaceMatch: dto.thirdPlaceMatch,
      squadSize: dto.squadSize,
      playersPerSide: dto.playersPerSide,
      matchLengthMin: dto.matchLengthMin,
      changeoverMin: dto.changeoverMin ?? 10,
      days: dto.days,
      entry: { mode: dto.entry.mode, amount: dto.entry.amount, closesAt: new Date(dto.entry.closesAt) },
      prize: dto.prize,
    };
  }

  private toDto(t: Tournament): CreateTournamentDto {
    return {
      name: t.name,
      description: t.description,
      format: t.format,
      teamCount: t.teamCount,
      groups: t.groups,
      thirdPlaceMatch: t.thirdPlaceMatch,
      squadSize: t.squadSize,
      playersPerSide: t.playersPerSide,
      matchLengthMin: t.matchLengthMin,
      changeoverMin: t.changeoverMin,
      days: t.days.map(({ date, startTime, mustFinishBy }) => ({ date, startTime, mustFinishBy })),
      city: t.city,
      pitchIds: t.pitches.map((p) => p.location.toString()),
      entry: t.entry,
      prize: t.prize,
    };
  }

  // Validates the settings and builds the stored fields: day windows, pitch
  // requests with the owners' current prices (if set), and the city check.
  // Approvals already given survive an edit only if the pitch and days are
  // unchanged; the organiser's own pitches never need approval.
  private async buildSetup(dto: CreateTournamentDto, organiser: Types.ObjectId, previous?: Tournament) {
    const input = this.setupInput(dto);
    const problem = setupProblem(input);
    if (problem) throw bad(problem);
    const windows = this.windowsFrom(input.days);

    const ids = dto.pitchIds.map(oid);
    const found = await this.locations.findListed(ids);
    if (found.length !== ids.length) throw bad('Some of these pitches are not listed on i-One');

    // Listed by the organiser's city; a pitch that knows its city must agree.
    const elsewhere = found.find((p) => p.city && p.city !== dto.city);
    if (elsewhere) throw bad(`${elsewhere.name} is in ${elsewhere.city}, not ${dto.city}`);

    for (const location of found) {
      const outside = windows.find((w) => !withinOpeningHours(location, w.startsAt, w.endsAt));
      if (outside) {
        throw bad(`${location.name} isn't open ${outside.startTime}–${outside.mustFinishBy} (hours ${location.openingHour}–${location.closingHour})`);
      }
    }

    const sameDays =
      !!previous &&
      previous.days.map((d) => `${d.date} ${d.startTime} ${d.mustFinishBy}`).join() ===
        windows.map((d) => `${d.date} ${d.startTime} ${d.mustFinishBy}`).join();
    const totalHours = windows.reduce((sum, w) => sum + w.minutes, 0) / 60;

    const pitches: TournamentPitch[] = ids.map((id) => {
      const location = found.find((p) => p._id.equals(id))!;
      const before = previous?.pitches.find((p) => p.location.equals(id));
      // Nobody to ask (no owner), or it's the organiser's own: approved.
      const own = !location.owner || location.owner.equals(organiser);
      const keepApproval = sameDays && before?.status === TournamentPitchStatus.APPROVED;
      // A decline stands for the same dates (the organiser must remove or
      // swap that pitch); new dates are a new request.
      const keepDecline = sameDays && before?.status === TournamentPitchStatus.DECLINED;
      const status =
        own || keepApproval
          ? TournamentPitchStatus.APPROVED
          : keepDecline
            ? TournamentPitchStatus.DECLINED
            : TournamentPitchStatus.PENDING;
      return {
        _id: before?._id ?? new Types.ObjectId(),
        location: location._id as Types.ObjectId,
        ...(location.owner && { owner: location.owner }),
        name: location.name,
        hirePerHour: location.tournamentHirePerHour ?? null,
        hireTotal: location.tournamentHirePerHour ? Math.round(location.tournamentHirePerHour * totalHours) : null,
        status,
        ...(status !== TournamentPitchStatus.PENDING && { decidedAt: before?.decidedAt ?? new Date() }),
        ...(keepDecline && before?.declineReason && { declineReason: before.declineReason }),
      };
    });

    return {
      format: dto.format,
      teamCount: dto.teamCount,
      groups: dto.format === TournamentFormat.GROUPS_KNOCKOUT ? dto.groups : undefined,
      thirdPlaceMatch: dto.thirdPlaceMatch === true,
      squadSize: dto.squadSize,
      playersPerSide: dto.playersPerSide,
      matchLengthMin: dto.matchLengthMin,
      changeoverMin: dto.changeoverMin ?? 10,
      days: windows.map(({ date, startTime, mustFinishBy, startsAt, endsAt }) => ({ date, startTime, mustFinishBy, startsAt, endsAt })),
      startsAt: windows[0].startsAt,
      endsAt: windows[windows.length - 1].endsAt,
      pitches,
      city: dto.city,
      entry: { mode: dto.entry.mode, amount: dto.entry.amount, closesAt: new Date(dto.entry.closesAt) },
      prize: toPrize(dto.prize),
    };
  }

  private async notifyOwnersOfRequest(t: Tournament) {
    await this.announce(
      t,
      t.pitches
        .filter((p) => p.status === TournamentPitchStatus.PENDING && p.owner)
        .map((pitch) => ({
          to: pitch.owner!, type: NOTIFICATION_TYPE.TOURNAMENT_BOOKING_REQUEST,
          title: `Tournament booking request: ${pitch.name}`,
          body: `${t.name} wants your pitch ${whenLabel(t)}. Tap to approve or decline.`,
          key: `tournament-booking-request:${pitch._id}:${t.submittedAt?.getTime()}`, pitch,
          payload: { bookingId: pitch._id.toString() },
        })),
    );
  }

  // Every tournament notification goes out three ways, like session ones:
  // in-app (the user's notifications stream) and push via the outbox, and an
  // email. Emails go only for notifications newly queued (the dedupe key), so
  // a retried request never emails twice. Never throws: the change that
  // caused it has already happened.
  private async announce(t: Tournament, items: Announcement[]): Promise<void> {
    if (!items.length) return;
    try {
      const queued = await this.outbox.enqueueManyReturningKeys(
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
      );

      const contacts = await this.users.contactsOf(items.map((item) => item.to));
      const byType = new Map<NOTIFICATION_TYPE, EmailBatchParams['recipients']>();
      for (const item of items.filter((i) => queued.has(i.key))) {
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
            when: whenLabel(t),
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
