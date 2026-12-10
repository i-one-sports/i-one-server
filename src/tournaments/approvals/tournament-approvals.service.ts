import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { ClientSession, Connection, Types } from 'mongoose';
import {
  CustomHttpException,
  Location,
  Tournament,
  TournamentPitch,
  TournamentPitchDay,
  TournamentPitchDayStatus,
  TournamentPitchStatus,
  TournamentStatus,
} from '@app/common';
import { LocationRepository } from 'src/locations/locations.repository';
import { withinOpeningHours } from 'src/locations/opening-hours';
import { NOTIFICATION_TYPE } from 'src/notifications/notification.types';
import { DayInput, toWindow, toWindows } from '../schedule/days';
import { isHeld, isWaiting, tournamentTimes, withDays } from '../schedule/pitch-days';
import { fitShape, fitsOn, schedulePitches } from '../fixtures/fits';
import { CLOSE_BEFORE_START_MS, MAX_DAYS } from '../tournament-setup';
import { Announcement, dateLabel, TournamentAnnouncer, whenLabel } from '../tournament-announcer';
import { BookingDayView, bookingDaysView } from '../tournament-snapshot';
import { TournamentStateService } from '../tournament-state.service';
import { TournamentRepository } from '../tournaments.repository';
import { DayDecision, DayDecisionDto, SuggestionResponseDto, TournamentPitchRequestDto } from '../dto/tournament.dto';
import { Hold, PitchHoldsService } from './pitch-holds.service';

const S = TournamentStatus;
const D = TournamentPitchDayStatus;
const MAX_PITCHES = 16;

const bad = (message: string) => new CustomHttpException(message, HttpStatus.BAD_REQUEST);
const oid = (id: string | Types.ObjectId) => {
  if (!Types.ObjectId.isValid(id)) throw bad('Invalid id');
  return new Types.ObjectId(id.toString());
};
const hours = (d: Pick<TournamentPitchDay, 'startTime' | 'mustFinishBy'>) => `${d.startTime}–${d.mustFinishBy}`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export interface DecisionResult {
  bookingId: string;
  status: TournamentPitchStatus;
  days: BookingDayView[];
  tournamentStatus: TournamentStatus;
}

// Per-day pitch approval while a tournament waits for its owners
// (PENDING_PITCH_APPROVAL): owners approve, decline or suggest other hours
// for each day; the organiser answers suggestions, asks another pitch for
// uncovered days, or withdraws to draft. Entries open once nothing is waiting
// and every match fits on the approved days (settle).
//
// Every change reads and writes the tournament in one transaction, so two
// owners answering at the same moment can't overwrite each other (Mongo
// retries the loser with fresh data).
@Injectable()
export class TournamentApprovalsService {
  private readonly logger = new Logger(TournamentApprovalsService.name);

  constructor(
    private readonly tournaments: TournamentRepository,
    private readonly locations: LocationRepository,
    private readonly state: TournamentStateService,
    private readonly announcer: TournamentAnnouncer,
    private readonly holds: PitchHoldsService,
    @InjectConnection() private readonly connection: Connection,
  ) {}

  // ─── Owner ───────────────────────────────────────────────────────────────
  // Every day still waiting on the booking, each answered once.
  async decide(bookingId: string, ownerId: string, decisions: DayDecisionDto[]): Promise<DecisionResult> {
    const now = new Date();
    const { saved, booking } = await this.connection.transaction(async (tx) => {
      const { tournament: t, pitch } = await this.bookingForOwner(bookingId, ownerId, tx);
      const waiting = pitch.days.filter((d) => d.status === D.PENDING);
      if (t.status !== S.PENDING_PITCH_APPROVAL || !waiting.length) throw this.noLongerPending();

      const byDate = new Map(decisions.map((d) => [d.date, d]));
      if (byDate.size !== decisions.length) throw bad('Each day can only be answered once');
      const stray = decisions.find((d) => !waiting.some((w) => w.date === d.date));
      if (stray) throw bad(`${stray.date} isn't waiting for your answer`);
      const missing = waiting.filter((w) => !byDate.has(w.date));
      if (missing.length) throw bad(`Answer every day still waiting: ${missing.map((d) => d.date).join(', ')}`);

      const location = decisions.some((d) => d.decision === DayDecision.SUGGEST)
        ? await this.locations.findRaw().findById(pitch.location).session(tx).lean<Location>().exec()
        : null;
      const days = pitch.days.map((day): TournamentPitchDay => {
        const decision = byDate.get(day.date);
        if (!decision || day.status !== D.PENDING) return day;
        switch (decision.decision) {
          case DayDecision.APPROVE:
            return { ...day, status: D.APPROVED, decidedAt: now };
          case DayDecision.DECLINE:
            return { ...day, status: D.DECLINED, decidedAt: now, ...(decision.reason?.trim() && { declineReason: decision.reason.trim() }) };
          case DayDecision.SUGGEST:
            return this.suggested(t, day, decision, location, now);
        }
      });
      this.assertNoOverlap(days);

      const suggestions = days.filter((d) => d.status === D.SUGGESTED && byDate.get(d.date)?.decision === DayDecision.SUGGEST);
      await this.holds.assertFree(this.holdsOf(pitch, suggestions), t._id, tx);

      const booking = withDays(pitch, days, now);
      return { saved: await this.save(t, t.pitches.map((p) => (p._id.equals(pitch._id) ? booking : p)), tx), booking };
    });

    await this.state.pitchesChanged(saved); // a decline or a suggestion frees hours
    const latest = await this.settleAndPublish(saved);
    await this.announceDecision(latest, booking, decisions, now);
    return { bookingId, status: booking.status, days: bookingDaysView(booking.days), tournamentStatus: latest.status };
  }

  // "Approve all" / "Decline all": the same as answering every waiting day alike.
  async approveAll(bookingId: string, ownerId: string): Promise<DecisionResult> {
    return this.decide(bookingId, ownerId, await this.waitingDays(bookingId, ownerId, (date) => ({ date, decision: DayDecision.APPROVE })));
  }

  async declineAll(bookingId: string, ownerId: string, reason?: string): Promise<DecisionResult> {
    return this.decide(bookingId, ownerId, await this.waitingDays(bookingId, ownerId, (date) => ({ date, decision: DayDecision.DECLINE, reason })));
  }

  // ─── Organiser ───────────────────────────────────────────────────────────
  // Accept: the day is approved at the owner's hours (already held). Reject:
  // the day is declined and freed.
  async answerSuggestions(id: string, organiserId: string, responses: SuggestionResponseDto[]): Promise<Tournament> {
    const now = new Date();
    const keyOf = (bookingId: string, date: string) => `${bookingId}|${date}`;
    const answers = new Map(responses.map((r) => [keyOf(r.bookingId, r.date), r.accept]));
    if (answers.size !== responses.length) throw bad('Each suggestion can only be answered once');

    const { saved, answered } = await this.connection.transaction(async (tx) => {
      const t = await this.waitingForOwners(id, organiserId, tx);
      for (const r of responses) {
        const pitch = t.pitches.find((p) => p._id.toString() === r.bookingId);
        if (!pitch?.days.some((d) => d.date === r.date && d.status === D.SUGGESTED)) {
          throw bad(`There are no suggested hours waiting for ${r.date}${pitch ? ` at ${pitch.name}` : ''}`);
        }
      }
      const answered: Array<{ pitch: TournamentPitch; day: TournamentPitchDay; accept: boolean }> = [];
      const pitches = t.pitches.map((p) => {
        if (!p.days.some((d) => answers.has(keyOf(p._id.toString(), d.date)))) return p;
        const days = p.days.map((d) => {
          const accept = d.status === D.SUGGESTED ? answers.get(keyOf(p._id.toString(), d.date)) : undefined;
          if (accept === undefined) return d;
          const day = { ...d, status: accept ? D.APPROVED : D.DECLINED, decidedAt: now };
          answered.push({ pitch: p, day, accept });
          return day;
        });
        return withDays(p, days, now);
      });
      return { saved: await this.save(t, pitches, tx), answered };
    });

    await this.state.pitchesChanged(saved); // rejected hours are free again
    const latest = await this.settleAndPublish(saved);
    await this.announcer.announce(
      latest,
      answered
        .filter(({ pitch }) => pitch.owner && !pitch.owner.equals(latest.organizer))
        .map(({ pitch, day, accept }) => ({
          to: pitch.owner!, type: NOTIFICATION_TYPE.TOURNAMENT_BOOKING_UPDATE,
          title: accept ? `${latest.name}: your hours were accepted` : `${latest.name}: your hours were turned down`,
          body: `${dateLabel(day.startsAt)}, ${hours(day)} at ${pitch.name}${accept ? ' stays held for the tournament.' : ' is free again.'}`,
          key: `tournament-suggestion-answered:${pitch._id}:${day.date}:${now.getTime()}`, pitch,
          email: {
            decision: accept ? 'Suggested hours accepted' : 'Suggested hours turned down',
            reasonLine: `the organiser ${accept ? 'accepted' : 'turned down'} your hours for ${pitch.name} on ${dateLabel(day.startsAt)} (${hours(day)}).`,
            nextLine: accept ? 'Those hours stay held for the tournament.' : 'That day is free again for sessions.',
          },
        })),
    );
    return latest;
  }

  // Ask a pitch (new, or one already in the tournament) for more days while
  // waiting for approval, e.g. to cover a day another owner declined.
  async addPitch(id: string, organiserId: string, request: TournamentPitchRequestDto): Promise<Tournament> {
    const now = new Date();
    const windows = (() => {
      try {
        return toWindows(request.days.map(({ date, startTime, mustFinishBy }): DayInput => ({ date, startTime, mustFinishBy })));
      } catch (error) {
        throw bad((error as Error).message);
      }
    })();
    const [location] = await this.locations.findListed([oid(request.locationId)]);
    if (!location) throw bad('This pitch is not listed on i-One');

    const { saved, booking, added } = await this.connection.transaction(async (tx) => {
      const t = await this.waitingForOwners(id, organiserId, tx);
      if (location.city && location.city !== t.city) throw bad(`${location.name} is in ${location.city}, not ${t.city}`);
      const slotMs = (t.matchLengthMin + t.changeoverMin) * 60_000;
      const earliest = new Date(t.entry.closesAt).getTime() + CLOSE_BEFORE_START_MS;
      for (const w of windows) {
        if (!withinOpeningHours(location, w.startsAt, w.endsAt)) {
          throw bad(`${location.name} isn't open ${w.startTime}–${w.mustFinishBy} on ${w.date} (hours ${location.openingHour}–${location.closingHour})`);
        }
        if (w.endsAt.getTime() - w.startsAt.getTime() < slotMs) throw bad(`${w.date} is shorter than one match slot`);
        if (w.startsAt.getTime() < earliest) throw bad(`${w.date} starts less than 2 hours after entries close`);
      }

      const own = !location.owner || location.owner.equals(t.organizer);
      const added: TournamentPitchDay[] = windows.map(({ date, startTime, mustFinishBy, startsAt, endsAt }) => ({
        date, startTime, mustFinishBy, startsAt, endsAt,
        status: own ? D.APPROVED : D.PENDING,
        ...(own && { decidedAt: now }),
      }));
      const existing = t.pitches.find((p) => p.location.equals(location._id as Types.ObjectId));
      const dates = new Set(added.map((d) => d.date));
      let booking: TournamentPitch;
      if (existing) {
        const taken = existing.days.find((d) => isHeld(d) && dates.has(d.date));
        if (taken) throw bad(`${existing.name} is already asked for ${taken.date}`);
        // A declined day can be asked again (new hours, or the owner changed their mind).
        const days = [...existing.days.filter((d) => !(d.status === D.DECLINED && dates.has(d.date))), ...added]
          .sort((a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime());
        booking = withDays(existing, days, now);
      } else {
        if (t.pitches.length >= MAX_PITCHES) throw bad(`A tournament can use at most ${MAX_PITCHES} pitches`);
        booking = withDays(
          {
            _id: new Types.ObjectId(),
            location: location._id as Types.ObjectId,
            ...(location.owner && { owner: location.owner }),
            name: location.name,
            hirePerHour: location.tournamentHirePerHour ?? null,
            hireTotal: null,
            days: [],
            status: TournamentPitchStatus.PENDING,
          },
          added,
          now,
        );
      }
      this.assertNoOverlap(booking.days);
      const pitches = existing ? t.pitches.map((p) => (p._id.equals(booking._id) ? booking : p)) : [...t.pitches, booking];
      const playing = new Set(pitches.flatMap((p) => p.days.filter(isHeld).map((d) => d.date)));
      if (playing.size > MAX_DAYS) throw bad(`A tournament can run on at most ${MAX_DAYS} days`);

      await this.holds.assertFree(this.holdsOf(booking, added), t._id, tx);
      return { saved: await this.save(t, pitches, tx), booking, added };
    });

    await this.state.pitchesChanged(saved);
    const latest = await this.settleAndPublish(saved);
    if (booking.owner && !booking.owner.equals(latest.organizer)) {
      await this.announcer.announce(latest, [{
        to: booking.owner, type: NOTIFICATION_TYPE.TOURNAMENT_BOOKING_REQUEST,
        title: `Tournament booking request: ${booking.name}`,
        body: `${latest.name} wants your pitch ${whenLabel({ days: added })}. Tap to approve or decline.`,
        key: `tournament-booking-request:${booking._id}:${now.getTime()}`, pitch: { ...booking, days: added },
        payload: { bookingId: booking._id.toString() },
      }]);
    }
    return latest;
  }

  // Back to DRAFT: every hold is released; decisions already given are kept
  // per day if the same days are sent again.
  async withdraw(id: string, organiserId: string): Promise<Tournament> {
    const t = await this.ownedByOrganiser(id, organiserId);
    if (t.status !== S.PENDING_PITCH_APPROVAL) throw bad(`Only a tournament waiting for approval can be withdrawn (this one is ${t.status})`);
    const draft = await this.state.transition(t._id, S.PENDING_PITCH_APPROVAL, S.DRAFT);
    const now = Date.now();
    await this.announcer.announce(
      draft,
      t.pitches
        .filter((p) => p.owner && !p.owner.equals(t.organizer) && p.days.some(isHeld))
        .map((pitch) => ({
          to: pitch.owner!, type: NOTIFICATION_TYPE.TOURNAMENT_BOOKING_UPDATE,
          title: `${t.name}: request withdrawn`,
          body: `The organiser withdrew the request. ${pitch.name} is free again for those dates.`,
          key: `tournament-request-withdrawn:${pitch._id}:${now}`, pitch,
          email: {
            decision: 'Request withdrawn',
            reasonLine: `the organiser of ${t.name} withdrew their request for ${pitch.name}.`,
            nextLine: `${pitch.name} is free again for those dates.`,
          },
        })),
    );
    return draft;
  }

  // ─── Opening entries ─────────────────────────────────────────────────────
  // Nothing waiting and every match fits on the approved days → OPEN. Two
  // answers landing at once both try; the update guard (the document as this
  // call read it) lets exactly one move it, and the later write settles
  // with fresh data.
  async settle(t: Tournament): Promise<Tournament> {
    if (t.status !== S.PENDING_PITCH_APPROVAL) return t;
    if (t.pitches.some((p) => p.days.some(isWaiting))) return t;
    if (!fitsOn(fitShape(t), schedulePitches(t.pitches, [D.APPROVED]))) return t;
    let opened: Tournament;
    try {
      opened = await this.state.transition(t._id, S.PENDING_PITCH_APPROVAL, S.OPEN, { where: { updatedAt: t.updatedAt } });
    } catch {
      return (await this.tournaments.findRaw().findById(t._id).lean<Tournament>().exec()) ?? t;
    }
    await this.announcer.announce(opened, [{
      to: opened.organizer, type: NOTIFICATION_TYPE.TOURNAMENT_OPEN,
      title: `${opened.name} is open for entries`, body: 'Every pitch owner approved. Teams can now register.',
      key: `tournament-open:${opened._id}:${opened.submittedAt?.getTime()}`,
    }]);
    return opened;
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────
  // Opening publishes status.changed; anything else is a pitch update.
  private async settleAndPublish(t: Tournament): Promise<Tournament> {
    const latest = await this.settle(t);
    if (latest.status !== S.OPEN) await this.state.publish(latest, 'pitch.updated');
    return latest;
  }

  // The owner's other hours for a day, checked: a real window inside the
  // pitch's hours, long enough for a match, not the hours asked, and still at
  // least 2 hours after entries close.
  private suggested(t: Tournament, day: TournamentPitchDay, decision: DayDecisionDto, location: Location | null, now: Date): TournamentPitchDay {
    const label = `${day.date}`;
    let window: ReturnType<typeof toWindow>;
    try {
      window = toWindow({ date: day.date, startTime: decision.startTime!, mustFinishBy: decision.mustFinishBy! });
    } catch (error) {
      throw bad((error as Error).message);
    }
    if (window.startTime === day.startTime && window.mustFinishBy === day.mustFinishBy) {
      throw bad(`For ${label}, suggest hours different from the ones asked, or approve the day`);
    }
    if (window.minutes < t.matchLengthMin + t.changeoverMin) throw bad(`The hours suggested for ${label} are shorter than one match slot`);
    if (location && !withinOpeningHours(location, window.startsAt, window.endsAt)) {
      throw bad(`The hours suggested for ${label} are outside the pitch's hours (${location.openingHour}–${location.closingHour})`);
    }
    if (window.startsAt.getTime() < Math.max(now.getTime(), new Date(t.entry.closesAt).getTime() + CLOSE_BEFORE_START_MS)) {
      throw bad(`The hours suggested for ${label} must start at least 2 hours after entries close`);
    }
    return {
      ...day,
      askedStartTime: day.askedStartTime ?? day.startTime,
      askedMustFinishBy: day.askedMustFinishBy ?? day.mustFinishBy,
      startTime: window.startTime,
      mustFinishBy: window.mustFinishBy,
      startsAt: window.startsAt,
      endsAt: window.endsAt,
      status: D.SUGGESTED,
      decidedAt: now,
    };
  }

  // A booking's held days can't run into each other (e.g. a suggestion
  // running past midnight into the next day's hours).
  private assertNoOverlap(days: TournamentPitchDay[]): void {
    const held = days.filter(isHeld).sort((a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime());
    for (let i = 1; i < held.length; i++) {
      if (new Date(held[i].startsAt) < new Date(held[i - 1].endsAt)) throw bad(`${held[i - 1].date} runs into ${held[i].date}`);
    }
  }

  private holdsOf(pitch: Pick<TournamentPitch, 'location' | 'name'>, days: TournamentPitchDay[]): Hold[] {
    return days.map((day) => ({ location: pitch.location, pitchName: pitch.name, day }));
  }

  // Writes the bookings and the tournament's days worked out from them, only
  // while still waiting for approval.
  private async save(t: Tournament, pitches: TournamentPitch[], tx: ClientSession): Promise<Tournament> {
    const saved = await this.tournaments
      .findRaw()
      .findOneAndUpdate({ _id: t._id, status: S.PENDING_PITCH_APPROVAL }, { $set: { pitches, ...tournamentTimes(pitches) } }, { new: true, lean: true, session: tx })
      .exec();
    if (!saved) throw new CustomHttpException('This tournament just changed — refresh and try again', HttpStatus.CONFLICT);
    return saved;
  }

  private async waitingDays(bookingId: string, ownerId: string, answer: (date: string) => DayDecisionDto): Promise<DayDecisionDto[]> {
    const { tournament, pitch } = await this.bookingForOwner(bookingId, ownerId);
    const waiting = pitch.days.filter((d) => d.status === D.PENDING);
    if (tournament.status !== S.PENDING_PITCH_APPROVAL || !waiting.length) throw this.noLongerPending();
    return waiting.map((d) => answer(d.date));
  }

  private async bookingForOwner(bookingId: string, ownerId: string, tx?: ClientSession) {
    const query = this.tournaments.findRaw().findOne({ 'pitches._id': oid(bookingId) });
    const tournament = await (tx ? query.session(tx) : query).lean<Tournament>().exec();
    const pitch = tournament?.pitches.find((p) => p._id.toString() === bookingId);
    if (!tournament || !pitch) throw new CustomHttpException('Booking not found', HttpStatus.NOT_FOUND);
    if (pitch.owner?.toString() !== ownerId) {
      throw new CustomHttpException('Only the owner of this pitch can decide this booking', HttpStatus.FORBIDDEN);
    }
    return { tournament, pitch };
  }

  private async ownedByOrganiser(id: string, organiserId: string, tx?: ClientSession): Promise<Tournament> {
    const query = this.tournaments.findRaw().findById(oid(id));
    const t = await (tx ? query.session(tx) : query).lean<Tournament>().exec();
    if (!t) throw new CustomHttpException('Tournament not found', HttpStatus.NOT_FOUND);
    if (t.organizer.toString() !== organiserId) throw new CustomHttpException('Only the organiser can do this', HttpStatus.FORBIDDEN);
    return t;
  }

  private async waitingForOwners(id: string, organiserId: string, tx: ClientSession): Promise<Tournament> {
    const t = await this.ownedByOrganiser(id, organiserId, tx);
    if (t.status !== S.PENDING_PITCH_APPROVAL) throw bad(`This only applies while waiting for pitch approval (this tournament is ${t.status})`);
    return t;
  }

  private noLongerPending() {
    return new CustomHttpException('This booking has already been decided or withdrawn', HttpStatus.CONFLICT);
  }

  // To the organiser: one notice per owner answer, e.g. "Lakowe Turf: 5
  // days approved, 1 declined, new hours suggested for 1".
  private async announceDecision(t: Tournament, booking: TournamentPitch, decisions: DayDecisionDto[], now: Date) {
    const answered = booking.days.filter((d) => decisions.some((x) => x.date === d.date));
    const of = (status: TournamentPitchDayStatus) => answered.filter((d) => d.status === status);
    const [approved, declined, suggested] = [of(D.APPROVED), of(D.DECLINED), of(D.SUGGESTED)];
    const decision = !declined.length && !suggested.length ? 'approved' : !approved.length && !suggested.length ? 'declined' : 'answered';
    const parts = [
      approved.length && `${plural(approved.length, 'day')} approved`,
      declined.length && `${declined.length} declined`,
      suggested.length && `new hours suggested for ${suggested.length}`,
    ].filter(Boolean);
    const details = [
      ...declined.map((d) => `${dateLabel(d.startsAt)} declined${d.declineReason ? ` (${d.declineReason})` : ''}`),
      ...suggested.map((d) => `${dateLabel(d.startsAt)}: ${hours(d)} instead of ${d.askedStartTime}–${d.askedMustFinishBy}`),
    ];
    const nextLine = suggested.length
      ? 'Accept or turn down the suggested hours in the i-One app.'
      : declined.length
        ? 'Ask another pitch for the declined days in the i-One app, or carry on without them if every match still fits.'
        : t.status === S.OPEN
          ? 'Entries are now open.'
          : 'Entries open as soon as every pitch is approved.';
    const notice: Announcement = {
      to: t.organizer, type: NOTIFICATION_TYPE.TOURNAMENT_BOOKING_DECIDED,
      title: `${booking.name}: ${parts.join(', ')}`,
      body: `For ${t.name}.${details.length ? ` ${details.join('; ')}.` : ''} ${nextLine}`,
      key: `tournament-booking-decided:${booking._id}:${now.getTime()}`, pitch: booking,
      email: { decision, reasonLine: ` ${parts.join(', ')}.${details.length ? ` ${details.join('; ')}.` : ''}`, nextLine },
    };
    await this.announcer.announce(t, [notice]);
  }
}
