import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { randomUUID } from 'crypto';
import { Types, UpdateQuery } from 'mongoose';
import {
  CustomHttpException,
  MATCH_EVENT_TYPE,
  FEEDER_RESULT,
  MATCH_DECIDED_BY,
  MATCH_RESULT_STATUS,
  MATCH_STATUS,
  Team,
  Tournament,
  TournamentCorrection,
  TournamentCorrectionKind,
  TournamentGoalScorer,
  TournamentMatch,
  TournamentPitchDayStatus,
  TournamentStatus,
  TOURNAMENT_STAGE,
} from '@app/common';
import { NOTIFICATION_TYPE } from 'src/notifications/notification.types';
import { TeamRepository } from '../teams.repository';
import { TournamentRepository } from '../tournaments.repository';
import { TournamentStateService } from '../tournament-state.service';
import { TournamentAnnouncer, slotLabel } from '../tournament-announcer';
import { TournamentMatchRepository } from '../fixtures/tournament-match.repository';
import { TournamentStatsService } from '../stats/tournament-stats.service';
import { TournamentAwardsService } from '../awards/tournament-awards.service';
import { TournamentRefereeRepository } from '../referees/tournament-referee.repository';
import { isCounted, StandingTable, tableFor, tablesFor } from './standings';
import { lineupDueAt } from '../lineups/lineups';
import { TournamentMatchEventService } from './tournament-match-event.service';

type Side = 'teamOne' | 'teamTwo';
const SIDES: Side[] = ['teamOne', 'teamTwo'];

// One organiser correction to a finished match, worked out in memory before
// the single guarded write (see applyCorrection).
interface Correction {
  kind: TournamentCorrectionKind;
  eventId?: string;
  teamOneScore: number;
  teamTwoScore: number;
  penaltyWinner?: Side;
  goalScorers: TournamentGoalScorer[];
  goalBefore?: TournamentGoalScorer | null;
  goalAfter?: TournamentGoalScorer | null;
  // The goal's own entry in the match log: a new GOAL (added), an UNDO
  // (removed), or the GOAL rewritten in place (changed).
  event?: { push: Record<string, unknown> } | { set: Record<string, unknown>; eventId: string };
}

const S = TournamentStatus;
// Captains have this long after full time to confirm or dispute.
export const REVIEW_WINDOW_MS = 10 * 60 * 1000;
// A team that hasn't turned up this long after kick-off can lose by walkover.
export const WALKOVER_AFTER_MS = 10 * 60 * 1000;
// A rescheduled match may end at most this long after the day's finish time.
export const OVERRUN_ALLOWANCE_MS = 60 * 60 * 1000;
export const WALKOVER_SCORE = 3;

const bad = (message: string, code?: string) => new CustomHttpException(message, HttpStatus.BAD_REQUEST, code ? { code } : undefined);
const conflict = (message: string, code?: string) => new CustomHttpException(message, HttpStatus.CONFLICT, code ? { code } : undefined);
const notFound = (what: string) => new CustomHttpException(`${what} not found`, HttpStatus.NOT_FOUND);
const forbidden = (message: string) => new CustomHttpException(message, HttpStatus.FORBIDDEN);
const oid = (id: string | Types.ObjectId) => {
  if (!Types.ObjectId.isValid(id)) throw bad('Invalid id');
  return new Types.ObjectId(id.toString());
};

export const isKnockout = (stage: TOURNAMENT_STAGE) => stage !== TOURNAMENT_STAGE.GROUP && stage !== TOURNAMENT_STAGE.LEAGUE;

// Matches a side of which comes from `match` (the next round, third place),
// from the tournament's matches already loaded.
const dependentsIn = (all: TournamentMatch[], match: TournamentMatch) =>
  all.filter((m) => [m.teamOneFrom, m.teamTwoFrom].some((from) => from?.match?.equals(match._id as Types.ObjectId)));

// Who won a finished match: the scores, or the penalty winner on a knockout draw.
export function outcome(
  stage: TOURNAMENT_STAGE,
  teamOneScore: number,
  teamTwoScore: number,
  penaltyWinner?: 'teamOne' | 'teamTwo',
): { winnerSide: 'teamOne' | 'teamTwo' | null; decidedBy: MATCH_DECIDED_BY; penaltyWinner?: 'teamOne' | 'teamTwo' } {
  const draw = teamOneScore === teamTwoScore;
  if (!draw) {
    if (penaltyWinner) throw bad("Penalties only decide a drawn match", 'PENALTIES_NOT_NEEDED');
    return { winnerSide: teamOneScore > teamTwoScore ? 'teamOne' : 'teamTwo', decidedBy: MATCH_DECIDED_BY.NORMAL_TIME };
  }
  if (!isKnockout(stage)) {
    if (penaltyWinner) throw bad('A draw stands in a group or league match — no penalties', 'PENALTIES_NOT_NEEDED');
    return { winnerSide: null, decidedBy: MATCH_DECIDED_BY.DRAW };
  }
  if (!penaltyWinner) throw bad('A knockout match needs a winner — send who won the penalties', 'PENALTY_WINNER_REQUIRED');
  return { winnerSide: penaltyWinner, decidedBy: MATCH_DECIDED_BY.PENALTIES, penaltyWinner };
}


// What a finished match changes: knockout winners/losers move on, groups fill
// the knockout once complete, standings, and the end of the tournament. Also
// the review window (confirm / dispute / organiser resolves), walkovers and
// pushing a pitch's later matches back when one overruns.
@Injectable()
export class TournamentResultsService {
  private readonly logger = new Logger(TournamentResultsService.name);

  constructor(
    private readonly tournaments: TournamentRepository,
    private readonly teams: TeamRepository,
    private readonly matches: TournamentMatchRepository,
    private readonly state: TournamentStateService,
    private readonly announcer: TournamentAnnouncer,
    private readonly referees: TournamentRefereeRepository,
    private readonly playerStats: TournamentStatsService,
    private readonly awards: TournamentAwardsService,
    private readonly matchEvents: TournamentMatchEventService,
  ) {}

  // ─── After a result ─────────────────────────────────────────────────────
  // Safe to run again (every step only fills what isn't filled yet). The
  // tournament's matches are read once and shared by every step.
  async afterResult(match: TournamentMatch): Promise<void> {
    const [t, all] = await Promise.all([
      this.tournaments.findRaw().findById(match.tournament).lean<Tournament>().exec(),
      this.matches.forTournament(match.tournament),
    ]);
    if (!t) return;
    // Player stats follow the result (counted, corrected or voided).
    await this.playerStats.syncQuietly(match._id as Types.ObjectId);
    const bracketMoved = await this.carryThrough(t, match, all, false);
    // One snapshot (it carries everything); the event names the biggest change.
    await this.state.publish(t._id, bracketMoved ? 'bracket.updated' : isKnockout(match.stage) ? 'match.updated' : 'standings.updated', { matches: all });
    await this.completeIfDone(t._id, all);
  }

  // What a result moves: knockout winners/losers on, and a complete group's
  // places into the knockout. `allowChange`: a correction may replace a team
  // already placed (only in a match that hasn't started). `all` is kept in
  // step with what was written.
  private async carryThrough(t: Tournament, match: TournamentMatch, all: TournamentMatch[], allowChange: boolean): Promise<boolean> {
    let moved = false;
    if (isCounted(match) && isKnockout(match.stage)) moved = await this.advance(match, all, allowChange);
    if (match.groupKey && isCounted(match)) moved = (await this.fillFromGroup(match.groupKey, all, allowChange)) || moved;
    return moved;
  }

  // Winner (and, for third place, loser) into the matches it feeds.
  private async advance(match: TournamentMatch, all: TournamentMatch[], allowChange: boolean): Promise<boolean> {
    if (!match.winner || !match.teamOne || !match.teamTwo) return false;
    const loser = match.winner.equals(match.teamOne) ? match.teamTwo : match.teamOne;
    let moved = false;
    for (const next of dependentsIn(all, match)) {
      for (const side of SIDES) {
        const from = next[`${side}From`];
        if (!from?.match?.equals(match._id as Types.ObjectId)) continue;
        const team = from.result === FEEDER_RESULT.LOSER ? loser : match.winner;
        moved = (await this.place(next, side, team, allowChange)) || moved;
      }
    }
    return moved;
  }

  // A group's places into the knockout, once all its matches count.
  private async fillFromGroup(groupKey: string, all: TournamentMatch[], allowChange: boolean): Promise<boolean> {
    const group = all.filter((m) => m.groupKey === groupKey);
    if (!group.every(isCounted)) return false;
    const table = tableFor(group);
    let moved = false;
    for (const next of all.filter((m) => isKnockout(m.stage))) {
      for (const side of SIDES) {
        const from = next[`${side}From`];
        const row = from?.groupKey === groupKey && from.place ? table[from.place - 1] : undefined;
        if (row) moved = (await this.place(next, side, new Types.ObjectId(row.teamId), allowChange)) || moved;
      }
    }
    return moved;
  }

  private async place(next: TournamentMatch, side: Side, team: Types.ObjectId, allowChange: boolean): Promise<boolean> {
    const current = next[side];
    if (current?.equals(team) || (current && !allowChange)) return false;
    if (next.status !== MATCH_STATUS.SCHEDULED) {
      throw conflict(`${next.label} has already started — it can't change teams now`, 'NEXT_MATCH_STARTED');
    }
    if (!(await this.matches.fillSide(next._id as Types.ObjectId, side, team))) return false;
    next[side] = team;
    return true;
  }

  private async completeIfDone(tournamentId: Types.ObjectId, all: TournamentMatch[]): Promise<void> {
    if (!all.length || !all.every(isCounted)) return;
    const done = await this.state.transition(tournamentId, S.LIVE, S.COMPLETED).catch(() => null); // only one caller moves it
    if (done) this.logger.log(`Tournament ${tournamentId} completed`);
    // Opens now if no result can still be disputed; otherwise the awards job
    // opens it once the last 10-minute window is over.
    if (done) await this.awards.openQuietly(tournamentId);
  }

  // ─── Standings ───────────────────────────────────────────────────────────
  async standings(id: string): Promise<{ tables: StandingTable[] }> {
    const t = await this.tournaments.findRaw().findById(oid(id)).lean<Tournament>().exec();
    if (!t || ![S.SCHEDULED, S.LIVE, S.COMPLETED].includes(t.status)) throw notFound('Tournament');
    const [matches, teams] = await Promise.all([this.matches.forTournament(t._id), this.teams.findActive(t._id)]);
    return { tables: tablesFor(matches, teams) };
  }

  // ─── Review: confirm / dispute / resolve ────────────────────────────────
  // Captain's-phone results: the other side's captain confirms (as the session
  // rule — not the team whose phone recorded it).
  async confirm(matchId: string, userId: string) {
    const { match, t } = await this.finished(matchId);
    if (match.resultStatus !== MATCH_RESULT_STATUS.PENDING_CONFIRMATION) throw bad('This result has nothing to confirm');
    this.assertInWindow(match);
    const user = oid(userId);
    const [one, two] = await this.sides(match);
    const recordedOn = await this.deviceOwnerTeam(match, [one, two]);
    const reviewers = [one, two].filter((team) => team && !(recordedOn && team._id.equals(recordedOn._id)));
    if (!reviewers.some((team) => team!.captain.equals(user))) throw forbidden("Only the other team's captain can confirm this result");
    const updated = await this.matches.findOneAndUpdate(
      { _id: match._id, resultStatus: MATCH_RESULT_STATUS.PENDING_CONFIRMATION },
      { resultStatus: MATCH_RESULT_STATUS.CONFIRMED, confirmedBy: user, confirmedAt: new Date() },
    );
    if (!updated) throw conflict('This result just changed — refresh and try again');
    await this.playerStats.syncQuietly(match._id as Types.ObjectId);
    await this.state.publish(t._id, 'match.updated');
    return { matchId, resultStatus: MATCH_RESULT_STATUS.CONFIRMED };
  }

  // Either captain, within the 10 minutes. Holds back the knockout match it feeds.
  async dispute(matchId: string, userId: string) {
    const { match, t } = await this.finished(matchId);
    if (match.walkover) throw bad('A walkover was decided by the organiser and can\'t be disputed');
    if (![MATCH_RESULT_STATUS.CONFIRMED, MATCH_RESULT_STATUS.PENDING_CONFIRMATION].includes(match.resultStatus!)) {
      throw bad('This result is already disputed');
    }
    this.assertInWindow(match);
    const user = oid(userId);
    const [one, two] = await this.sides(match);
    if (!one?.captain.equals(user) && !two?.captain.equals(user)) throw forbidden('Only the two captains can dispute a result');
    const updated = await this.matches.findOneAndUpdate(
      { _id: match._id, resultStatus: { $in: [MATCH_RESULT_STATUS.CONFIRMED, MATCH_RESULT_STATUS.PENDING_CONFIRMATION] } },
      { resultStatus: MATCH_RESULT_STATUS.DISPUTED },
    );
    if (!updated) throw conflict('This result just changed — refresh and try again');
    await this.playerStats.syncQuietly(match._id as Types.ObjectId); // voided until settled
    await this.state.publish(t._id, 'match.updated');
    if (!isKnockout(match.stage)) await this.state.publish(t._id, 'standings.updated');
    await this.announcer.announce(t, [{
      to: t.organizer,
      type: NOTIFICATION_TYPE.TOURNAMENT_ENTRY_UPDATE,
      title: `${t.name}: result disputed`,
      body: `${match.label} was disputed. Confirm or correct the score.`,
      key: `tournament-dispute:${match._id}`,
      email: { decision: 'A result was disputed', reasonLine: `${match.label} was disputed by a captain.`, nextLine: 'Confirm or correct the score in the app.' },
    }]);
    return { matchId, resultStatus: MATCH_RESULT_STATUS.DISPUTED };
  }

  // Organiser: confirm the result as it stands, or correct the score. Any
  // time after full time, even once the tournament is over.
  async resolve(
    tournamentId: string,
    matchId: string,
    organiserId: string,
    correction: { confirm?: boolean; teamOneScore?: number; teamTwoScore?: number; penaltyWinner?: Side; expectedScoreVersion?: number },
  ) {
    const { match, t, all } = await this.editable(tournamentId, matchId, organiserId);
    if (correction.confirm) {
      if (match.resultStatus === MATCH_RESULT_STATUS.CONFIRMED) return { matchId, resultStatus: MATCH_RESULT_STATUS.CONFIRMED };
      const updated = await this.matches
        .findRaw()
        .findOneAndUpdate(
          { _id: match._id, status: MATCH_STATUS.FINISHED, resultStatus: match.resultStatus },
          { $set: { resultStatus: MATCH_RESULT_STATUS.CONFIRMED, confirmedBy: oid(organiserId), confirmedAt: new Date() } },
          { new: true },
        )
        .lean<TournamentMatch>()
        .exec();
      if (!updated) throw conflict('This match just changed — refresh and try again');
      await this.afterResult(updated);
      return { matchId, resultStatus: MATCH_RESULT_STATUS.CONFIRMED, teamOneScore: updated.teamOneScore, teamTwoScore: updated.teamTwoScore };
    }

    const { teamOneScore, teamTwoScore } = correction;
    if (teamOneScore === undefined || teamTwoScore === undefined) throw bad('Send confirm: true, or both corrected scores');
    // Named scorers stay: the score can't drop below them (remove the goal instead).
    for (const side of SIDES) {
      const named = (match.goalScorers ?? []).filter((g) => g.team === side).length;
      if ((side === 'teamOne' ? teamOneScore : teamTwoScore) < named) {
        throw bad(`${side} has ${named} named scorer(s) — remove a goal instead of lowering the score`, 'SCORE_BELOW_SCORERS');
      }
    }
    const updated = await this.applyCorrection(t, all, match, organiserId, correction.expectedScoreVersion, {
      kind: TournamentCorrectionKind.SCORE,
      teamOneScore,
      teamTwoScore,
      penaltyWinner: correction.penaltyWinner,
      goalScorers: match.goalScorers ?? [],
    });
    return { matchId, resultStatus: MATCH_RESULT_STATUS.CONFIRMED, teamOneScore: updated.teamOneScore, teamTwoScore: updated.teamTwoScore, scoreVersion: updated.scoreVersion };
  }

  // ─── Goal corrections (organiser, after full time) ───────────────────────
  // A goal the referee missed: that side +1.
  async addGoal(
    tournamentId: string,
    matchId: string,
    organiserId: string,
    data: { team: Side; playerId?: string; assistedBy?: string; expectedScoreVersion: number; penaltyWinner?: Side },
  ) {
    const { match, t, all } = await this.editable(tournamentId, matchId, organiserId, true);
    const goal = data.playerId ? await this.checkedGoal(match, data.team, data.playerId, data.assistedBy ?? null) : null;
    if (!goal && data.assistedBy) throw bad('An assist needs a scorer');
    const eventId = randomUUID();
    const stamped = goal && { ...goal, eventId, recordedAt: new Date() };
    const updated = await this.applyCorrection(t, all, match, organiserId, data.expectedScoreVersion, {
      kind: TournamentCorrectionKind.GOAL_ADDED,
      eventId,
      ...this.scores(match, { [data.team]: +1 }),
      penaltyWinner: data.penaltyWinner,
      goalScorers: [...(match.goalScorers ?? []), ...(stamped ? [stamped] : [])],
      goalAfter: stamped,
      event: { push: this.logEntry(eventId, MATCH_EVENT_TYPE.GOAL, data.team, organiserId, { scorer: goal?.player, assistedBy: goal?.assistedBy }) },
    });
    return { eventId, ...this.corrected(updated) };
  }

  // Change a goal's scorer or assist, or move it to the other side (−1 / +1).
  async changeGoal(
    tournamentId: string,
    matchId: string,
    organiserId: string,
    eventId: string,
    data: { team?: Side; playerId?: string | null; assistedBy?: string | null; expectedScoreVersion: number; penaltyWinner?: Side },
  ) {
    const { match, t, all } = await this.editable(tournamentId, matchId, organiserId, true);
    const found = this.goalOf(match, eventId);
    const team = data.team ?? found.team;
    const moved = team !== found.team;
    // Left out: kept unless the goal moves sides (the old players didn't play for the new side).
    const playerId = data.playerId !== undefined ? data.playerId : moved ? null : (found.named?.player.toString() ?? null);
    const assistedBy = data.assistedBy !== undefined ? data.assistedBy : moved ? null : (found.named?.assistedBy?.toString() ?? null);
    if (!playerId && assistedBy) throw bad('An assist needs a scorer');
    const goal = playerId ? await this.checkedGoal(match, team, playerId, assistedBy) : null;
    const after = goal && { ...goal, eventId, ...(found.named?.recordedBy && { recordedBy: found.named.recordedBy }), recordedAt: found.named?.recordedAt ?? new Date() };
    const others = (match.goalScorers ?? []).filter((g) => g.eventId !== eventId);
    const updated = await this.applyCorrection(t, all, match, organiserId, data.expectedScoreVersion, {
      kind: TournamentCorrectionKind.GOAL_CHANGED,
      eventId,
      ...this.scores(match, moved ? { [found.team]: -1, [team]: +1 } : {}),
      penaltyWinner: data.penaltyWinner,
      // Keeps the goal's place in the order it was scored.
      goalScorers: found.named ? (match.goalScorers ?? []).flatMap((g) => (g.eventId === eventId ? (after ? [after] : []) : [g])) : [...others, ...(after ? [after] : [])],
      goalBefore: found.named,
      goalAfter: after,
      ...(found.logged && { event: { eventId, set: { team, scorer: goal?.player ?? null, assistedBy: goal?.assistedBy ?? null } } }),
    });
    return { eventId, ...this.corrected(updated) };
  }

  // A goal that shouldn't count: that side −1.
  async removeGoal(tournamentId: string, matchId: string, organiserId: string, eventId: string, data: { expectedScoreVersion: number; penaltyWinner?: Side }) {
    const { match, t, all } = await this.editable(tournamentId, matchId, organiserId, true);
    const found = this.goalOf(match, eventId);
    const updated = await this.applyCorrection(t, all, match, organiserId, data.expectedScoreVersion, {
      kind: TournamentCorrectionKind.GOAL_REMOVED,
      eventId,
      ...this.scores(match, { [found.team]: -1 }),
      penaltyWinner: data.penaltyWinner,
      goalScorers: (match.goalScorers ?? []).filter((g) => g.eventId !== eventId),
      goalBefore: found.named,
      goalAfter: null,
      // The log keeps the goal; an UNDO cancels it, as a live undo does.
      event: { push: this.logEntry(randomUUID(), MATCH_EVENT_TYPE.UNDO, found.team, organiserId, { undoes: eventId }) },
    });
    return { eventId, ...this.corrected(updated) };
  }

  // The one correction path. Works the new result out in memory, refuses it
  // if it would change a team in a match that has started, writes it in one
  // guarded update (finished, and the score version the organiser saw), then
  // carries it through: the bracket, stats, the podium and its awards, one
  // snapshot and the match stream.
  private async applyCorrection(
    t: Tournament,
    all: TournamentMatch[],
    match: TournamentMatch,
    organiserId: string,
    expectedScoreVersion: number | undefined,
    change: Correction,
  ): Promise<TournamentMatch> {
    const version = match.scoreVersion ?? 0;
    if (expectedScoreVersion !== undefined && expectedScoreVersion !== version) {
      throw conflict('The score changed since you loaded it — refresh and try again', 'SCORE_VERSION_STALE');
    }
    if (change.teamOneScore < 0 || change.teamTwoScore < 0) throw bad('A score can\'t go below 0');
    // A drawn knockout that stays drawn keeps its shoot-out winner unless a new one is sent.
    const draw = change.teamOneScore === change.teamTwoScore;
    const wasDraw = match.teamOneScore === match.teamTwoScore;
    const result = outcome(match.stage, change.teamOneScore, change.teamTwoScore, change.penaltyWinner ?? (draw && wasDraw ? match.penaltyWinner : undefined));
    const winner = result.winnerSide ? (match[result.winnerSide] ?? null) : null;
    const next: TournamentMatch = {
      ...match,
      teamOneScore: change.teamOneScore,
      teamTwoScore: change.teamTwoScore,
      winner: winner ?? undefined,
      decidedBy: result.decidedBy,
      penaltyWinner: result.penaltyWinner,
      resultStatus: MATCH_RESULT_STATUS.CONFIRMED,
    };
    this.assertNothingStarted(all, match, next);

    const now = new Date();
    const summary = (m: TournamentMatch, goal?: TournamentGoalScorer | null) => ({ teamOneScore: m.teamOneScore, teamTwoScore: m.teamTwoScore, winner: m.winner ?? null, ...(goal !== undefined && { goal }) });
    const entry: TournamentCorrection = { kind: change.kind, ...(change.eventId && { eventId: change.eventId }), before: summary(match, change.goalBefore), after: summary(next, change.goalAfter), by: oid(organiserId), at: now };
    const event = change.event;
    const update: UpdateQuery<TournamentMatch> = {
      $set: {
        teamOneScore: next.teamOneScore,
        teamTwoScore: next.teamTwoScore,
        winner,
        decidedBy: next.decidedBy,
        penaltyWinner: next.penaltyWinner ?? null,
        goalScorers: change.goalScorers,
        resultStatus: MATCH_RESULT_STATUS.CONFIRMED,
        confirmedBy: oid(organiserId),
        confirmedAt: now,
        ...(event && 'set' in event && Object.fromEntries(Object.entries(event.set).map(([k, v]) => [`events.$[goal].${k}`, v]))),
      },
      $inc: { scoreVersion: 1 },
      $push: { corrections: entry, ...(event && 'push' in event && { events: event.push }) },
    };
    const updated = await this.matches
      .findRaw()
      .findOneAndUpdate(
        // Old matches have no scoreVersion: 0 matches a missing one too.
        { _id: match._id, status: MATCH_STATUS.FINISHED, scoreVersion: version === 0 ? { $in: [0, null] } : version },
        update,
        { new: true, ...(event && 'set' in event && { arrayFilters: [{ 'goal.eventId': event.eventId, 'goal.type': MATCH_EVENT_TYPE.GOAL }] }) },
      )
      .lean<TournamentMatch>()
      .exec();
    if (!updated) throw conflict('The score changed since you loaded it — refresh and try again', 'SCORE_VERSION_STALE');

    const index = all.findIndex((m) => m._id.equals(updated._id as Types.ObjectId));
    if (index >= 0) all[index] = updated;
    await this.carryThrough(t, updated, all, true);
    await this.playerStats.syncMatch(updated).catch((error: Error) => this.logger.error(`Stats for corrected match ${updated._id} failed; the repair job will retry: ${error.message}`));
    // The podium and its awards were fixed when voting opened: work them out again.
    if (t.status === S.COMPLETED) {
      await this.awards.refreshPodium(t, all).catch((error: Error) => this.logger.error(`Podium refresh for ${t._id} failed: ${error.message}`));
    }
    await this.state.publish(t, 'result.corrected', { matches: all });
    await this.matchEvents.emit({
      type: 'result_corrected',
      matchId: updated._id.toString(),
      tournamentId: t._id.toString(),
      teamOneScore: updated.teamOneScore,
      teamTwoScore: updated.teamTwoScore,
      scoreVersion: updated.scoreVersion ?? 0,
      winner: updated.winner?.toString() ?? null,
      decidedBy: updated.decidedBy!,
      ...(updated.penaltyWinner && { penaltyWinner: updated.penaltyWinner }),
    });
    // A disputed result just settled may have been the last one.
    if (t.status === S.LIVE) await this.completeIfDone(t._id, all);
    return updated;
  }

  // Before writing: would the correction change a team already placed in a
  // match that has started? Knockout: who goes on. Group: a place that feeds
  // the knockout (only once the group is complete; until then nothing is placed).
  private assertNothingStarted(all: TournamentMatch[], before: TournamentMatch, after: TournamentMatch) {
    const started = (m: TournamentMatch) => m.status !== MATCH_STATUS.SCHEDULED;
    if (isKnockout(before.stage)) {
      if (String(before.winner ?? '') === String(after.winner ?? '')) return;
      const next = dependentsIn(all, before).find(started);
      if (next) throw conflict(`${next.label} has already started — this result can't change who went through`, 'NEXT_MATCH_STARTED');
      return;
    }
    if (!before.groupKey) return;
    const group = all.filter((m) => m.groupKey === before.groupKey);
    const corrected = group.map((m) => (m._id.equals(before._id as Types.ObjectId) ? after : m));
    if (!corrected.every(isCounted)) return;
    const was = group.every(isCounted) ? tableFor(group) : [];
    const now = tableFor(corrected);
    for (const next of all.filter((m) => isKnockout(m.stage) && started(m))) {
      for (const side of SIDES) {
        const from = next[`${side}From`];
        if (from?.groupKey !== before.groupKey || !from.place) continue;
        if (was[from.place - 1]?.teamId !== now[from.place - 1]?.teamId) {
          throw conflict(`${next.label} has already started — this result would change who went through`, 'NEXT_MATCH_STARTED');
        }
      }
    }
  }

  // The match, its tournament and all the tournament's matches: two reads, in
  // parallel. Organiser only; finished; `goals`: not a walkover (no goals).
  private async editable(tournamentId: string, matchId: string, organiserId: string, goals = false) {
    const id = oid(tournamentId);
    const [t, all] = await Promise.all([this.tournaments.findRaw().findById(id).lean<Tournament>().exec(), this.matches.forTournament(id)]);
    if (!t) throw notFound('Tournament');
    const match = all.find((m) => m._id.equals(oid(matchId)));
    if (!match) throw notFound('Match');
    if (!t.organizer.equals(oid(organiserId))) throw forbidden('Only the organiser can correct a result');
    if (match.status !== MATCH_STATUS.FINISHED) throw bad('This match hasn\'t finished');
    if (goals && match.walkover) throw bad('A walkover has no goals to edit — correct the score instead', 'WALKOVER');
    return { t, all, match };
  }

  // The scorer and assister played for that side (the team sheet, else who
  // the match's stats counted, else the squad), and aren't the same person.
  private async checkedGoal(match: TournamentMatch, team: Side, playerId: string, assistedBy: string | null): Promise<TournamentGoalScorer> {
    const played = new Set((await this.playerStats.appearances(match))[team]);
    if (!played.has(oid(playerId).toString())) throw bad(`That player didn't play for ${team}`, 'NOT_IN_MATCH');
    if (assistedBy && (assistedBy === playerId || !played.has(oid(assistedBy).toString()))) {
      throw bad('The assist must come from a teammate of the scorer', 'NOT_IN_MATCH');
    }
    return { player: oid(playerId), team, ...(assistedBy && { assistedBy: oid(assistedBy) }) };
  }

  // A goal by its eventId: a named scorer, or a goal logged without one
  // (and not undone). Either can be changed or removed.
  private goalOf(match: TournamentMatch, eventId: string): { team: Side; named: TournamentGoalScorer | null; logged: boolean } {
    const named = (match.goalScorers ?? []).find((g) => g.eventId === eventId) ?? null;
    const events = match.events ?? [];
    const undone = events.some((e) => e.type === MATCH_EVENT_TYPE.UNDO && e.undoes === eventId);
    const logged = !undone ? events.find((e) => e.type === MATCH_EVENT_TYPE.GOAL && e.eventId === eventId) : undefined;
    if (!named && !logged) throw notFound('Goal');
    return { team: named?.team ?? logged!.team, named, logged: !!logged };
  }

  private scores(match: TournamentMatch, delta: Partial<Record<Side, number>>) {
    return { teamOneScore: (match.teamOneScore ?? 0) + (delta.teamOne ?? 0), teamTwoScore: (match.teamTwoScore ?? 0) + (delta.teamTwo ?? 0) };
  }

  private logEntry(eventId: string, type: MATCH_EVENT_TYPE, team: Side, organiserId: string, extra: Record<string, unknown>) {
    const clean = Object.fromEntries(Object.entries(extra).filter(([, v]) => v !== undefined));
    return { eventId, type, team, ...clean, recordedByUser: oid(organiserId), referee: null, at: new Date() };
  }

  private corrected(m: TournamentMatch) {
    return {
      matchId: m._id.toString(),
      teamOneScore: m.teamOneScore,
      teamTwoScore: m.teamTwoScore,
      winner: m.winner?.toString() ?? null,
      decidedBy: m.decidedBy,
      penaltyWinner: m.penaltyWinner ?? null,
      scoreVersion: m.scoreVersion ?? 0,
      resultStatus: m.resultStatus,
    };
  }

  @Cron(CronExpression.EVERY_MINUTE, { name: 'tournament-result-reviews' })
  async confirmExpiredReviews(now = new Date()): Promise<void> {
    try {
      for (const tournamentId of await this.matches.confirmExpiredReviews(now)) {
        await this.state.publish(tournamentId, 'match.updated');
      }
    } catch (error) {
      this.logger.error(`Confirming expired reviews failed: ${(error as Error).message}`);
    }
  }

  // ─── Organiser tools ─────────────────────────────────────────────────────
  // A team didn't turn up: 3–0 to the other, 10 minutes after kick-off time.
  async walkover(tournamentId: string, matchId: string, organiserId: string, winnerSide: 'teamOne' | 'teamTwo', now = new Date()) {
    const t = await this.ownedLive(tournamentId, organiserId);
    const match = await this.matches.findOne({ _id: oid(matchId), tournament: t._id });
    if (!match) throw notFound('Match');
    if (match.status !== MATCH_STATUS.SCHEDULED) throw bad('Only a match that hasn\'t started can be a walkover');
    if (!match.teamOne || !match.teamTwo) throw bad("Both teams aren't known yet");
    if (now.getTime() < new Date(match.slotStart).getTime() + WALKOVER_AFTER_MS) {
      throw bad('A walkover can be given 10 minutes after kick-off time', 'TOO_EARLY');
    }
    const updated = await this.matches.findOneAndUpdate(
      { _id: match._id, status: MATCH_STATUS.SCHEDULED },
      {
        status: MATCH_STATUS.FINISHED,
        teamOneScore: winnerSide === 'teamOne' ? WALKOVER_SCORE : 0,
        teamTwoScore: winnerSide === 'teamTwo' ? WALKOVER_SCORE : 0,
        winner: match[winnerSide],
        decidedBy: MATCH_DECIDED_BY.NORMAL_TIME,
        walkover: true,
        resultStatus: MATCH_RESULT_STATUS.CONFIRMED,
        confirmedBy: t.organizer,
        confirmedAt: now,
        endedAt: now,
      },
    );
    if (!updated) throw conflict('This match just changed — refresh and try again');
    await this.state.transition(t._id, S.SCHEDULED, S.LIVE).catch(() => null);
    await this.afterResult(updated);
    return { matchId, walkover: true, winner: updated.winner?.toString() ?? null };
  }

  // A match overran: push it (if not started) and every later match on that
  // pitch that day back by `delayMin`.
  async rescheduleFrom(tournamentId: string, matchId: string, organiserId: string, delayMin: number) {
    const t = await this.ownedLive(tournamentId, organiserId);
    const from = await this.matches.findOne({ _id: oid(matchId), tournament: t._id });
    if (!from) throw notFound('Match');
    if (from.status === MATCH_STATUS.FINISHED) throw bad('That match has finished — pick the next one');
    // The pitch's own day (its hours can differ from the tournament's day).
    const within = (d: { startsAt: Date; endsAt: Date }) => new Date(d.startsAt) <= new Date(from.slotStart) && new Date(from.slotStart) < new Date(d.endsAt);
    const booking = t.pitches.find((p) => p._id.equals(from.bookingId));
    const day = (booking?.days ?? []).find((d) => d.status === TournamentPitchDayStatus.APPROVED && within(d)) ?? t.days.find(within);
    if (!day) throw bad("That match isn't on a tournament day");
    const all = await this.matches.forTournament(t._id);
    const moving = all.filter(
      (m) =>
        m.bookingId.equals(from.bookingId) &&
        m.status === MATCH_STATUS.SCHEDULED &&
        new Date(m.slotStart) >= new Date(from.slotStart) &&
        new Date(m.slotStart) < new Date(day.endsAt),
    );
    if (!moving.length) throw bad('Nothing left to move on that pitch today');
    const shift = delayMin * 60_000;
    const latestEnd = new Date(day.endsAt).getTime() + OVERRUN_ALLOWANCE_MS;
    const moved = new Map(moving.map((m) => [m._id.toString(), { start: new Date(new Date(m.slotStart).getTime() + shift), end: new Date(new Date(m.slotEnd).getTime() + shift) }]));
    const timeOf = (m: TournamentMatch) => moved.get(m._id.toString()) ?? { start: new Date(m.slotStart), end: new Date(m.slotEnd) };

    for (const m of moving) {
      const { end } = timeOf(m);
      if (end.getTime() > latestEnd) throw conflict(`${m.label} would end more than an hour after the day's finish time`, 'RESCHEDULE_TOO_LATE');
    }
    // Nothing may start before a match feeding it ends (other pitches included).
    for (const m of all) {
      for (const source of [m.teamOneFrom, m.teamTwoFrom]) {
        const feeder = source?.match ? all.find((x) => x._id.equals(source.match!)) : null;
        if (feeder && timeOf(feeder).end.getTime() + t.changeoverMin * 60_000 > timeOf(m).start.getTime()) {
          throw conflict(`${m.label} would start before ${feeder.label} ends — move that pitch too`, 'RESCHEDULE_CLASH');
        }
      }
    }

    await this.matches.findRaw().bulkWrite(
      moving.map((m) => ({
        updateOne: {
          filter: { _id: m._id, status: MATCH_STATUS.SCHEDULED },
          update: {
            $set: { slotStart: timeOf(m).start, slotEnd: timeOf(m).end },
            // Sheets locked at the old deadline open again if the new one is still ahead.
            ...(lineupDueAt(timeOf(m).start) > new Date() && { $unset: { 'lineups.teamOne.lockedAt': '', 'lineups.teamTwo.lockedAt': '' } }),
          },
        },
      })),
    );
    await this.state.publish(t._id, 'schedule.shifted');
    await this.announceShift(t, moving, timeOf);
    return { moved: moving.map((m) => ({ matchId: m._id.toString(), label: m.label, slotStart: timeOf(m).start.toISOString(), slotEnd: timeOf(m).end.toISOString() })) };
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────
  private async announceShift(t: Tournament, moving: TournamentMatch[], timeOf: (m: TournamentMatch) => { start: Date }) {
    const teamIds = moving.flatMap((m) => [m.teamOne, m.teamTwo]).filter((x): x is Types.ObjectId => !!x);
    const teams = (await this.teams.findActive(t._id)).filter((team) => teamIds.some((id) => id.equals(team._id)));
    const items = teams.flatMap((team) => {
      const m = moving.find((x) => x.teamOne?.equals(team._id) || x.teamTwo?.equals(team._id))!;
      const line = `${m.label} now starts ${slotLabel(timeOf(m).start)}.`;
      return team.players.map((player) => ({
        to: player,
        type: NOTIFICATION_TYPE.TOURNAMENT_SCHEDULE,
        title: `${t.name}: kick-off moved`,
        body: line,
        key: `tournament-shift:${m._id}:${timeOf(m).start.getTime()}:${player}`,
        email: { decision: 'Kick-off moved', reasonLine: line, nextLine: 'See the updated fixtures in the app.' },
      }));
    });
    await this.announcer.announce(t, items);
  }

  private async finished(matchId: string): Promise<{ match: TournamentMatch; t: Tournament }> {
    const match = await this.matches.findOne({ _id: oid(matchId) });
    if (!match) throw notFound('Match');
    if (match.status !== MATCH_STATUS.FINISHED) throw bad('This match hasn\'t finished');
    const t = await this.tournaments.findRaw().findById(match.tournament).lean<Tournament>().exec();
    if (!t) throw notFound('Tournament');
    return { match, t };
  }

  private assertInWindow(match: TournamentMatch, now = new Date()) {
    if (!match.reviewUntil || now > new Date(match.reviewUntil)) throw bad('The 10 minutes to confirm or dispute this result are over', 'REVIEW_CLOSED');
  }

  private async sides(match: TournamentMatch): Promise<[Team | null, Team | null]> {
    const [one, two] = await Promise.all([
      match.teamOne ? this.teams.findById(match.teamOne) : null,
      match.teamTwo ? this.teams.findById(match.teamTwo) : null,
    ]);
    return [one, two];
  }

  // The team whose captain's phone the referee recorded on (null: the
  // organiser's phone or the referee's own) — the session review rule.
  private async deviceOwnerTeam(match: TournamentMatch, teams: Array<Team | null>): Promise<Team | null> {
    const referee = match.referee ? await this.referees.findOne({ _id: match.referee }) : null;
    const owner = referee?.deviceOwner;
    if (!owner) return null;
    return teams.find((team) => team?.captain.equals(owner)) ?? null;
  }

  private async ownedLive(tournamentId: string, organiserId: string): Promise<Tournament> {
    const t = await this.tournaments.findRaw().findById(oid(tournamentId)).lean<Tournament>().exec();
    if (!t) throw notFound('Tournament');
    if (!t.organizer.equals(oid(organiserId))) throw forbidden('Only the organiser can do this');
    if (![S.SCHEDULED, S.LIVE].includes(t.status)) throw bad(`Not while the tournament is ${t.status}`);
    return t;
  }
}
