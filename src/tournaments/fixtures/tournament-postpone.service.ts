import { HttpStatus, Injectable } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { ClientSession, Connection, Types } from 'mongoose';
import {
  CustomHttpException,
  MATCH_STATUS,
  REFEREE_STATUS,
  Team,
  Tournament,
  TournamentMatch,
  TournamentPitch,
  TournamentPitchDay,
  TournamentPitchDayStatus,
  TournamentReferee,
  TournamentStatus,
} from '@app/common';
import { LocationRepository } from 'src/locations/locations.repository';
import { UserRepository } from 'src/users/users.repository';
import { withinOpeningHours } from 'src/locations/opening-hours';
import { NOTIFICATION_TYPE } from 'src/notifications/notification.types';
import { PostponeDto } from '../dto/results.dto';
import { PitchHoldsService } from '../approvals/pitch-holds.service';
import { DayWindow, toWindow } from '../schedule/days';
import { isHeld, tournamentTimes, withDays } from '../schedule/pitch-days';
import { MAX_DAYS } from '../tournament-setup';
import { TeamRepository } from '../teams.repository';
import { TournamentRepository } from '../tournaments.repository';
import { TournamentStateService } from '../tournament-state.service';
import { Announcement, dateLabel, slotLabel, TournamentAnnouncer } from '../tournament-announcer';
import { TournamentRefereeRepository } from '../referees/tournament-referee.repository';
import { lineupDueAt } from '../lineups/lineups';
import { lagosTimeLabel } from '@app/common/utils/lagos-time';
import { TournamentMatchRepository } from './tournament-match.repository';
import { postponePlan, PostponeRefused, PostponeWindow, Slot } from './postpone';

const S = TournamentStatus;
const bad = (message: string, code?: string) => new CustomHttpException(message, HttpStatus.BAD_REQUEST, code ? { code } : undefined);
const conflict = (message: string, code?: string) => new CustomHttpException(message, HttpStatus.CONFLICT, code ? { code } : undefined);
const oid = (id: string | Types.ObjectId) => {
  if (!Types.ObjectId.isValid(id)) throw bad('Invalid id');
  return new Types.ObjectId(id.toString());
};
const lagosDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit' });

export interface PostponeResult {
  moved: Array<{ matchId: string; label: string; from: string; slotStart: string; slotEnd: string }>;
  newDay: { bookingId: string; pitchName: string; date: string; startTime: string; mustFinishBy: string } | null;
  // Days left with no match on them: free for sessions again.
  releasedDays: Array<{ bookingId: string; pitchName: string; date: string }>;
  // Guest referees have no account: the captain (or organiser) whose phone
  // they referee on is told to pass it on (relayedTo); listed here too.
  callReferees: Array<{ name: string; phone: string | null; pitchName: string; relayedTo: { userId: string; name: string } | null }>;
}

// Organiser moves a whole day's unplayed matches, or picked ones, to another
// day. A day the pitch doesn't have yet is added (no owner approval: the
// pitch only has to be free, as at submit) and the owner told. Everything —
// matches, the new day and the notices (push, in-app and email outbox rows,
// delivered and retried in the background) — is written in one transaction.
@Injectable()
export class TournamentPostponeService {
  constructor(
    private readonly tournaments: TournamentRepository,
    private readonly matches: TournamentMatchRepository,
    private readonly teams: TeamRepository,
    private readonly referees: TournamentRefereeRepository,
    private readonly locations: LocationRepository,
    private readonly holds: PitchHoldsService,
    private readonly state: TournamentStateService,
    private readonly announcer: TournamentAnnouncer,
    private readonly users: UserRepository,
    @InjectConnection() private readonly connection: Connection,
  ) {}

  async postpone(tournamentId: string, organiserId: string, dto: PostponeDto, now = new Date()): Promise<PostponeResult> {
    if ((dto.fromDate === undefined) === (dto.matchIds === undefined)) throw bad('Send fromDate (a whole day) or matchIds (picked matches) — one of the two');
    const id = oid(tournamentId);
    const batch = new Types.ObjectId(); // this postponement: the notices' dedupe keys
    const reason = dto.reason?.trim() || undefined;

    const outcome = await this.connection.transaction(async (tx) => {
      const t = await this.tournaments.findRaw().findById(id).session(tx).lean<Tournament>().exec();
      if (!t) throw new CustomHttpException('Tournament not found', HttpStatus.NOT_FOUND);
      if (!t.organizer.equals(oid(organiserId))) throw new CustomHttpException('Only the organiser can do this', HttpStatus.FORBIDDEN);
      if (![S.SCHEDULED, S.LIVE].includes(t.status)) throw bad(`Not while the tournament is ${t.status}`);

      const all = await this.matches.forTournament(t._id, tx);
      const moving = this.pick(all, dto);
      const { windows, pitches: withNew, added } = this.windowsFor(t, moving, dto);

      const plan = (() => {
        try {
          return postponePlan({ all, moving, windows, matchLengthMin: t.matchLengthMin, changeoverMin: t.changeoverMin, now });
        } catch (error) {
          if (error instanceof PostponeRefused) throw conflict(error.message, error.code);
          throw error;
        }
      })();

      const { pitches, released } = this.releaseEmptyDays(withNew, all, moving, plan, now);

      if (added.length) {
        const locations = await this.locations.findListed(added.map((a) => a.pitch.location));
        for (const { pitch, day } of added) {
          const location = locations.find((l) => (l._id as Types.ObjectId).equals(pitch.location));
          if (location && !withinOpeningHours(location, day.startsAt, day.endsAt)) {
            throw bad(`${pitch.name} isn't open ${day.startTime}–${day.mustFinishBy} on ${day.date} (hours ${location.openingHour}–${location.closingHour})`);
          }
        }
        const playing = new Set(pitches.flatMap((p) => p.days.filter(isHeld).map((d) => d.date)));
        if (playing.size > MAX_DAYS) throw bad(`A tournament can run on at most ${MAX_DAYS} days`);
        await this.holds.assertFree(added.map(({ pitch, day }) => ({ location: pitch.location, pitchName: pitch.name, day })), t._id, tx);
      }
      if (added.length || released.length) {
        const saved = await this.tournaments
          .findRaw()
          .updateOne({ _id: t._id, status: { $in: [S.SCHEDULED, S.LIVE] } }, { $set: { pitches, ...tournamentTimes(pitches) } }, { session: tx })
          .exec();
        if (saved.matchedCount !== 1) throw conflict('This tournament just changed — refresh and try again');
      }

      await this.moveMatches(moving, plan, reason, now, tx);

      const updated = { ...t, pitches };
      const notices = await this.notices(updated, moving, plan, added, released, reason, batch, tx);
      await this.announcer.queue(updated, notices.items, tx);
      return { t: updated, plan, moving, added, released, ...notices };
    });

    // A new day isn't free for sessions any more; a released one is again.
    if (outcome.added.length || outcome.released.length) await this.state.pitchesChanged(outcome.t);
    await this.state.publish(outcome.t._id, 'schedule.postponed');

    return {
      moved: outcome.moving.map((m) => ({
        matchId: m._id.toString(),
        label: m.label,
        from: new Date(m.slotStart).toISOString(),
        slotStart: outcome.plan.get(m._id.toString())!.start.toISOString(),
        slotEnd: outcome.plan.get(m._id.toString())!.end.toISOString(),
      })),
      newDay: outcome.added[0]
        ? (({ pitch, day }) => ({ bookingId: pitch._id.toString(), pitchName: pitch.name, date: day.date, startTime: day.startTime, mustFinishBy: day.mustFinishBy }))(outcome.added[0])
        : null,
      releasedDays: outcome.released.map(({ pitch, day }) => ({ bookingId: pitch._id.toString(), pitchName: pitch.name, date: day.date })),
      callReferees: outcome.callReferees,
    };
  }

  // The matches to move: a whole day's unplayed ones, or the picked ones (all unplayed).
  private pick(all: TournamentMatch[], dto: PostponeDto): TournamentMatch[] {
    if (dto.fromDate) {
      const moving = all.filter((m) => m.status === MATCH_STATUS.SCHEDULED && lagosDate.format(new Date(m.slotStart)) === dto.fromDate);
      if (!moving.length) throw bad(`No unplayed matches on ${dto.fromDate}`);
      return moving;
    }
    const ids = new Set(dto.matchIds!);
    const moving = all.filter((m) => ids.has(m._id.toString()));
    if (moving.length !== ids.size) throw new CustomHttpException('Match not found', HttpStatus.NOT_FOUND);
    const started = moving.find((m) => m.status !== MATCH_STATUS.SCHEDULED);
    if (started) throw bad(`${started.label} has already ${started.status === MATCH_STATUS.LIVE ? 'started' : 'finished'} — it can't be postponed`, 'MATCH_NOT_SCHEDULED');
    return moving;
  }

  // Per moved pitch: its window on toDate (its own day if it has one, else a
  // new APPROVED day from startTime to mustFinishBy) and where play starts.
  private windowsFor(t: Tournament, moving: TournamentMatch[], dto: PostponeDto) {
    const windows = new Map<string, PostponeWindow>();
    const added: Array<{ pitch: TournamentPitch; day: TournamentPitchDay }> = [];
    let pitches = t.pitches;
    const window = (mustFinishBy: string): DayWindow => {
      try {
        return toWindow({ date: dto.toDate, startTime: dto.startTime, mustFinishBy });
      } catch (error) {
        throw bad((error as Error).message);
      }
    };

    for (const bookingId of new Set(moving.map((m) => m.bookingId.toString()))) {
      const pitch = pitches.find((p) => p._id.toString() === bookingId);
      if (!pitch) throw bad('A match is on a pitch that is no longer in this tournament');
      const own = pitch.days.find((d) => d.date === dto.toDate && d.status === TournamentPitchDayStatus.APPROVED);
      if (own) {
        const firstKickOff = window(own.mustFinishBy).startsAt;
        if (firstKickOff < new Date(own.startsAt) || firstKickOff >= new Date(own.endsAt)) {
          throw bad(`${pitch.name} is booked ${own.startTime}–${own.mustFinishBy} on ${dto.toDate} — start within those hours`);
        }
        windows.set(bookingId, { firstKickOff, endsAt: new Date(own.endsAt) });
        continue;
      }
      if (!dto.mustFinishBy) throw bad(`${dto.toDate} isn't one of ${pitch.name}'s days yet — send mustFinishBy too`);
      const w = window(dto.mustFinishBy);
      if (w.endsAt.getTime() - w.startsAt.getTime() < (t.matchLengthMin + t.changeoverMin) * 60_000) throw bad(`${dto.toDate} is shorter than one match slot`);
      const day: TournamentPitchDay = {
        date: w.date, startTime: w.startTime, mustFinishBy: w.mustFinishBy, startsAt: w.startsAt, endsAt: w.endsAt,
        status: TournamentPitchDayStatus.APPROVED, decidedAt: new Date(),
      };
      // A declined (or otherwise unheld) entry for that date gives way to the new day.
      const days = [...pitch.days.filter((d) => d.date !== dto.toDate), day].sort((a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime());
      const clash = days.find((d, i) => i > 0 && isHeld(d) && isHeld(days[i - 1]) && new Date(d.startsAt) < new Date(days[i - 1].endsAt));
      if (clash) throw bad(`${dto.toDate} ${dto.startTime}–${dto.mustFinishBy} runs into ${pitch.name}'s other hours`);
      const updated = withDays(pitch, days, new Date());
      pitches = pitches.map((p) => (p._id.equals(pitch._id) ? updated : p));
      added.push({ pitch: updated, day });
      windows.set(bookingId, { firstKickOff: w.startsAt, endsAt: w.endsAt });
    }
    return { windows, pitches, added };
  }

  // The APPROVED days the moved matches left that now have no match of the
  // tournament on that pitch (played, live or still to come) → RELEASED.
  private releaseEmptyDays(pitches: TournamentPitch[], all: TournamentMatch[], moving: TournamentMatch[], plan: Map<string, Slot>, now: Date) {
    const released: Array<{ pitch: TournamentPitch; day: TournamentPitchDay }> = [];
    const startOf = (m: TournamentMatch) => plan.get(m._id.toString())?.start ?? new Date(m.slotStart);
    const within = (d: TournamentPitchDay, at: Date) => new Date(d.startsAt) <= at && at < new Date(d.endsAt);
    const next = pitches.map((pitch) => {
      const left = moving.filter((m) => m.bookingId.equals(pitch._id));
      if (!left.length) return pitch;
      const onPitch = all.filter((m) => m.bookingId.equals(pitch._id));
      const empty = pitch.days.filter(
        (d) =>
          d.status === TournamentPitchDayStatus.APPROVED &&
          left.some((m) => within(d, new Date(m.slotStart))) &&
          !onPitch.some((m) => within(d, startOf(m))),
      );
      if (!empty.length) return pitch;
      const days = pitch.days.map((d) => (empty.includes(d) ? { ...d, status: TournamentPitchDayStatus.RELEASED, decidedAt: now } : d));
      const updated = withDays(pitch, days, now);
      released.push(...days.filter((d) => d.status === TournamentPitchDayStatus.RELEASED && empty.some((e) => e.date === d.date)).map((day) => ({ pitch: updated, day })));
      return updated;
    });
    return { pitches: next, released };
  }

  // Every match still SCHEDULED at its old kick-off, or the whole thing aborts.
  private async moveMatches(moving: TournamentMatch[], plan: Map<string, Slot>, reason: string | undefined, now: Date, tx: ClientSession) {
    const result = await this.matches.findRaw().bulkWrite(
      moving.map((m) => {
        const slot = plan.get(m._id.toString())!;
        const unset: Record<string, ''> = {
          // Sheets locked at the old deadline open again if the new one is still ahead.
          ...(lineupDueAt(slot.start) > now && { 'lineups.teamOne.lockedAt': '', 'lineups.teamTwo.lockedAt': '' }),
          // A reason from an earlier postponement doesn't carry over.
          ...(!reason && { postponeReason: '' }),
        };
        return {
          updateOne: {
            filter: { _id: m._id, status: MATCH_STATUS.SCHEDULED, slotStart: m.slotStart },
            update: {
              $set: {
                slotStart: slot.start,
                slotEnd: slot.end,
                postponedFrom: m.postponedFrom ?? m.slotStart,
                postponedAt: now,
                ...(reason && { postponeReason: reason }),
              },
              ...(Object.keys(unset).length && { $unset: unset }),
            },
          },
        };
      }),
      { session: tx },
    );
    if (result.matchedCount !== moving.length) throw conflict('A match just changed — refresh and try again');
  }

  // One notice per person, whatever their roles: players (their team's
  // moved matches), referees with an account, whoever's phone a guest
  // referee uses (to pass it on), the pitch owner, and the organiser.
  private async notices(
    t: Tournament,
    moving: TournamentMatch[],
    plan: Map<string, Slot>,
    added: Array<{ pitch: TournamentPitch; day: TournamentPitchDay }>,
    released: Array<{ pitch: TournamentPitch; day: TournamentPitchDay }>,
    reason: string | undefined,
    batch: Types.ObjectId,
    tx: ClientSession,
  ): Promise<{ items: Announcement[]; callReferees: PostponeResult['callReferees'] }> {
    const newStart = (m: TournamentMatch) => plan.get(m._id.toString())!.start;
    const toDay = dateLabel(newStart(moving[0]));
    const because = reason ? ` Reason: ${reason}.` : '';
    const count = (n: number) => `${n} ${n === 1 ? 'match' : 'matches'}`;
    const line = (m: TournamentMatch) => `${m.label}: ${slotLabel(new Date(m.slotStart))} → ${slotLabel(newStart(m))}`;
    const summary = (ms: TournamentMatch[]) =>
      ms.length === 1 ? `${ms[0].label} postponed from ${slotLabel(new Date(ms[0].slotStart))} to ${slotLabel(newStart(ms[0]))}.` : `${ms.length} matches postponed to ${toDay}: ${ms.map(line).join('; ')}.`;
    const firstOf = (ms: TournamentMatch[]) => ms.reduce((a, b) => (newStart(a) < newStart(b) ? a : b));
    const pitchName = (bookingId: Types.ObjectId) => t.pitches.find((p) => p._id.equals(bookingId))?.name ?? 'the pitch';

    // The first role sets the title and type; later ones add their line.
    const byPerson = new Map<string, Announcement>();
    const tell = (to: Types.ObjectId, notice: Omit<Announcement, 'to' | 'key'>) => {
      const existing = byPerson.get(to.toString());
      if (!existing) {
        byPerson.set(to.toString(), { ...notice, to, key: `tournament-postpone:${batch}:${to}` });
        return;
      }
      existing.body = `${existing.body} ${notice.body}`;
      if (existing.email) existing.email = { ...existing.email, reasonLine: existing.body };
      if (!notice.noEmail && existing.noEmail) Object.assign(existing, { noEmail: false, email: { ...notice.email, reasonLine: existing.body } });
    };
    const schedule = (title: string, body: string, decision: string, extra: Partial<Announcement> = {}) => ({
      type: NOTIFICATION_TYPE.TOURNAMENT_SCHEDULE,
      title,
      body,
      email: { decision, reasonLine: body, nextLine: 'See the updated fixtures in the app.' },
      ...extra,
    });

    // Players: everyone in a moved team's squad, all of their moved matches.
    const teams: Team[] = await this.teams.findActive(t._id, tx);
    const byPlayer = new Map<string, { to: Types.ObjectId; matches: TournamentMatch[] }>();
    for (const m of moving) {
      for (const team of teams.filter((x) => m.teamOne?.equals(x._id) || m.teamTwo?.equals(x._id))) {
        for (const player of team.players) {
          const entry = byPlayer.get(player.toString()) ?? { to: player, matches: [] };
          if (!entry.matches.includes(m)) entry.matches.push(m);
          byPlayer.set(player.toString(), entry);
        }
      }
    }
    for (const { to, matches } of byPlayer.values()) tell(to, schedule(`${t.name}: match postponed`, `${summary(matches)}${because}`, 'Match postponed'));

    // Referees: with an account, told directly; a guest, through whoever's
    // phone they referee on (and listed for the organiser).
    const refereeIds = [...new Set(moving.filter((m) => m.referee).map((m) => m.referee!.toString()))].map((r) => new Types.ObjectId(r));
    const referees = refereeIds.length ? await this.referees.findRaw().find({ _id: { $in: refereeIds }, status: REFEREE_STATUS.ACCEPTED }).session(tx).lean<TournamentReferee[]>().exec() : [];
    const relays = referees.filter((r) => !r.user && r.deviceOwner).map((r) => r.deviceOwner!);
    const relayNames = relays.length ? await this.users.contactsOf(relays) : new Map<string, { firstName?: string }>();
    const callReferees: PostponeResult['callReferees'] = [];
    for (const referee of referees) {
      const theirs = moving.filter((m) => m.referee?.equals(referee._id as Types.ObjectId));
      if (!theirs.length) continue;
      const where = pitchName(referee.bookingId);
      const when = `${toDay} from ${lagosTimeLabel(newStart(firstOf(theirs)))}`;
      if (referee.user) {
        tell(referee.user, schedule(`${t.name}: refereeing moved`, `Your ${theirs.length === 1 ? 'match' : count(theirs.length)} on ${where} moved to ${when}.${because}`, 'Refereeing moved'));
        continue;
      }
      const name = referee.guestName ?? 'Your guest referee';
      const owner = referee.deviceOwner;
      callReferees.push({
        name,
        phone: referee.guestPhone ?? null,
        pitchName: where,
        relayedTo: owner ? { userId: owner.toString(), name: relayNames.get(owner.toString())?.firstName ?? '' } : null,
      });
      if (owner) {
        tell(owner, schedule(`${t.name}: tell your guest referee`, `${name} (guest referee, on your phone) referees ${count(theirs.length)} on ${where}, now on ${when}. Please let them know.${because}`, 'Guest referee moved'));
      }
    }

    // Pitch owners of the moved pitches (not the organiser's own pitch).
    for (const bookingId of new Set(moving.map((m) => m.bookingId.toString()))) {
      const pitch = t.pitches.find((p) => p._id.toString() === bookingId);
      if (!pitch?.owner || pitch.owner.equals(t.organizer)) continue;
      const day = added.find((a) => a.pitch._id.toString() === bookingId)?.day;
      const freed = released.filter((r) => r.pitch._id.toString() === bookingId).map((r) => r.day);
      const n = moving.filter((m) => m.bookingId.toString() === bookingId).length;
      const body = [
        day
          ? `${t.name} will also use ${pitch.name} on ${dateLabel(day.startsAt)}, ${day.startTime}–${day.mustFinishBy}: ${n} postponed ${n === 1 ? 'match' : 'matches'}.`
          : `${t.name} moved ${count(n)} on ${pitch.name} to ${toDay}.`,
        ...freed.map((d) => `${dateLabel(d.startsAt)} is free again for sessions.`),
      ].join(' ');
      tell(pitch.owner, {
        type: NOTIFICATION_TYPE.TOURNAMENT_BOOKING_UPDATE,
        title: `${pitch.name}: tournament schedule changed`,
        body,
        pitch: day ? { ...pitch, days: [day] } : pitch,
        payload: { bookingId },
        email: {
          decision: day ? 'Extra tournament day' : 'Tournament matches moved',
          reasonLine: body,
          nextLine: day ? 'Hire for the extra day is agreed directly with the organiser.' : 'See the booking in the app.',
        },
      });
    }

    // The organiser: a confirmation (in-app + push), added to anything else they're told.
    tell(t.organizer, { type: NOTIFICATION_TYPE.TOURNAMENT_SCHEDULE, title: `${t.name}: postponed`, body: `${count(moving.length)} moved to ${toDay}.`, noEmail: true });
    return { items: [...byPerson.values()], callReferees };
  }
}

