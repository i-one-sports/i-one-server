import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Types } from 'mongoose';
import {
  CustomHttpException,
  Lineup,
  LineupSource,
  MATCH_STATUS,
  PUBLIC_USER_FIELDS,
  Team,
  Tournament,
  TournamentMatch,
  TournamentStatus,
} from '@app/common';
import { NOTIFICATION_TYPE } from 'src/notifications/notification.types';
import { UserRepository } from 'src/users/users.repository';
import { TournamentMatchRepository } from '../fixtures/tournament-match.repository';
import { TeamRepository } from '../teams.repository';
import { TournamentRepository } from '../tournaments.repository';
import { TournamentStateService } from '../tournament-state.service';
import { Announcement, slotLabel, TournamentAnnouncer } from '../tournament-announcer';
import {
  autoFill,
  LINEUP_DUE_BEFORE_MS,
  lineupDueAt,
  lineupStatus,
  LineupStatus,
  reminderDue,
  ReminderKind,
  sheetProblem,
  Side,
  SIDES,
  squadOrder,
} from './lineups';

const S = TournamentStatus;
const PUBLISHED = [S.SCHEDULED, S.LIVE];
const TEN_MIN = 10 * 60 * 1000;

const bad = (message: string, code?: string) => new CustomHttpException(message, HttpStatus.BAD_REQUEST, code ? { code } : undefined);
const conflict = (message: string, code: string) => new CustomHttpException(message, HttpStatus.CONFLICT, { code });
const forbidden = (message: string, code: string) => new CustomHttpException(message, HttpStatus.FORBIDDEN, { code });
const notFound = (what: string) => new CustomHttpException(`${what} not found`, HttpStatus.NOT_FOUND);
const oid = (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw bad('Invalid id');
  return new Types.ObjectId(id);
};
const uniqueIds = (ids: string[]) => ids.map(oid);

interface PublicPlayer {
  _id: Types.ObjectId;
  firstName?: string;
  lastName?: string;
  nickname?: string;
  avatar?: string;
  position?: string;
}
export interface LineupPlayerView {
  _id: string;
  firstName?: string;
  lastName?: string;
  nickname?: string;
  avatar?: string;
  position?: string;
}
export interface LineupView {
  starters: LineupPlayerView[];
  subs: LineupPlayerView[];
  source: LineupSource;
  submittedAt: string;
  locked: boolean;
}
export interface SideLineupView extends Partial<LineupView> {
  entryId: string;
  name: string;
  status: LineupStatus;
}

// Team sheets: before every match each captain picks exactly playersPerSide
// starters and any subs from the squad, until 30 minutes before kick-off.
// Then the sheet locks (a missing one is filled from the team's last sheet,
// or squad order for its first match). Sheets aren't hidden: both teams are
// told when one is in, and everyone signed in can see them.
@Injectable()
export class TournamentLineupsService {
  private readonly logger = new Logger(TournamentLineupsService.name);

  constructor(
    private readonly matches: TournamentMatchRepository,
    private readonly teams: TeamRepository,
    private readonly tournaments: TournamentRepository,
    private readonly users: UserRepository,
    private readonly state: TournamentStateService,
    private readonly announcer: TournamentAnnouncer,
  ) {}

  // ─── Captain ─────────────────────────────────────────────────────────────
  async mine(tournamentId: string, matchId: string, userId: string) {
    const { t, match } = await this.load(tournamentId, matchId);
    const { side, entry } = await this.captainSide(match, userId);
    const lineup = match.lineups?.[side];
    const people = await this.people([...entry.players, ...(lineup?.starters ?? []), ...(lineup?.subs ?? [])]);
    return {
      matchId: match._id.toString(),
      label: match.label,
      side,
      entryId: entry._id.toString(),
      slotStart: new Date(match.slotStart).toISOString(),
      dueAt: lineupDueAt(match.slotStart).toISOString(),
      status: lineupStatus(lineup),
      playersPerSide: t.playersPerSide,
      lineup: lineup ? this.lineupView(lineup, people) : null,
      squad: squadOrder(entry.players, entry.captain).map((id) => this.player(id, people)),
    };
  }

  async submit(tournamentId: string, matchId: string, userId: string, starterIds: string[], subIds: string[]) {
    const { t, match } = await this.load(tournamentId, matchId);
    if (!PUBLISHED.includes(t.status)) throw bad('Team sheets open once the schedule is published', 'SCHEDULE_NOT_PUBLISHED');
    if (!match.teamOne || !match.teamTwo) throw bad("Both teams aren't known yet", 'TEAMS_NOT_DECIDED');
    const { side, entry } = await this.captainSide(match, userId);
    const now = new Date();
    if (match.status !== MATCH_STATUS.SCHEDULED || now >= lineupDueAt(match.slotStart) || match.lineups?.[side]?.lockedAt) {
      throw conflict('The team sheet is locked (30 minutes before kick-off)', 'LINEUP_LOCKED');
    }
    const starters = uniqueIds(starterIds);
    const subs = uniqueIds(subIds);
    const problem = sheetProblem(starters, subs, entry.players, t.playersPerSide);
    if (problem) throw bad(problem.message, problem.code);

    const changed = !!match.lineups?.[side];
    const lineup: Lineup = { starters, subs, submittedBy: oid(userId), submittedAt: now, source: LineupSource.CAPTAIN };
    const saved = await this.matches.findOneAndUpdate(
      {
        _id: match._id,
        status: MATCH_STATUS.SCHEDULED,
        slotStart: { $gt: new Date(now.getTime() + LINEUP_DUE_BEFORE_MS) },
        [`lineups.${side}.lockedAt`]: { $exists: false },
      },
      { $set: { [`lineups.${side}`]: lineup } },
    );
    if (!saved) throw conflict('The team sheet is locked (30 minutes before kick-off)', 'LINEUP_LOCKED');

    await this.state.publish(t._id, 'lineup.updated');
    await this.announceSheetIn(t, match, side, entry, changed, oid(userId), now);
    return this.mine(tournamentId, matchId, userId);
  }

  // ─── Everyone signed in ──────────────────────────────────────────────────
  async both(tournamentId: string, matchId: string) {
    const { match } = await this.load(tournamentId, matchId);
    const entries = await this.entriesOf(match);
    const ids = SIDES.flatMap((side) => [...(match.lineups?.[side]?.starters ?? []), ...(match.lineups?.[side]?.subs ?? [])]);
    const people = await this.people(ids);
    const sideView = (side: Side): SideLineupView | null => {
      const entry = entries[side];
      if (!entry) return null;
      const lineup = match.lineups?.[side];
      return { entryId: entry._id.toString(), name: entry.name, status: lineupStatus(lineup), ...(lineup && this.lineupView(lineup, people)) };
    };
    return {
      matchId: match._id.toString(),
      label: match.label,
      slotStart: new Date(match.slotStart).toISOString(),
      dueAt: lineupDueAt(match.slotStart).toISOString(),
      teamOne: sideView('teamOne'),
      teamTwo: sideView('teamTwo'),
    };
  }

  // ─── Organiser ───────────────────────────────────────────────────────────
  async pending(tournamentId: string, organiserId: string) {
    const t = await this.tournaments.findRaw().findById(oid(tournamentId)).lean<Tournament>().exec();
    if (!t) throw notFound('Tournament');
    if (!t.organizer.equals(oid(organiserId))) throw forbidden('Only the organiser can see this', 'ORGANISER_ONLY');
    const upcoming = await this.matches
      .findRaw()
      .find({ tournament: t._id, status: MATCH_STATUS.SCHEDULED, slotStart: { $gt: new Date() } })
      .sort({ slotStart: 1 })
      .lean<TournamentMatch[]>()
      .exec();
    const teams = new Map((await this.teams.findRaw().find({ tournamentId: t._id }).lean<Team[]>().exec()).map((x) => [x._id.toString(), x]));
    return upcoming.flatMap((m) => {
      const missing = SIDES.filter((side) => m[side] && !m.lineups?.[side]).map((side) => ({
        entryId: m[side]!.toString(),
        name: teams.get(m[side]!.toString())?.name ?? 'Team',
      }));
      return missing.length
        ? [{ matchId: m._id.toString(), label: m.label, slotStart: new Date(m.slotStart).toISOString(), dueAt: lineupDueAt(m.slotStart).toISOString(), missing }]
        : [];
    });
  }

  // ─── Squad guard (used by squad edits) ───────────────────────────────────
  // Is any of these players on a locked team sheet of an unfinished match?
  async onLockedSheet(tournament: Types.ObjectId, entry: Types.ObjectId, players: Types.ObjectId[]): Promise<boolean> {
    if (!players.length) return false;
    const onSide = (side: Side) => ({
      [side]: entry,
      [`lineups.${side}.lockedAt`]: { $exists: true },
      $or: [{ [`lineups.${side}.starters`]: { $in: players } }, { [`lineups.${side}.subs`]: { $in: players } }],
    });
    const found = await this.matches
      .findRaw()
      .exists({ tournament, status: { $ne: MATCH_STATUS.FINISHED }, $or: [onSide('teamOne'), onSide('teamTwo')] })
      .exec();
    return found !== null;
  }

  // ─── Jobs ────────────────────────────────────────────────────────────────
  // Locks every sheet whose deadline has passed (filling in missing ones).
  async lockDue(now = new Date()): Promise<number> {
    const published = await this.publishedTournaments();
    if (!published.size) return 0;
    const due = await this.matches
      .findRaw()
      .find({
        tournament: { $in: [...published.values()].map((t) => t._id) },
        status: MATCH_STATUS.SCHEDULED,
        slotStart: { $lte: new Date(now.getTime() + LINEUP_DUE_BEFORE_MS) },
        $or: [
          { teamOne: { $ne: null }, 'lineups.teamOne.lockedAt': { $exists: false } },
          { teamTwo: { $ne: null }, 'lineups.teamTwo.lockedAt': { $exists: false } },
        ],
      })
      .limit(50)
      .lean<TournamentMatch[]>()
      .exec();
    let locked = 0;
    for (const match of due) {
      const t = published.get(match.tournament.toString());
      if (!t) continue;
      try {
        locked += await this.lockMatch(t, match, now);
      } catch (error) {
        this.logger.error(`Locking team sheets for match ${match._id} failed: ${(error as Error).message}`);
      }
    }
    return locked;
  }

  // Also called when a referee starts a match early. Returns sides locked now.
  async lockMatch(t: Tournament, match: TournamentMatch, now = new Date()): Promise<number> {
    const entries = await this.entriesOf(match);
    const lockedNow: Array<{ side: Side; auto: boolean }> = [];
    for (const side of SIDES) {
      const entry = entries[side];
      if (!entry || match.lineups?.[side]?.lockedAt) continue;
      const result = await this.lockSide(t, match, side, entry, now);
      if (result) lockedNow.push({ side, auto: result.auto });
    }
    if (!lockedNow.length) return 0;
    const fresh = (await this.matches.findRaw().findById(match._id).lean<TournamentMatch>().exec())!;
    await this.state.publish(t._id, 'lineups.locked');
    await this.announceLocked(t, fresh, entries, lockedNow);
    return lockedNow.length;
  }

  // Reminds captains whose sheet isn't in (see reminderDue).
  async remind(now = new Date()): Promise<number> {
    const published = await this.publishedTournaments();
    if (!published.size) return 0;
    const upcoming = await this.matches
      .findRaw()
      .find({
        tournament: { $in: [...published.values()].map((t) => t._id) },
        status: MATCH_STATUS.SCHEDULED,
        slotStart: { $gt: new Date(now.getTime() + LINEUP_DUE_BEFORE_MS) },
        $or: [
          { teamOne: { $ne: null }, 'lineups.teamOne': { $exists: false } },
          { teamTwo: { $ne: null }, 'lineups.teamTwo': { $exists: false } },
        ],
      })
      .lean<TournamentMatch[]>()
      .exec();
    let sent = 0;
    for (const match of upcoming) {
      const t = published.get(match.tournament.toString());
      const kind = reminderDue(now, match.slotStart);
      if (!t || !kind) continue;
      const entries = await this.entriesOf(match);
      const items = SIDES.flatMap((side) => {
        const entry = entries[side];
        if (!entry || match.lineups?.[side]) return [];
        return [this.reminder(t, match, entries, side, entry, kind)];
      });
      await this.announcer.announce(t, items);
      sent += items.length;
    }
    return sent;
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────
  private async lockSide(t: Tournament, match: TournamentMatch, side: Side, entry: Team, now: Date): Promise<{ auto: boolean } | null> {
    const existing = match.lineups?.[side];
    if (existing) {
      const res = await this.matches
        .findRaw()
        .updateOne({ _id: match._id, [`lineups.${side}.lockedAt`]: { $exists: false } }, { $set: { [`lineups.${side}.lockedAt`]: now } })
        .exec();
      return res.modifiedCount === 1 ? { auto: false } : null;
    }
    const last = await this.lastSheet(match, entry._id as Types.ObjectId);
    const fill = autoFill(entry.players, entry.captain, t.playersPerSide, last);
    const lineup: Lineup = { ...fill, submittedAt: now, lockedAt: now };
    // Only if still missing: a captain's sheet that landed just before wins.
    const res = await this.matches
      .findRaw()
      .updateOne({ _id: match._id, [`lineups.${side}`]: { $exists: false } }, { $set: { [`lineups.${side}`]: lineup } })
      .exec();
    if (res.modifiedCount === 1) return { auto: true };
    // A sheet arrived meanwhile: lock it as it is.
    const again = await this.matches
      .findRaw()
      .updateOne({ _id: match._id, [`lineups.${side}.lockedAt`]: { $exists: false } }, { $set: { [`lineups.${side}.lockedAt`]: now } })
      .exec();
    return again.modifiedCount === 1 ? { auto: false } : null;
  }

  // The team's most recent earlier sheet in this tournament.
  private async lastSheet(match: TournamentMatch, entry: Types.ObjectId): Promise<Lineup | null> {
    const previous = await this.matches
      .findRaw()
      .find({
        tournament: match.tournament,
        _id: { $ne: match._id },
        slotStart: { $lt: match.slotStart },
        $or: [{ teamOne: entry, 'lineups.teamOne': { $exists: true } }, { teamTwo: entry, 'lineups.teamTwo': { $exists: true } }],
      })
      .sort({ slotStart: -1 })
      .limit(1)
      .lean<TournamentMatch[]>()
      .exec();
    const m = previous[0];
    if (!m) return null;
    return (m.teamOne?.equals(entry) ? m.lineups?.teamOne : m.lineups?.teamTwo) ?? null;
  }

  private async load(tournamentId: string, matchId: string): Promise<{ t: Tournament; match: TournamentMatch }> {
    const t = await this.tournaments.findRaw().findById(oid(tournamentId)).lean<Tournament>().exec();
    if (!t || ![S.SCHEDULED, S.LIVE, S.COMPLETED, S.TEAMS_LOCKED].includes(t.status)) throw notFound('Tournament');
    const match = await this.matches.findRaw().findOne({ _id: oid(matchId), tournament: t._id }).lean<TournamentMatch>().exec();
    if (!match) throw notFound('Match');
    return { t, match };
  }

  private async captainSide(match: TournamentMatch, userId: string): Promise<{ side: Side; entry: Team }> {
    const me = oid(userId);
    const entries = await this.entriesOf(match);
    const side = SIDES.find((s) => entries[s]?.captain.equals(me));
    if (!side) throw forbidden('Only a team captain in this match can pick its team sheet', 'CAPTAIN_ONLY');
    return { side, entry: entries[side]! };
  }

  private async entriesOf(match: TournamentMatch): Promise<Record<Side, Team | null>> {
    const [one, two] = await Promise.all([
      match.teamOne ? this.teams.findById(match.teamOne) : null,
      match.teamTwo ? this.teams.findById(match.teamTwo) : null,
    ]);
    return { teamOne: one, teamTwo: two };
  }

  // Tournaments whose schedule is out (only these have sheets to lock or chase).
  private async publishedTournaments(): Promise<Map<string, Tournament>> {
    const found = await this.tournaments
      .findRaw()
      .find({ status: { $in: PUBLISHED } })
      .lean<Tournament[]>()
      .exec();
    return new Map(found.map((t) => [t._id.toString(), t]));
  }

  private async people(ids: Types.ObjectId[]): Promise<Map<string, PublicPlayer>> {
    if (!ids.length) return new Map();
    const found = await this.users.findRaw().find({ _id: { $in: ids } }).select(PUBLIC_USER_FIELDS).lean<PublicPlayer[]>().exec();
    return new Map(found.map((p) => [p._id.toString(), p]));
  }

  private player(id: Types.ObjectId, people: Map<string, PublicPlayer>): LineupPlayerView {
    const p = people.get(id.toString());
    return { _id: id.toString(), firstName: p?.firstName, lastName: p?.lastName, nickname: p?.nickname, avatar: p?.avatar, position: p?.position };
  }

  private lineupView(lineup: Lineup, people: Map<string, PublicPlayer>): LineupView {
    return {
      starters: lineup.starters.map((id) => this.player(id, people)),
      subs: lineup.subs.map((id) => this.player(id, people)),
      source: lineup.source,
      submittedAt: new Date(lineup.submittedAt).toISOString(),
      locked: !!lineup.lockedAt,
    };
  }

  private fixtureName(entries: Record<Side, Team | null>) {
    return `${entries.teamOne?.name ?? 'TBC'} v ${entries.teamTwo?.name ?? 'TBC'}`;
  }

  private reminder(t: Tournament, match: TournamentMatch, entries: Record<Side, Team | null>, side: Side, entry: Team, kind: ReminderKind): Announcement {
    const due = slotLabel(lineupDueAt(match.slotStart));
    const fixture = this.fixtureName(entries);
    const text: Record<ReminderKind, { title: string; body: string }> = {
      published: { title: `Pick your team for ${fixture}`, body: `Choose your starters and subs by ${due}.` },
      day: { title: `Tomorrow: pick your team for ${fixture}`, body: `Your team sheet is due by ${due}.` },
      'two-hours': { title: `2 hours to go: pick your team for ${fixture}`, body: `Your team sheet is due by ${due}.` },
      'last-call': { title: `15 minutes left to pick your team for ${fixture}`, body: "If it's not in, we'll use your last team sheet." },
    };
    return {
      to: entry.captain,
      type: NOTIFICATION_TYPE.TOURNAMENT_LINEUP_REMINDER,
      title: text[kind].title,
      body: text[kind].body,
      key: `lineup-reminder:${match._id}:${side}:${kind}`,
      payload: { matchId: match._id.toString(), entryId: entry._id.toString() },
      noEmail: kind !== 'day',
      email: { decision: `Pick your team for ${fixture}`, reasonLine: `${match.label}: your team sheet is due by ${due}.`, nextLine: 'Open the match in i-One to choose your starters and subs.' },
    };
  }

  // Both teams' squads hear about it, at most once per team per 10 minutes.
  private async announceSheetIn(t: Tournament, match: TournamentMatch, side: Side, entry: Team, changed: boolean, by: Types.ObjectId, now: Date) {
    const entries = await this.entriesOf(match);
    const fixture = this.fixtureName(entries);
    const bucket = Math.floor(now.getTime() / TEN_MIN);
    const players = SIDES.flatMap((s) => entries[s]?.players ?? []).filter((p, i, all) => !p.equals(by) && all.findIndex((x) => x.equals(p)) === i);
    await this.announcer.announce(
      t,
      players.map((to) => ({
        to,
        type: NOTIFICATION_TYPE.TOURNAMENT_LINEUP,
        title: changed ? `${entry.name} changed their team sheet` : `${entry.name}'s team sheet is in`,
        body: `${fixture}: see the starters and subs on the match page.`,
        key: `lineup-in:${match._id}:${side}:${to}:${bucket}`,
        payload: { matchId: match._id.toString() },
        noEmail: true,
      })),
    );
  }

  // Each player on a locked sheet: starting or on the bench. Auto-filled: the
  // captain and the organiser are told who was picked.
  private async announceLocked(t: Tournament, match: TournamentMatch, entries: Record<Side, Team | null>, lockedNow: Array<{ side: Side; auto: boolean }>) {
    const fixture = this.fixtureName(entries);
    const items: Announcement[] = [];
    for (const { side, auto } of lockedNow) {
      const lineup = match.lineups?.[side];
      const entry = entries[side];
      if (!lineup || !entry) continue;
      const opponent = entries[side === 'teamOne' ? 'teamTwo' : 'teamOne']?.name ?? 'TBC';
      const lockKey = lineup.lockedAt ? new Date(lineup.lockedAt).getTime() : 0;
      const base = { type: NOTIFICATION_TYPE.TOURNAMENT_LINEUP, payload: { matchId: match._id.toString() }, noEmail: true };
      for (const to of lineup.starters) {
        items.push({ ...base, to, title: `You're starting vs ${opponent}`, body: `${match.label}: kick-off ${slotLabel(match.slotStart)}.`, key: `lineup-final:${match._id}:${to}:${lockKey}` });
      }
      for (const to of lineup.subs) {
        items.push({ ...base, to, title: `You're on the bench vs ${opponent}`, body: `${match.label}: kick-off ${slotLabel(match.slotStart)}.`, key: `lineup-final:${match._id}:${to}:${lockKey}` });
      }
      if (auto) {
        const how = lineup.source === LineupSource.AUTO_LAST ? 'their last team sheet' : 'the first players in their squad';
        for (const to of [entry.captain, t.organizer]) {
          items.push({
            ...base,
            to,
            title: `${entry.name}'s team sheet was filled in`,
            body: `No team sheet by the deadline for ${fixture}, so we used ${how}.`,
            key: `lineup-auto:${match._id}:${side}:${to}:${lockKey}`,
          });
        }
      }
    }
    await this.announcer.announce(t, items);
  }
}
