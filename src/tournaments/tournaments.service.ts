import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import {
  CustomHttpException,
  PUBLIC_USER_FIELDS,
  Tournament,
  TournamentPitch,
  TournamentPitchDay,
  TournamentPitchDayStatus,
  TournamentPrize,
  TournamentFormat,
  TournamentPitchStatus,
  TournamentStatus,
} from '@app/common';
import { lagosTimeLabel } from '@app/common/utils/lagos-time';
import { LocationRepository } from 'src/locations/locations.repository';
import { withinOpeningHours } from 'src/locations/opening-hours';
import { SessionRepository } from 'src/sessions/sessions.repository';
import { NOTIFICATION_TYPE } from 'src/notifications/notification.types';
import { TournamentAnnouncer, whenLabel } from './tournament-announcer';
import { TournamentEntriesService } from './tournament-entries.service';
import { TeamRepository } from './teams.repository';
import { TournamentMatchRepository } from './fixtures/tournament-match.repository';
import { DayInput, DayWindow } from './schedule/days';
import { estimate, formatProblem } from './schedule/estimate';
import { bookingStatus, BookingDay, deriveDays, hireTotalOf, isHeld } from './schedule/pitch-days';
import { fitsOn, FitInput } from './fixtures/fits';
import { SchedulePitch } from './fixtures/scheduler';
import {
  CreateTournamentDto,
  EstimateTournamentDto,
  ListTournamentsQueryDto,
  TournamentPrizeDto,
  UpdateTournamentDto,
} from './dto/tournament.dto';
import { SetupInput, setupProblem, timingProblem, windowsOrProblem } from './tournament-setup';
import { bookingDaysView, fixturesPublished, TournamentSnapshot, toTournamentSnapshot } from './tournament-snapshot';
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

// One pitch and the days asked at it (Lagos wall clock).
interface PitchRequest {
  locationId: string;
  days: DayInput[];
}

// A create/edit request with the pitches normalised to the per-pitch shape.
type SetupRequest = Omit<CreateTournamentDto, 'pitches' | 'pitchIds' | 'days'> & { pitches: PitchRequest[] };

const typed = ({ date, startTime, mustFinishBy }: DayInput): DayInput => ({ date, startTime, mustFinishBy });
const MIN = 60_000;
const toScheduleDays = (days: Array<{ startsAt: Date; endsAt: Date }>) =>
  days.map((d) => ({ startsAt: new Date(d.startsAt), minutes: (new Date(d.endsAt).getTime() - new Date(d.startsAt).getTime()) / MIN }));
const fitShape = (t: Omit<FitInput, 'changeoverMin'> & { changeoverMin?: number }): FitInput => ({
  format: t.format,
  teamCount: t.teamCount,
  groups: t.groups,
  thirdPlaceMatch: t.thirdPlaceMatch,
  matchLengthMin: t.matchLengthMin,
  changeoverMin: t.changeoverMin ?? 10,
});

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
    private readonly announcer: TournamentAnnouncer,
    private readonly entries: TournamentEntriesService,
    private readonly teams: TeamRepository,
    private readonly matches: TournamentMatchRepository,
    @InjectConnection() private readonly connection: Connection,
  ) {}

  // ─── Estimate (T03) ──────────────────────────────────────────────────────
  // With `pitches` (each with its own days), pickedFits dry-runs the real
  // scheduler on exactly those; the options still assume every pitch plays
  // every day.
  estimate(dto: EstimateTournamentDto) {
    const format = formatProblem(dto);
    if (format) throw bad(format);
    const perPitch = (dto.pitches ?? []).map((p) => this.windowsFrom(p.days.map(typed)));
    const days = dto.days ? this.windowsFrom(dto.days.map(typed)) : this.windowsFrom(deriveDays(perPitch.flat()).map(typed));
    const pitchCount = dto.pitchCount ?? dto.pitches?.length;
    const result = estimate({ ...dto, changeoverMin: dto.changeoverMin ?? 10, days, pitchCount });
    if (dto.pitches) {
      const pitches = perPitch.map((windows, i): SchedulePitch => ({ bookingId: `${i}`, days: toScheduleDays(windows) }));
      return { ...result, pickedFits: fitsOn(fitShape(dto), pitches) };
    }
    return { ...result, ...(pitchCount && { pickedFits: result.options[pitchCount - 1]?.fits ?? false }) };
  }

  // ─── Create / edit ───────────────────────────────────────────────────────
  async create(dto: CreateTournamentDto, organiserId: string): Promise<TournamentDetail> {
    const fields = await this.buildSetup({ ...dto, pitches: this.requestsFrom(dto) }, oid(organiserId));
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

    const merged: SetupRequest = {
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
      city: dto.city ?? current.city,
      pitches: this.mergedRequests(dto, current),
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
    if (current.pitches.some((p) => (p.days ?? []).some((d) => d.status === TournamentPitchDayStatus.DECLINED))) {
      throw bad('Remove the days that were declined, or ask another pitch for them, before sending again');
    }

    const now = new Date();
    // Prices, owners and hours as they are right now.
    const fields = await this.buildSetup(this.requestOf(current), current.organizer, current);
    const timing = timingProblem(fields.days, new Date(current.entry.closesAt), now);
    if (timing) throw bad(timing);
    if (!fitsOn(fitShape(current), this.schedulePitches(fields.pitches))) throw bad(this.notEnoughTime(current, fields.pitches));

    const allOwn = fields.pitches.every((p) => p.status === TournamentPitchStatus.APPROVED);
    const to = allOwn ? S.OPEN : S.PENDING_PITCH_APPROVAL;

    // 3 operations however many pitches and days: bump every pitch at once
    // (so concurrent bookings of any of them serialise, as in session
    // booking), then one clash query against sessions and one against other
    // tournaments, covering every pitch × its own days.
    const locationIds = fields.pitches.map((p) => p.location);
    const holds = fields.pitches.flatMap((p) =>
      p.days.filter(isHeld).map((d) => ({ location: p.location, start: d.startsAt, stop: d.endsAt, day: d })),
    );
    const holdAt = (location: Types.ObjectId, start: Date, stop: Date) =>
      holds.find((h) => h.location.equals(location) && h.start < stop && h.stop > start);
    const pitchName = (location: Types.ObjectId) => fields.pitches.find((p) => p.location.equals(location))?.name ?? 'A pitch';

    const submitted = await this.connection.transaction(async (tx) => {
      await this.locations.findRaw().updateMany({ _id: { $in: locationIds } }, { $inc: { bookingVersion: 1 } }, { session: tx });

      const session = await this.sessions.findAnyClash(holds, tx);
      if (session) {
        const day = holdAt(session.location, session.startTime, session.stopTime)?.day;
        throw new CustomHttpException(
          `${pitchName(session.location)} already has a session booked on ${day?.date} between ${day?.startTime} and ${day?.mustFinishBy}`,
          HttpStatus.CONFLICT,
        );
      }
      const other = await this.tournaments.findAnyClash(holds, tx, current._id);
      if (other) {
        const clash = other.pitches
          .flatMap((p) => (p.days ?? []).filter(isHeld).map((d) => holdAt(p.location, d.startsAt, d.endsAt)))
          .find(Boolean);
        throw new CustomHttpException(
          `${clash ? pitchName(clash.location) : 'A pitch'} is held for another tournament (${other.name}) on ${clash?.day.date}`,
          HttpStatus.CONFLICT,
        );
      }
      return this.state.transition(current._id, S.DRAFT, to, {
        tx,
        set: { pitches: fields.pitches, days: fields.days, startsAt: fields.startsAt, endsAt: fields.endsAt, submittedAt: now },
      });
    });

    await this.state.pitchesChanged(submitted); // now held: after the commit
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
          // The days asked at this pitch, each with its own decision.
          days: bookingDaysView(p.days ?? []),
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
        {
          $set: {
            'pitches.$[booking].status': TournamentPitchStatus.APPROVED,
            'pitches.$[booking].decidedAt': now,
            'pitches.$[booking].days.$[day].status': TournamentPitchDayStatus.APPROVED,
            'pitches.$[booking].days.$[day].decidedAt': now,
          },
        },
        { new: true, lean: true, arrayFilters: [{ 'booking._id': pitch._id }, { 'day.status': TournamentPitchDayStatus.PENDING }] },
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
        await this.announcer.announce(latest, [{
          to: latest.organizer, type: NOTIFICATION_TYPE.TOURNAMENT_OPEN,
          title: `${latest.name} is open for entries`, body: 'Every pitch owner approved. Teams can now register.',
          key: `tournament-open:${latest._id}:${latest.submittedAt?.getTime()}`,
        }]);
      }
    }
    if (latest.status !== S.OPEN) await this.state.publish(latest, 'pitch.updated');

    await this.announcer.announce(updated, [{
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
          'pitches.$[booking].days.$[day].status': TournamentPitchDayStatus.DECLINED,
          'pitches.$[booking].days.$[day].decidedAt': now,
          ...(reason?.trim() && {
            'pitches.$[booking].declineReason': reason.trim(),
            'pitches.$[booking].days.$[day].declineReason': reason.trim(),
          }),
        },
        arrayFilters: [{ 'booking._id': pitch._id }, { 'day.status': TournamentPitchDayStatus.PENDING }],
      })
      .catch(() => {
        throw this.bookingNoLongerPending();
      });

    await this.announcer.announce(updated, [{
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
  // Any time before the first match. Every team still in gets its entry and
  // i-One's commission back (TournamentEntriesService.cancel — after teams
  // were confirmed the organiser may first need to top up). Releases every
  // pitch hold.
  async cancel(id: string, userId: string, reason?: string): Promise<TournamentDetail> {
    const current = await this.getOwnedByOrganiser(id, userId);
    if (!CANCELLABLE.includes(current.status)) throw bad(`A ${current.status} tournament can't be cancelled`);
    const { cancelled } = await this.entries.cancel(current, reason?.trim() || 'Cancelled by the organiser');

    // Owners who were holding a slot for it hear that it's free again.
    if (HOLDING_STATUSES.includes(current.status)) {
      await this.announcer.announce(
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
    return { tournaments: tournaments.map((t) => toTournamentSnapshot(t)), pagination: { page, limit, total } };
  }

  async mine(userId: string) {
    return (await this.tournaments.findOrganisedBy(oid(userId))).map((t) => toTournamentSnapshot(t));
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
      ...toTournamentSnapshot(
        { ...tournament, organizer: tournament.organizer?._id } as Tournament,
        await this.teams.findActive(tournament._id),
        await this.publishedMatches(tournament._id, tournament.status),
        await this.state.awardsFor(tournament),
      ),
      organizer: tournament.organizer,
      isOrganiser: !!viewerId && organiserId === viewerId,
    };
  }

  // For guests: the public snapshot only, and only once it's listed.
  async publicSnapshot(id: string): Promise<TournamentSnapshot> {
    const tournament = await this.tournaments.findRaw().findById(oid(id)).lean<Tournament>().exec();
    if (!tournament || !this.canSee(tournament)) throw new CustomHttpException('Tournament not found', HttpStatus.NOT_FOUND);
    return toTournamentSnapshot(
      tournament,
      await this.teams.findActive(tournament._id),
      await this.publishedMatches(tournament._id, tournament.status),
      await this.state.awardsFor(tournament),
    );
  }

  // Who may open the live stream: anyone who may see the tournament.
  async assertCanWatch(id: string, viewerId?: string): Promise<void> {
    const tournament = await this.tournaments.findRaw().findById(oid(id)).select('status organizer pitches.owner').lean<Tournament>().exec();
    if (!tournament || !this.canSee(tournament, viewerId, tournament.organizer?.toString())) {
      throw new CustomHttpException('Tournament not found', HttpStatus.NOT_FOUND);
    }
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────
  // Fixtures are part of the snapshot once published.
  private async publishedMatches(id: Types.ObjectId, status: TournamentStatus) {
    return fixturesPublished(status) ? this.matches.forTournament(id) : undefined;
  }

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
    const result = windowsOrProblem(days.map(typed));
    if ('problem' in result) throw bad(result.problem);
    return result.windows;
  }

  // The request's pitches in the per-pitch shape. The older pitchIds + days
  // means every pitch on every day.
  private requestsFrom(dto: Pick<CreateTournamentDto, 'pitches' | 'pitchIds' | 'days'>): PitchRequest[] {
    if (dto.pitches && (dto.pitchIds || dto.days)) throw bad('Send pitches (each with its days), or pitchIds with days — not both');
    if (dto.pitches) return dto.pitches.map((p) => ({ locationId: p.locationId, days: p.days.map(typed) }));
    if (!dto.pitchIds?.length || !dto.days?.length) throw bad('Pick at least one pitch and one day');
    const days = dto.days.map(typed);
    return dto.pitchIds.map((locationId) => ({ locationId, days }));
  }

  // An edit: pitches replace the bookings; pitchIds and/or days alone (older
  // shape) put every pitch on every day; neither keeps what was asked.
  private mergedRequests(dto: UpdateTournamentDto, current: Tournament): PitchRequest[] {
    if (dto.pitches) return this.requestsFrom(dto);
    if (dto.pitchIds || dto.days) {
      return this.requestsFrom({
        pitchIds: dto.pitchIds ?? current.pitches.map((p) => p.location.toString()),
        days: dto.days ?? current.days.map(typed),
      });
    }
    return this.requestOf(current).pitches;
  }

  // What the organiser asked at each pitch (the asked hours, not an owner's
  // suggestion).
  private requestOf(t: Tournament): SetupRequest {
    return {
      ...this.toDto(t),
      pitches: t.pitches.map((p) => ({
        locationId: p.location.toString(),
        days: (p.days ?? []).map((d) => ({
          date: d.date,
          startTime: d.askedStartTime ?? d.startTime,
          mustFinishBy: d.askedMustFinishBy ?? d.mustFinishBy,
        })),
      })),
    };
  }

  // Each booking's held days, for the scheduler.
  private schedulePitches(pitches: TournamentPitch[]): SchedulePitch[] {
    return pitches
      .map((p) => ({ bookingId: p._id.toString(), days: toScheduleDays(p.days.filter(isHeld)) }))
      .filter((p) => p.days.length);
  }

  // Why the matches don't fit. When every pitch has the same days the
  // estimate can say how many pitches it would take.
  private notEnoughTime(t: Tournament, pitches: TournamentPitch[]): string {
    const key = (p: TournamentPitch) => p.days.filter(isHeld).map((d) => `${d.date} ${d.startTime} ${d.mustFinishBy}`).join();
    const shared = pitches.every((p) => key(p) === key(pitches[0]));
    if (shared) {
      const days = this.windowsFrom(pitches[0].days.filter(isHeld));
      const plan = estimate({ ...t, days, pitchCount: pitches.length });
      if (plan.minPitches && plan.minPitches > pitches.length) {
        return `This needs at least ${plan.minPitches} pitches to finish on time — add a pitch, shorten matches or extend the finish time`;
      }
    }
    return "Every match doesn't fit on these pitches and days — add a pitch or a day, shorten matches or extend the hours";
  }

  private setupInput(dto: SetupRequest): SetupInput {
    return {
      format: dto.format,
      teamCount: dto.teamCount,
      groups: dto.groups,
      thirdPlaceMatch: dto.thirdPlaceMatch,
      squadSize: dto.squadSize,
      playersPerSide: dto.playersPerSide,
      matchLengthMin: dto.matchLengthMin,
      changeoverMin: dto.changeoverMin ?? 10,
      pitchDays: dto.pitches.map((p) => p.days),
      entry: { mode: dto.entry.mode, amount: dto.entry.amount, closesAt: new Date(dto.entry.closesAt) },
      prize: dto.prize,
    };
  }

  private toDto(t: Tournament): Omit<SetupRequest, 'pitches'> {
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
      city: t.city,
      entry: t.entry,
      prize: t.prize,
    };
  }

  // Validates the settings and builds the stored fields: each pitch's days,
  // the booking with the owner's current price (if set), the city check, and
  // the tournament's days worked out from the bookings. A decision already
  // given survives an edit per day, if that pitch, date and asked hours are
  // unchanged; the organiser's own pitches (or ownerless ones) never need
  // approval.
  private async buildSetup(dto: SetupRequest, organiser: Types.ObjectId, previous?: Tournament) {
    const input = this.setupInput(dto);
    const problem = setupProblem(input);
    if (problem) throw bad(problem);
    const windowsByPitch = dto.pitches.map((p) => this.windowsFrom(p.days));

    const ids = dto.pitches.map((p) => oid(p.locationId));
    if (new Set(ids.map(String)).size !== ids.length) throw bad('A pitch is picked twice — list each pitch once with all its days');
    const found = await this.locations.findListed(ids);
    if (found.length !== ids.length) throw bad('Some of these pitches are not listed on i-One');

    // Listed by the organiser's city; a pitch that knows its city must agree.
    const elsewhere = found.find((p) => p.city && p.city !== dto.city);
    if (elsewhere) throw bad(`${elsewhere.name} is in ${elsewhere.city}, not ${dto.city}`);

    const now = new Date();
    const pitches: TournamentPitch[] = ids.map((id, i) => {
      const location = found.find((p) => p._id.equals(id))!;
      const outside = windowsByPitch[i].find((w) => !withinOpeningHours(location, w.startsAt, w.endsAt));
      if (outside) {
        throw bad(`${location.name} isn't open ${outside.startTime}–${outside.mustFinishBy} on ${outside.date} (hours ${location.openingHour}–${location.closingHour})`);
      }
      const before = previous?.pitches.find((p) => p.location.equals(id));
      // Nobody to ask (no owner), or it's the organiser's own: approved.
      const own = !location.owner || location.owner.equals(organiser);
      const days: TournamentPitchDay[] = windowsByPitch[i].map(({ date, startTime, mustFinishBy, startsAt, endsAt }) => {
        const asked = { date, startTime, mustFinishBy, startsAt, endsAt };
        const prev = before?.days?.find(
          (d) => d.date === date && (d.askedStartTime ?? d.startTime) === startTime && (d.askedMustFinishBy ?? d.mustFinishBy) === mustFinishBy,
        );
        if (own) return { ...asked, status: TournamentPitchDayStatus.APPROVED, decidedAt: prev?.decidedAt ?? now };
        // An approval or a decline stands for the same day and hours (a
        // declined day must be removed or changed before sending again).
        if (prev && (prev.status === TournamentPitchDayStatus.APPROVED || prev.status === TournamentPitchDayStatus.DECLINED)) return { ...prev };
        return { ...asked, status: TournamentPitchDayStatus.PENDING };
      });
      const status = bookingStatus(days);
      return {
        _id: before?._id ?? new Types.ObjectId(),
        location: location._id as Types.ObjectId,
        ...(location.owner && { owner: location.owner }),
        name: location.name,
        hirePerHour: location.tournamentHirePerHour ?? null,
        hireTotal: hireTotalOf(location.tournamentHirePerHour, days.filter(isHeld)),
        days,
        status,
        ...(status !== TournamentPitchStatus.PENDING && { decidedAt: before?.decidedAt ?? now }),
        ...(status === TournamentPitchStatus.DECLINED && before?.declineReason && { declineReason: before.declineReason }),
      };
    });

    // A draft whose only pitch was declined still shows the days it asked for.
    const asked = pitches.flatMap((p) => p.days);
    const held: BookingDay[] = asked.filter(isHeld);
    const days = deriveDays(held.length ? held : asked);

    return {
      format: dto.format,
      teamCount: dto.teamCount,
      groups: dto.format === TournamentFormat.GROUPS_KNOCKOUT ? dto.groups : undefined,
      thirdPlaceMatch: dto.thirdPlaceMatch === true,
      squadSize: dto.squadSize,
      playersPerSide: dto.playersPerSide,
      matchLengthMin: dto.matchLengthMin,
      changeoverMin: dto.changeoverMin ?? 10,
      days,
      startsAt: days[0].startsAt,
      endsAt: days.reduce((latest, d) => (d.endsAt > latest ? d.endsAt : latest), days[0].endsAt),
      pitches,
      city: dto.city,
      entry: { mode: dto.entry.mode, amount: dto.entry.amount, closesAt: new Date(dto.entry.closesAt) },
      prize: toPrize(dto.prize),
    };
  }

  private async notifyOwnersOfRequest(t: Tournament) {
    await this.announcer.announce(
      t,
      t.pitches
        .filter((p) => p.status === TournamentPitchStatus.PENDING && p.owner)
        .map((pitch) => ({
          to: pitch.owner!, type: NOTIFICATION_TYPE.TOURNAMENT_BOOKING_REQUEST,
          title: `Tournament booking request: ${pitch.name}`,
          body: `${t.name} wants your pitch ${whenLabel({ days: pitch.days.filter(isHeld) })}. Tap to approve or decline.`,
          key: `tournament-booking-request:${pitch._id}:${t.submittedAt?.getTime()}`, pitch,
          payload: { bookingId: pitch._id.toString() },
        })),
    );
  }
}
