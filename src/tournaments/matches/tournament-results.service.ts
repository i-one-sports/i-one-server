import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Types } from 'mongoose';
import {
  CustomHttpException,
  FEEDER_RESULT,
  MATCH_DECIDED_BY,
  MATCH_RESULT_STATUS,
  MATCH_STATUS,
  Team,
  Tournament,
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
  ) {}

  // ─── After a result ─────────────────────────────────────────────────────
  // Safe to run again (every step only fills what isn't filled yet).
  async afterResult(match: TournamentMatch): Promise<void> {
    const t = await this.tournaments.findRaw().findById(match.tournament).lean<Tournament>().exec();
    if (!t) return;
    // Player stats follow the result (counted, corrected or voided).
    await this.playerStats.syncQuietly(match._id as Types.ObjectId);
    let bracketMoved = false;
    if (isCounted(match) && isKnockout(match.stage)) bracketMoved = await this.advance(match);
    if (match.groupKey && isCounted(match)) bracketMoved = (await this.fillFromGroup(t, match.groupKey)) || bracketMoved;
    await this.state.publish(t._id, 'match.updated');
    if (!isKnockout(match.stage)) await this.state.publish(t._id, 'standings.updated');
    if (bracketMoved) await this.state.publish(t._id, 'bracket.updated');
    await this.completeIfDone(t._id);
  }

  // Winner (and, for third place, loser) into the matches it feeds.
  private async advance(match: TournamentMatch, allowChange = false): Promise<boolean> {
    if (!match.winner || !match.teamOne || !match.teamTwo) return false;
    const loser = match.winner.equals(match.teamOne) ? match.teamTwo : match.teamOne;
    let moved = false;
    for (const next of await this.matches.dependents(match._id as Types.ObjectId)) {
      for (const side of ['teamOne', 'teamTwo'] as const) {
        const from = side === 'teamOne' ? next.teamOneFrom : next.teamTwoFrom;
        if (!from?.match?.equals(match._id as Types.ObjectId)) continue;
        const team = from.result === FEEDER_RESULT.LOSER ? loser : match.winner;
        const current = next[side];
        if (current?.equals(team)) continue;
        if (current && !allowChange) continue;
        if (next.status !== MATCH_STATUS.SCHEDULED) {
          throw conflict(`${next.label} has already started — it can't change teams now`, 'NEXT_MATCH_STARTED');
        }
        if (await this.matches.fillSide(next._id as Types.ObjectId, side, team)) moved = true;
      }
    }
    return moved;
  }

  // A group's places into the knockout, once all its matches count.
  private async fillFromGroup(t: Tournament, groupKey: string): Promise<boolean> {
    const all = await this.matches.forTournament(t._id);
    const group = all.filter((m) => m.groupKey === groupKey);
    if (!group.every(isCounted)) return false;
    const table = tableFor(group);
    let moved = false;
    for (const next of all.filter((m) => isKnockout(m.stage) && m.status === MATCH_STATUS.SCHEDULED)) {
      for (const side of ['teamOne', 'teamTwo'] as const) {
        const from = side === 'teamOne' ? next.teamOneFrom : next.teamTwoFrom;
        if (from?.groupKey !== groupKey || next[side] || !from.place) continue;
        const row = table[from.place - 1];
        if (row && (await this.matches.fillSide(next._id as Types.ObjectId, side, new Types.ObjectId(row.teamId)))) moved = true;
      }
    }
    return moved;
  }

  private async completeIfDone(tournamentId: Types.ObjectId): Promise<void> {
    const all = await this.matches.forTournament(tournamentId);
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

  // Organiser: confirm the result as it stands, or correct the score.
  async resolve(tournamentId: string, matchId: string, organiserId: string, correction: { confirm?: boolean; teamOneScore?: number; teamTwoScore?: number; penaltyWinner?: 'teamOne' | 'teamTwo' }) {
    const { match, t } = await this.finished(matchId);
    if (!t._id.equals(oid(tournamentId))) throw notFound('Match');
    if (!t.organizer.equals(oid(organiserId))) throw forbidden('Only the organiser can settle a result');
    if (match.resultStatus === MATCH_RESULT_STATUS.CONFIRMED && correction.confirm) return { matchId, resultStatus: MATCH_RESULT_STATUS.CONFIRMED };

    const set: Partial<TournamentMatch> = { resultStatus: MATCH_RESULT_STATUS.CONFIRMED, confirmedBy: oid(organiserId), confirmedAt: new Date() };
    let changed = false;
    if (!correction.confirm) {
      if (correction.teamOneScore === undefined || correction.teamTwoScore === undefined) throw bad('Send confirm: true, or both corrected scores');
      const result = outcome(match.stage, correction.teamOneScore, correction.teamTwoScore, correction.penaltyWinner);
      const winner = result.winnerSide ? match[result.winnerSide] : null;
      changed = String(winner ?? '') !== String(match.winner ?? '');
      Object.assign(set, {
        teamOneScore: correction.teamOneScore,
        teamTwoScore: correction.teamTwoScore,
        winner,
        decidedBy: result.decidedBy,
        penaltyWinner: result.penaltyWinner,
      });
    }
    // Who goes through may change: check the next matches haven't started before writing.
    if (changed && isKnockout(match.stage)) {
      const started = (await this.matches.dependents(match._id as Types.ObjectId)).find((n) => n.status !== MATCH_STATUS.SCHEDULED);
      if (started) throw conflict(`${started.label} has already started — this result can't change who went through`, 'NEXT_MATCH_STARTED');
    }
    const updated = await this.matches.findOneAndUpdate({ _id: match._id, status: MATCH_STATUS.FINISHED }, set);
    if (!updated) throw conflict('This match just changed — refresh and try again');
    if (isKnockout(match.stage)) await this.advance(updated, true);
    await this.afterResult(updated);
    return { matchId, resultStatus: MATCH_RESULT_STATUS.CONFIRMED, teamOneScore: updated.teamOneScore, teamTwoScore: updated.teamTwoScore };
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
