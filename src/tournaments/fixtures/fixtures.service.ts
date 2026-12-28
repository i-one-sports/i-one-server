import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import {
  CustomHttpException,
  MATCH_STATUS,
  PUBLIC_USER_FIELDS,
  REFEREE_MODE,
  Team,
  Tournament,
  TournamentMatch,
  TournamentPitchDayStatus,
  TournamentPitchStatus,
  TournamentReferee,
  TournamentStatus,
  TOURNAMENT_STAGE,
} from '@app/common';
import { StatsService } from 'src/stats/stats.service';
import { UserRepository } from 'src/users/users.repository';
import { NOTIFICATION_TYPE } from 'src/notifications/notification.types';
import { TeamRepository } from '../teams.repository';
import { TournamentRepository } from '../tournaments.repository';
import { TournamentStateService } from '../tournament-state.service';
import { TournamentAnnouncer, slotLabel } from '../tournament-announcer';
import { TournamentRefereeRepository } from '../referees/tournament-referee.repository';
import { TournamentRefereesService } from '../referees/tournament-referees.service';
import { fixturesPublished } from '../tournament-snapshot';
import { buildFixtures, FixtureSpec, SeededTeam, Side } from './fixtures';
import { schedule, ScheduleDoesNotFit } from './scheduler';
import { FixtureView, toFixtureView } from './fixture-view';
import { TournamentMatchRepository } from './tournament-match.repository';

const S = TournamentStatus;
// A player with no rating yet counts as this when averaging a team (context doc §5).
export const DEFAULT_RATING = 5;
const RATING_LOOKUPS_AT_ONCE = 8;

const bad = (message: string, code?: string) => new CustomHttpException(message, HttpStatus.BAD_REQUEST, code ? { code } : undefined);
const notFound = (what: string) => new CustomHttpException(`${what} not found`, HttpStatus.NOT_FOUND);
const oid = (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw bad('Invalid id');
  return new Types.ObjectId(id);
};

export interface SeedRow {
  teamId: string;
  name: string;
  seed: number;
  avgRating: number;
}

// Fixtures: who plays whom, where and when.
//   generate → teams seeded by average rating, fixtures built for the format
//              (fixtures.ts), placed on the pitches and days (scheduler.ts).
//              Can be run again until the schedule is published.
//   publish  → every pitch with matches has an accepted referee; each match
//              gets its pitch's referee; the tournament is SCHEDULED and every
//              player hears when their first match is.
@Injectable()
export class FixturesService {
  private readonly logger = new Logger(FixturesService.name);

  constructor(
    private readonly tournaments: TournamentRepository,
    private readonly teams: TeamRepository,
    private readonly matches: TournamentMatchRepository,
    private readonly referees: TournamentRefereeRepository,
    private readonly refereesService: TournamentRefereesService,
    private readonly stats: StatsService,
    private readonly users: UserRepository,
    private readonly state: TournamentStateService,
    private readonly announcer: TournamentAnnouncer,
    @InjectConnection() private readonly connection: Connection,
  ) {}

  // ─── Organiser ───────────────────────────────────────────────────────────
  async generate(id: string, organiserId: string): Promise<{ seeds: SeedRow[]; fixtures: FixtureView[] }> {
    const t = await this.owned(id, organiserId);
    if (t.status !== S.TEAMS_LOCKED) throw bad('Fixtures are made once entries have closed and every spot is filled');
    if (!t.fundsReleasedAt) throw bad('Confirm your teams first', 'TEAMS_NOT_CONFIRMED');

    const teams = await this.teams.findActive(t._id);
    const seeds = await this.seed(teams);
    const specs = buildFixtures({
      format: t.format,
      teams: seeds.map((s): SeededTeam => ({ id: s.teamId, seed: s.seed })),
      groups: t.groups,
      thirdPlaceMatch: t.thirdPlaceMatch,
    });
    const pitches = t.pitches.filter((p) => p.status === TournamentPitchStatus.APPROVED);
    let placements: ReturnType<typeof schedule>;
    try {
      placements = schedule({
        fixtures: specs,
        // Each pitch plays only on the days its owner approved, at the agreed hours.
        pitches: pitches.map((p) => ({
          bookingId: p._id.toString(),
          days: (p.days ?? [])
            .filter((d) => d.status === TournamentPitchDayStatus.APPROVED)
            .map((d) => ({ startsAt: new Date(d.startsAt), minutes: (new Date(d.endsAt).getTime() - new Date(d.startsAt).getTime()) / 60_000 })),
        })),
        matchLengthMin: t.matchLengthMin,
        changeoverMin: t.changeoverMin,
      });
    } catch (error) {
      if (error instanceof ScheduleDoesNotFit) throw new CustomHttpException(error.message, HttpStatus.CONFLICT, { code: 'SCHEDULE_DOES_NOT_FIT' });
      throw error;
    }

    const docs = this.toDocuments(t, specs, placements);
    await this.connection.transaction(async (tx) => {
      // Marks the tournament in the same transaction, so two generate calls at
      // once serialise and one set of fixtures wins whole.
      const res = await this.tournaments.findRaw().updateOne({ _id: t._id, status: S.TEAMS_LOCKED }, { $set: { fixturesGeneratedAt: new Date() } }, { session: tx }).exec();
      if (res.matchedCount !== 1) throw new CustomHttpException('This tournament just changed — refresh and try again', HttpStatus.CONFLICT);
      await this.matches.replaceAll(t._id, docs, tx);
    });
    this.logger.log(`Generated ${docs.length} fixtures for tournament ${t._id}`);
    return { seeds, fixtures: await this.views(t) };
  }

  async publish(id: string, organiserId: string) {
    const t = await this.owned(id, organiserId);
    if (t.status !== S.TEAMS_LOCKED) throw bad(`The schedule can only be published once (this tournament is ${t.status})`);
    const matches = await this.matches.forTournament(t._id);
    if (!matches.length) throw bad('Make the fixtures first', 'NO_FIXTURES');

    const accepted = await this.referees.acceptedFor(t._id);
    for (const r of accepted) if (r.user && r.mode === REFEREE_MODE.OWN_PHONE) await this.refereesService.assertNotPlaying(t._id, r.user);
    const byBooking = new Map<string, TournamentReferee>();
    for (const r of accepted) if (!byBooking.has(r.bookingId.toString())) byBooking.set(r.bookingId.toString(), r);
    const needed = [...new Set(matches.map((m) => m.bookingId.toString()))];
    const missing = needed.filter((b) => !byBooking.has(b));
    if (missing.length) {
      const names = missing.map((b) => t.pitches.find((p) => p._id.toString() === b)?.name ?? 'a pitch');
      throw new CustomHttpException(`Add a referee who has accepted for ${names.join(', ')}`, HttpStatus.BAD_REQUEST, { code: 'REFEREES_MISSING', pitches: missing });
    }

    const published = await this.connection.transaction(async (tx) => {
      for (const bookingId of needed) {
        await this.matches.assignReferee(t._id, new Types.ObjectId(bookingId), byBooking.get(bookingId)!._id as Types.ObjectId, oid(organiserId), tx);
      }
      return this.state.transition(t._id, S.TEAMS_LOCKED, S.SCHEDULED, { tx, where: { fixturesGeneratedAt: { $exists: true } } });
    });
    await this.state.publish(published, 'fixtures.published');
    await this.announceFirstMatches(published, matches);
    return { status: published.status, fixtures: await this.views(published) };
  }

  // ─── Reading ─────────────────────────────────────────────────────────────
  // Everyone sees the published fixtures; the organiser also sees a draft.
  async list(id: string, viewerId?: string) {
    const t = await this.visible(id);
    const published = fixturesPublished(t.status);
    const isOrganiser = !!viewerId && t.organizer.toString() === viewerId;
    return { published, fixtures: published || isOrganiser ? await this.views(t) : [] };
  }

  // Knockout rounds in order, each with its matches in bracket order.
  async bracket(id: string, viewerId?: string) {
    const { published, fixtures } = await this.list(id, viewerId);
    const knockout = fixtures.filter((f) => f.stage !== TOURNAMENT_STAGE.GROUP && f.stage !== TOURNAMENT_STAGE.LEAGUE);
    const rounds = new Map<number, FixtureView[]>();
    for (const f of knockout) rounds.set(f.round, [...(rounds.get(f.round) ?? []), f]);
    return {
      published,
      rounds: [...rounds.entries()]
        .sort(([a], [b]) => a - b)
        .map(([round, matches]) => ({ round, stage: matches.find((m) => m.stage !== TOURNAMENT_STAGE.THIRD)?.stage ?? matches[0].stage, matches: matches.sort((a, b) => a.order - b.order) })),
    };
  }

  // One match. Signed-in viewers also see who referees it (as session match details).
  async match(matchId: string, viewerId?: string) {
    const m = await this.matches.findOne({ _id: oid(matchId) });
    if (!m) throw notFound('Match');
    const t = await this.visible(m.tournament.toString());
    const isOrganiser = !!viewerId && t.organizer.toString() === viewerId;
    if (!fixturesPublished(t.status) && !isOrganiser) throw notFound('Match');
    const teams = new Map((await this.teams.findActive(t._id)).map((team) => [team._id.toString(), team]));
    const view = toFixtureView(m, teams, t);
    if (!viewerId) return view;
    const referee = m.referee ? await this.referees.findOne({ _id: m.referee }) : null;
    const person = referee?.user ? await this.users.findRaw().findById(referee.user).select(PUBLIC_USER_FIELDS).lean().exec() : null;
    return {
      ...view,
      referee: referee ? { _id: referee._id.toString(), mode: referee.mode, user: person, guestName: referee.guestName ?? null } : null,
    };
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────
  // Average player rating per team (new players count as 5.0), strongest
  // first; ties → the team that registered first.
  private async seed(teams: Team[]): Promise<SeedRow[]> {
    const players = [...new Set(teams.flatMap((team) => team.players.map(String)))];
    const ratings = new Map<string, number>();
    for (let i = 0; i < players.length; i += RATING_LOOKUPS_AT_ONCE) {
      await Promise.all(
        players.slice(i, i + RATING_LOOKUPS_AT_ONCE).map(async (userId) => {
          const r = await this.stats.rating(userId).catch(() => null);
          ratings.set(userId, r?.rating ?? DEFAULT_RATING);
        }),
      );
    }
    const rows = teams.map((team) => {
      const values = team.players.map((p) => ratings.get(String(p)) ?? DEFAULT_RATING);
      const avg = values.length ? values.reduce((a, b) => a + b, 0) / values.length : DEFAULT_RATING;
      return { team, avgRating: Math.round(avg * 100) / 100 };
    });
    rows.sort((a, b) => b.avgRating - a.avgRating || new Date(a.team.createdAt ?? 0).getTime() - new Date(b.team.createdAt ?? 0).getTime());
    return rows.map((row, i) => ({ teamId: row.team._id.toString(), name: row.team.name, seed: i + 1, avgRating: row.avgRating }));
  }

  private toDocuments(t: Tournament, specs: FixtureSpec[], placements: ReturnType<typeof schedule>): Array<Partial<TournamentMatch>> {
    const ids = new Map(specs.map((s) => [s.key, new Types.ObjectId()]));
    const side = (s: Side) => {
      if (s.kind === 'team') return { team: new Types.ObjectId(s.team.id), seed: s.team.seed, from: undefined };
      if (s.kind === 'match') return { team: null, seed: undefined, from: { match: ids.get(s.key)!, result: s.result } };
      return { team: null, seed: undefined, from: { groupKey: s.groupKey, place: s.place } };
    };
    return specs.map((spec) => {
      const p = placements.get(spec.key)!;
      const one = side(spec.teamOne);
      const two = side(spec.teamTwo);
      return {
        _id: ids.get(spec.key)!,
        tournament: t._id,
        stage: spec.stage,
        round: spec.round,
        order: spec.order,
        label: spec.label,
        ...(spec.groupKey && { groupKey: spec.groupKey }),
        teamOne: one.team,
        teamTwo: two.team,
        ...(one.from && { teamOneFrom: one.from }),
        ...(two.from && { teamTwoFrom: two.from }),
        ...(one.seed && { teamOneSeed: one.seed }),
        ...(two.seed && { teamTwoSeed: two.seed }),
        bookingId: new Types.ObjectId(p.bookingId),
        slotStart: p.slotStart,
        slotEnd: p.slotEnd,
        status: MATCH_STATUS.SCHEDULED,
        referee: null,
        refereeHistory: [],
      };
    });
  }

  private async views(t: Tournament): Promise<FixtureView[]> {
    const [matches, teams] = await Promise.all([this.matches.forTournament(t._id), this.teams.findActive(t._id)]);
    const byId = new Map(teams.map((team) => [team._id.toString(), team]));
    return matches.map((m) => toFixtureView(m, byId, t));
  }

  // Each player hears their team's first match.
  private async announceFirstMatches(t: Tournament, matches: TournamentMatch[]): Promise<void> {
    const teams = await this.teams.findActive(t._id);
    const items = teams.flatMap((team) => {
      const first = matches.find((m) => m.teamOne?.equals(team._id) || m.teamTwo?.equals(team._id));
      if (!first) return [];
      const opponentId = first.teamOne?.equals(team._id) ? first.teamTwo : first.teamOne;
      const opponent = teams.find((x) => opponentId && x._id.equals(opponentId))?.name ?? 'their opponent';
      const pitch = t.pitches.find((p) => p._id.equals(first.bookingId))?.name ?? 'the pitch';
      const line = `${team.name} v ${opponent}, ${slotLabel(new Date(first.slotStart))} at ${pitch} (${first.label}).`;
      return team.players.map((player) => ({
        to: player,
        type: NOTIFICATION_TYPE.TOURNAMENT_SCHEDULE,
        title: `${t.name}: fixtures are out`,
        body: `Your first match: ${line}`,
        key: `tournament-schedule:${t._id}:${player}`,
        email: { decision: 'Fixtures are out', reasonLine: `Your first match: ${line}`, nextLine: 'See every fixture in the i-One app.' },
      }));
    });
    await this.announcer.announce(t, items);
  }

  private async owned(id: string, organiserId: string): Promise<Tournament> {
    const t = await this.tournaments.findRaw().findById(oid(id)).lean<Tournament>().exec();
    if (!t) throw notFound('Tournament');
    if (t.organizer.toString() !== organiserId) throw new CustomHttpException('Only the organiser can do this', HttpStatus.FORBIDDEN);
    return t;
  }

  private async visible(id: string): Promise<Tournament> {
    const t = await this.tournaments.findRaw().findById(oid(id)).lean<Tournament>().exec();
    if (!t || t.status === S.DRAFT) throw notFound('Tournament');
    return t;
  }
}
