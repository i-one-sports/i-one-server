import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Types } from 'mongoose';
import {
  CustomHttpException,
  lagosParts,
  MATCH_OUTCOME,
  MATCH_RESULT_STATUS,
  MATCH_STATUS,
  PLAYER_POSITION,
  PUBLIC_USER_FIELDS,
  Team,
  Tournament,
  TournamentMatch,
  TournamentPlayerStat,
} from '@app/common';
import { TournamentPlayerStatRepository } from 'src/stats/tournament-player-stat.repository';
import { UserRepository } from 'src/users/users.repository';
import { TeamRepository } from '../teams.repository';
import { TournamentRepository } from '../tournaments.repository';
import { TournamentMatchRepository } from '../fixtures/tournament-match.repository';
import { appeared } from '../lineups/substitutions';

// Keepers and defenders earn a clean sheet when their side concedes nothing (as sessions).
const CLEAN_SHEET_POSITIONS = new Set<string | undefined>([PLAYER_POSITION.GOALKEEPER, PLAYER_POSITION.DEFENDER]);
// Results that count (as sessions): a captain's-phone result counts at once; a dispute voids it.
const COUNTING = [MATCH_RESULT_STATUS.CONFIRMED, MATCH_RESULT_STATUS.PENDING_CONFIRMATION];
const REPAIR_GRACE_MS = 60 * 1000;

type Side = 'teamOne' | 'teamTwo';

// Tournament matches into player stats (TournamentPlayerStat), kept in step
// with each match's result. Safe to run any number of times.
@Injectable()
export class TournamentStatsService {
  private readonly logger = new Logger(TournamentStatsService.name);

  constructor(
    private readonly stats: TournamentPlayerStatRepository,
    private readonly matches: TournamentMatchRepository,
    private readonly teams: TeamRepository,
    private readonly users: UserRepository,
    private readonly tournaments: TournamentRepository,
  ) {}

  // Counted → rows written or updated; disputed → voided; walkover or not
  // finished → none.
  async sync(matchId: Types.ObjectId): Promise<void> {
    const match = await this.matches.findOne({ _id: matchId });
    if (match) await this.syncMatch(match);
  }

  // As sync(), for a match the caller already has (a correction).
  async syncMatch(match: TournamentMatch): Promise<void> {
    if (match.status !== MATCH_STATUS.FINISHED || match.walkover) {
      await this.stats.removeMatch(match._id as Types.ObjectId);
    } else if (match.resultStatus === MATCH_RESULT_STATUS.DISPUTED) {
      await this.stats.voidMatch(match._id as Types.ObjectId);
    } else if (COUNTING.includes(match.resultStatus!)) {
      await this.stats.syncMatch(match._id as Types.ObjectId, await this.buildRows(match));
    }
    // Without touching updatedAt, or the repair job would see it as changed again.
    await this.matches.findRaw().updateOne({ _id: match._id }, { $set: { statsSyncedAt: new Date() } }, { timestamps: false }).exec();
  }

  // Never throws: the result is already saved; the repair job retries.
  async syncQuietly(matchId: Types.ObjectId): Promise<void> {
    await this.sync(matchId).catch((error: Error) => this.logger.error(`Stats for tournament match ${matchId} failed; the repair job will retry: ${error.message}`));
  }

  // Every minute: finished matches whose stats were never synced, or that
  // changed since (dispute, correction) without being synced.
  @Cron(CronExpression.EVERY_MINUTE, { name: 'tournament-stats-repair' })
  async repair(now = new Date()): Promise<void> {
    const due = await this.matches
      .findRaw()
      .find({
        status: MATCH_STATUS.FINISHED,
        updatedAt: { $lt: new Date(now.getTime() - REPAIR_GRACE_MS) },
        $or: [{ statsSyncedAt: { $exists: false } }, { $expr: { $lt: ['$statsSyncedAt', '$updatedAt'] } }],
      })
      .select('_id')
      .limit(50)
      .lean<Array<{ _id: Types.ObjectId }>>()
      .exec();
    for (const m of due) await this.syncQuietly(m._id);
  }

  async buildRows(match: TournamentMatch): Promise<Array<Partial<TournamentPlayerStat>>> {
    const squads = await this.appearances(match);
    const goals = new Map<string, number>();
    const assists = new Map<string, number>();
    for (const g of match.goalScorers ?? []) {
      goals.set(g.player.toString(), (goals.get(g.player.toString()) ?? 0) + 1);
      if (g.assistedBy) assists.set(g.assistedBy.toString(), (assists.get(g.assistedBy.toString()) ?? 0) + 1);
    }
    const positionOf = await this.users.positionsOf([...squads.teamOne, ...squads.teamTwo].map((id) => new Types.ObjectId(id)));
    const playedAt = new Date(match.endedAt ?? match.slotEnd);
    const season = lagosParts(playedAt).year;
    const outcome = (team: Types.ObjectId | null): MATCH_OUTCOME => {
      if (!match.winner) return MATCH_OUTCOME.DRAWN;
      return team && match.winner.equals(team) ? MATCH_OUTCOME.WON : MATCH_OUTCOME.LOST;
    };

    const rows: Array<Partial<TournamentPlayerStat>> = [];
    for (const side of ['teamOne', 'teamTwo'] as Side[]) {
      const team = match[side];
      if (!team) continue;
      const conceded = side === 'teamOne' ? match.teamTwoScore : match.teamOneScore;
      for (const user of squads[side]) {
        if (rows.some((r) => r.user!.toString() === user)) continue;
        const position = positionOf.get(user) as PLAYER_POSITION | undefined;
        rows.push({
          user: new Types.ObjectId(user),
          tournament: match.tournament,
          match: match._id as Types.ObjectId,
          team,
          side,
          season,
          goals: goals.get(user) ?? 0,
          assists: assists.get(user) ?? 0,
          conceded,
          ...(position && { position }),
          cleanSheet: CLEAN_SHEET_POSITIONS.has(position) && conceded === 0,
          result: outcome(team),
          playedAt,
        });
      }
    }
    return rows;
  }

  // Who appeared for each side (LU-8): on the locked team sheet, those who
  // started or came on. A match without a sheet (played before sheets) counts
  // the squad, once: after its first sync those players are kept, so a later
  // re-sync (a correction, the repair job) can't rewrite who played from
  // today's squad. Reads only what it needs: nothing with two sheets.
  async appearances(match: TournamentMatch): Promise<Record<Side, string[]>> {
    const sides: Side[] = ['teamOne', 'teamTwo'];
    const sheet = (side: Side) => (match.lineups?.[side]?.lockedAt ? appeared(match.lineups[side]!, side, match.substitutions ?? []).map(String) : null);
    const fromSheets = { teamOne: sheet('teamOne'), teamTwo: sheet('teamTwo') };
    if (fromSheets.teamOne && fromSheets.teamTwo) return { teamOne: fromSheets.teamOne, teamTwo: fromSheets.teamTwo };

    const kept = await this.stats.appearancesOf(match._id as Types.ObjectId);
    const keptFor = (side: Side) => kept.filter((r) => r.side === side).map((r) => r.user.toString());
    const needSquad = sides.filter((side) => !fromSheets[side] && keptFor(side).length === 0 && match[side]);
    const squads: Team[] = needSquad.length ? await this.teams.findRaw().find({ _id: { $in: needSquad.map((side) => match[side]) } }).select('players').lean<Team[]>().exec() : [];
    const squadOf = (side: Side) => (squads.find((t) => t._id.equals(match[side]!))?.players ?? []).map(String);
    const pick = (side: Side) => fromSheets[side] ?? (keptFor(side).length ? keptFor(side) : squadOf(side));
    return { teamOne: pick('teamOne'), teamTwo: pick('teamTwo') };
  }

  // Goals, assists, clean sheets per player in one tournament — the Golden
  // Boot race (most goals, then assists, then fewer matches).
  async leaderboard(tournamentId: string) {
    if (!Types.ObjectId.isValid(tournamentId)) throw new CustomHttpException('Invalid id', HttpStatus.BAD_REQUEST);
    const t = await this.tournaments.findRaw().findById(tournamentId).select('_id status').lean<Tournament>().exec();
    if (!t) throw new CustomHttpException('Tournament not found', HttpStatus.NOT_FOUND);
    const rows = await this.stats.leaderboard(t._id);
    // Names, and each row's team now: a player who left it keeps their numbers, marked.
    const [people, teams] = await Promise.all([
      this.users.findRaw().find({ _id: { $in: rows.map((r) => r._id) } }).select(PUBLIC_USER_FIELDS).lean<Array<{ _id: Types.ObjectId }>>().exec(),
      this.teams.findRaw().find({ _id: { $in: [...new Set(rows.map((r) => String(r.team)))].map((id) => new Types.ObjectId(id)) } }).select('players').lean<Array<Pick<Team, '_id' | 'players'>>>().exec(),
    ]);
    const person = new Map(people.map((p) => [p._id.toString(), p]));
    const squad = new Map(teams.map((team) => [team._id.toString(), new Set(team.players.map(String))]));
    return {
      players: rows.map((r, i) => ({
        position: i + 1,
        user: person.get(r._id.toString()) ?? { _id: r._id },
        team: String(r.team),
        leftTeam: !squad.get(String(r.team))?.has(r._id.toString()),
        matches: r.matches,
        goals: r.goals,
        assists: r.assists,
        cleanSheets: r.cleanSheets,
        wins: r.wins,
      })),
    };
  }
}
