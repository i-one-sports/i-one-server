import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Types } from 'mongoose';
import {
  CustomHttpException,
  MATCH_EVENT_TYPE,
  MATCH_RESULT_STATUS,
  MATCH_STATUS,
  REFEREE_MODE,
  REFEREE_STATUS,
  SubstitutionKind,
  SubstitutionReason,
  Team,
  Tournament,
  TournamentMatch,
  TournamentReferee,
  TournamentStatus,
  TournamentSubstitution,
} from '@app/common';
import { TeamRepository } from '../teams.repository';
import { TournamentRepository } from '../tournaments.repository';
import { TournamentStateService } from '../tournament-state.service';
import { TournamentMatchRepository } from '../fixtures/tournament-match.repository';
import { TournamentRefereeRepository } from '../referees/tournament-referee.repository';
import { actsAs } from '../referees/tournament-referees.service';
import { TournamentMatchEventService } from './tournament-match-event.service';
import { TournamentLineupsService } from '../lineups/tournament-lineups.service';
import { appeared, onPitch, subProblem, swapped, swapProblem } from '../lineups/substitutions';
import { outcome, REVIEW_WINDOW_MS, TournamentResultsService } from './tournament-results.service';

const S = TournamentStatus;
type TeamSide = 'teamOne' | 'teamTwo';
// A referee's substitution or no-show swap, as sent by the app.
type SubChange = { eventId: string; team: TeamSide; off: string; on: string; reason?: SubstitutionReason };

const bad = (message: string, code?: string) => new CustomHttpException(message, HttpStatus.BAD_REQUEST, code ? { code } : undefined);
const oid = (id: string | Types.ObjectId) => {
  if (!Types.ObjectId.isValid(id)) throw bad('Invalid id');
  return new Types.ObjectId(id.toString());
};

interface Officiating {
  match: TournamentMatch;
  t: Tournament;
  referee: TournamentReferee | null;
  // false when the organiser is recording in the referee's place.
  asReferee: boolean;
}

// Recording a tournament match — the session recording rules
// (src/matches/matches.service.ts), on tournament matches:
//   - one `eventId` per tap: a retry returns the current match, never applied twice;
//   - `expectedScoreVersion`: a phone that missed a change gets 409 with the
//     current score instead of overwriting it;
//   - every change is one conditional update (live, version, event not seen)
//     with the score and the event log together; undo takes back the latest
//     goal and its scorer.
// Who records: the match's referee (own login, or the phone owner's for a
// guest on someone's phone), or the organiser taking over if not playing.
@Injectable()
export class TournamentRecordingService {
  private readonly logger = new Logger(TournamentRecordingService.name);

  constructor(
    private readonly matches: TournamentMatchRepository,
    private readonly referees: TournamentRefereeRepository,
    private readonly teams: TeamRepository,
    private readonly tournaments: TournamentRepository,
    private readonly state: TournamentStateService,
    private readonly events: TournamentMatchEventService,
    private readonly results: TournamentResultsService,
    private readonly lineups: TournamentLineupsService,
  ) {}

  // Safe to repeat: a match already live is returned as it is.
  async start(matchId: string, userId: string) {
    const { match, t, referee, asReferee } = await this.officiate(matchId, userId);
    if (match.status === MATCH_STATUS.FINISHED) throw bad('Match has already finished');
    if (match.status === MATCH_STATUS.SCHEDULED) {
      if (![S.SCHEDULED, S.LIVE].includes(t.status)) throw bad(`Matches can't start while the tournament is ${t.status}`);
      if (!match.teamOne || !match.teamTwo) throw bad("Both teams aren't known yet", 'TEAMS_NOT_DECIDED');
      await this.assertFeedersSettled(match);
      if (referee && asReferee) await this.assertEligible(referee, match);
      // Kicking off early locks both team sheets (filling a missing one).
      await this.lineups.lockMatch(t, match);

      const started = await this.matches.findOneAndUpdate(
        { _id: match._id, status: MATCH_STATUS.SCHEDULED },
        { status: MATCH_STATUS.LIVE, startedAt: new Date() },
      );
      if (started) {
        // The first match of the tournament makes it LIVE (one caller wins).
        await this.state.transition(t._id, S.SCHEDULED, S.LIVE).catch(() => null);
        const teams = await this.teamNames(started);
        await this.events.emit({
          type: 'match_started',
          matchId: started._id.toString(),
          tournamentId: t._id.toString(),
          label: started.label,
          teamOne: teams.one,
          teamTwo: teams.two,
          referee: started.referee ? started.referee.toString() : null,
          startedAt: started.startedAt,
        });
        await this.state.publish(t._id, 'match.updated');
      }
    }
    return this.detail(match._id as Types.ObjectId);
  }

  async goal(matchId: string, userId: string, data: { team: TeamSide; playerId?: string; assistedBy?: string; eventId: string; expectedScoreVersion: number }) {
    const { match, referee } = await this.officiate(matchId, userId);
    // A retry of a goal that already landed is fine even after full time.
    if (this.hasEvent(match, data.eventId)) return this.detail(match._id as Types.ObjectId);
    this.assertLive(match);
    if (data.playerId) {
      const players = await this.playersOf(match);
      if (!players[data.team].has(data.playerId)) throw bad(`That player isn't on ${data.team}`);
      if (data.assistedBy && (data.assistedBy === data.playerId || !players[data.team].has(data.assistedBy))) {
        throw bad('The assist must come from a teammate of the scorer');
      }
    } else if (data.assistedBy) {
      throw bad('An assist needs a scorer');
    }
    this.assertScoreVersion(match, data.expectedScoreVersion);

    const field = data.team === 'teamOne' ? 'teamOneScore' : 'teamTwoScore';
    const scorer = data.playerId ? oid(data.playerId) : undefined;
    const assistedBy = data.assistedBy ? oid(data.assistedBy) : undefined;
    const updated = await this.matches.findOneAndUpdate(
      { _id: match._id, status: MATCH_STATUS.LIVE, scoreVersion: match.scoreVersion ?? 0, 'events.eventId': { $ne: data.eventId } },
      {
        $inc: { [field]: 1, scoreVersion: 1 },
        $push: {
          events: this.event(data.eventId, MATCH_EVENT_TYPE.GOAL, data.team, userId, referee, { scorer, assistedBy }),
          ...(scorer && {
            goalScorers: {
              player: scorer,
              team: data.team,
              ...(assistedBy && { assistedBy }),
              eventId: data.eventId,
              ...(referee && { recordedBy: referee._id }),
              recordedAt: new Date(),
            },
          }),
        },
      },
    );
    return this.afterScoreChange(match, data.eventId, updated, scorer ? { player: data.playerId!, team: data.team } : undefined);
  }

  // Undo the latest goal for `team`, and its scorer.
  async undo(matchId: string, userId: string, team: TeamSide, change: { eventId: string; expectedScoreVersion: number }) {
    const { match, referee } = await this.officiate(matchId, userId);
    if (this.hasEvent(match, change.eventId)) return this.detail(match._id as Types.ObjectId);
    this.assertLive(match);
    this.assertScoreVersion(match, change.expectedScoreVersion);
    const field = team === 'teamOne' ? 'teamOneScore' : 'teamTwoScore';
    if (!match[field]) throw bad('There is no goal to undo for that team');

    const events = match.events ?? [];
    const undone = new Set(events.filter((e) => e.type === MATCH_EVENT_TYPE.UNDO).map((e) => e.undoes));
    const target = [...events].reverse().find((e) => e.type === MATCH_EVENT_TYPE.GOAL && e.team === team && !undone.has(e.eventId));
    const updated = await this.matches.findOneAndUpdate(
      { _id: match._id, status: MATCH_STATUS.LIVE, scoreVersion: match.scoreVersion ?? 0, 'events.eventId': { $ne: change.eventId }, [field]: { $gt: 0 } },
      {
        $inc: { [field]: -1, scoreVersion: 1 },
        $push: { events: this.event(change.eventId, MATCH_EVENT_TYPE.UNDO, team, userId, referee, { undoes: target?.eventId ?? null }) },
        ...(target && { $pull: { goalScorers: { eventId: target.eventId } } }),
      },
    );
    return this.afterScoreChange(match, change.eventId, updated);
  }

  // Full time. Knockout draw → penaltyWinner; group/league draw stands.
  async end(matchId: string, userId: string, expectedScoreVersion: number, penaltyWinner?: TeamSide) {
    const { match, t, referee, asReferee } = await this.officiate(matchId, userId);
    if (match.status === MATCH_STATUS.FINISHED) return this.alreadyEnded(match, expectedScoreVersion);
    this.assertLive(match);
    this.assertScoreVersion(match, expectedScoreVersion);

    const result = outcome(match.stage, match.teamOneScore, match.teamTwoScore, penaltyWinner);
    const endedAt = new Date();
    // As sessions: a referee on their own phone (or the organiser) is final;
    // a guest on a captain's phone needs the other side to confirm.
    const resultStatus = asReferee && referee?.mode === REFEREE_MODE.CAPTAIN_DEVICE && !referee.deviceOwner?.equals(t.organizer)
      ? MATCH_RESULT_STATUS.PENDING_CONFIRMATION
      : MATCH_RESULT_STATUS.CONFIRMED;
    const finished = await this.matches.findOneAndUpdate(
      { _id: match._id, status: MATCH_STATUS.LIVE, scoreVersion: match.scoreVersion ?? 0, referee: match.referee ?? null },
      {
        status: MATCH_STATUS.FINISHED,
        endedAt,
        winner: result.winnerSide ? match[result.winnerSide] : null,
        decidedBy: result.decidedBy,
        ...(result.penaltyWinner && { penaltyWinner: result.penaltyWinner }),
        resultStatus,
        reviewUntil: new Date(endedAt.getTime() + REVIEW_WINDOW_MS),
      },
    );
    if (!finished) {
      const now = await this.matches.findOne({ _id: match._id });
      if (now?.status === MATCH_STATUS.FINISHED) return this.alreadyEnded(now, expectedScoreVersion);
      throw new CustomHttpException('The score or referee changed while ending — refresh and try again', HttpStatus.CONFLICT);
    }

    const teams = await this.teamNames(finished);
    await this.events.emit({
      type: 'match_finished',
      matchId: finished._id.toString(),
      tournamentId: t._id.toString(),
      label: finished.label,
      teamOne: teams.one,
      teamTwo: teams.two,
      teamOneScore: finished.teamOneScore,
      teamTwoScore: finished.teamTwoScore,
      scoreVersion: finished.scoreVersion ?? 0,
      winner: finished.winner ? finished.winner.toString() : null,
      decidedBy: finished.decidedBy!,
      ...(finished.penaltyWinner && { penaltyWinner: finished.penaltyWinner }),
      resultStatus: finished.resultStatus!,
    });
    await this.results.afterResult(finished).catch((error: Error) => this.logger.error(`After full time of ${finished._id} failed: ${error.message}`));
    return this.detail(finished._id as Types.ObjectId);
  }

  // ─── Substitutions (rolling) and no-show swaps ───────────────────────────
  // During the match: one player off, one on (from this sheet), any number of
  // times; a player who went off can come back on.
  async substitute(matchId: string, userId: string, data: SubChange) {
    const { match, referee } = await this.officiate(matchId, userId);
    if (this.hasSub(match, data.eventId)) return this.detail(match._id as Types.ObjectId);
    if (match.status !== MATCH_STATUS.LIVE) throw bad('Substitutions are recorded while the match is live', 'MATCH_NOT_LIVE');
    const sheet = this.lockedSheet(match, data.team);
    const [off, on] = [oid(data.off), oid(data.on)];
    const problem = subProblem(sheet, data.team, match.substitutions ?? [], off, on);
    if (problem) throw bad(problem.message, problem.code);
    const change = this.substitution(data, SubstitutionKind.SUB, off, on, userId, referee);
    const n = (match.substitutions ?? []).length;
    const updated = await this.matches.findOneAndUpdate(
      { _id: match._id, status: MATCH_STATUS.LIVE, 'substitutions.eventId': { $ne: data.eventId }, [`substitutions.${n}`]: { $exists: false } },
      { $push: { substitutions: change } },
    );
    return this.afterSubChange(match, data.eventId, updated, change, MATCH_STATUS.LIVE);
  }

  // Before kick-off, once the sheet is locked: a starter who hasn't turned up
  // goes to the bench and one of the sheet's subs starts instead.
  async swap(matchId: string, userId: string, data: SubChange) {
    const { match, referee } = await this.officiate(matchId, userId);
    if (this.hasSub(match, data.eventId)) return this.detail(match._id as Types.ObjectId);
    if (match.status !== MATCH_STATUS.SCHEDULED) throw bad('Swaps are only before kick-off — record a substitution instead', 'MATCH_STARTED');
    const sheet = match.lineups?.[data.team];
    if (!sheet?.lockedAt) {
      throw new CustomHttpException('The team sheet locks 30 minutes before kick-off; until then the captain changes it', HttpStatus.CONFLICT, { code: 'LINEUP_NOT_LOCKED' });
    }
    const [off, on] = [oid(data.off), oid(data.on)];
    const problem = swapProblem(sheet, off, on);
    if (problem) throw bad(problem.message, problem.code);
    const next = swapped(sheet, off, on);
    const change = this.substitution(data, SubstitutionKind.SWAP, off, on, userId, referee);
    const n = (match.substitutions ?? []).length;
    const updated = await this.matches.findOneAndUpdate(
      {
        _id: match._id,
        status: MATCH_STATUS.SCHEDULED,
        'substitutions.eventId': { $ne: data.eventId },
        [`substitutions.${n}`]: { $exists: false },
        [`lineups.${data.team}.starters`]: sheet.starters,
      },
      {
        $set: { [`lineups.${data.team}.starters`]: next.starters, [`lineups.${data.team}.subs`]: next.subs },
        $push: { substitutions: change },
      },
    );
    return this.afterSubChange(match, data.eventId, updated, change, MATCH_STATUS.SCHEDULED);
  }

  // Takes back the team's latest substitution (a mis-tap).
  async undoSubstitution(matchId: string, userId: string, data: { eventId: string; team: TeamSide }) {
    const { match } = await this.officiate(matchId, userId);
    const changes = match.substitutions ?? [];
    if (changes.some((c) => c.undoneBy === data.eventId)) return this.detail(match._id as Types.ObjectId);
    if (match.status !== MATCH_STATUS.LIVE) throw bad('Substitutions are recorded while the match is live', 'MATCH_NOT_LIVE');
    const at = changes.map((c, i) => ({ c, i })).reverse().find(({ c }) => c.team === data.team && c.kind === SubstitutionKind.SUB && !c.undoneBy)?.i;
    if (at === undefined) throw bad('There is no substitution to undo for that team', 'NOTHING_TO_UNDO');
    const target = changes[at];
    const updated = await this.matches.findOneAndUpdate(
      {
        _id: match._id,
        status: MATCH_STATUS.LIVE,
        [`substitutions.${changes.length}`]: { $exists: false },
        [`substitutions.${at}.eventId`]: target.eventId,
        [`substitutions.${at}.undoneBy`]: { $exists: false },
      },
      { $set: { [`substitutions.${at}.undoneBy`]: data.eventId } },
    );
    if (!updated) {
      const now = await this.matches.findOne({ _id: match._id });
      if ((now?.substitutions ?? []).some((c) => c.undoneBy === data.eventId)) return this.detail(match._id as Types.ObjectId);
      throw this.subsChanged(now ?? match);
    }
    await this.emitSub(updated, { ...target, undoneBy: data.eventId });
    return this.detail(updated._id as Types.ObjectId);
  }

  // ─── Rules ───────────────────────────────────────────────────────────────
  private async officiate(matchId: string, userId: string): Promise<Officiating> {
    const match = await this.matches.findOne({ _id: oid(matchId) });
    if (!match) throw new CustomHttpException('Match not found', HttpStatus.NOT_FOUND);
    const t = await this.tournaments.findRaw().findById(match.tournament).lean<Tournament>().exec();
    if (!t) throw new CustomHttpException('Tournament not found', HttpStatus.NOT_FOUND);
    const user = oid(userId);
    const referee = match.referee ? ((await this.referees.findOne({ _id: match.referee })) as TournamentReferee | null) : null;
    if (referee && referee.status === REFEREE_STATUS.ACCEPTED && actsAs(referee).equals(user)) return { match, t, referee, asReferee: true };
    // The organiser can take over (no-show referee), unless they're playing.
    if (t.organizer.equals(user)) {
      if (await this.teams.findActiveForPlayer(t._id, user)) throw bad("You're playing in this tournament, so you can't record its matches");
      return { match, t, referee, asReferee: false };
    }
    throw new CustomHttpException("Only this match's referee (or the organiser) can record it", HttpStatus.FORBIDDEN);
  }

  // At kick-off (as the session assertEligible): the referee isn't playing in
  // this match and isn't on another live match.
  private async assertEligible(referee: TournamentReferee, match: TournamentMatch) {
    if (referee.user) {
      const [one, two] = await Promise.all([this.teams.findById(match.teamOne!), this.teams.findById(match.teamTwo!)]);
      const inSquad = (team: Team | null) => (team?.players ?? []).some((p) => p.equals(referee.user!));
      if (inSquad(one) || inSquad(two)) throw bad("A player in this match can't referee it");
    }
    if (await this.matches.refereeIsLiveElsewhere(referee._id as Types.ObjectId, match._id as Types.ObjectId)) {
      throw new CustomHttpException('This referee is on another match that is still live', HttpStatus.CONFLICT);
    }
  }

  // A knockout match waits while a result feeding it is disputed.
  private async assertFeedersSettled(match: TournamentMatch) {
    const feederIds = [match.teamOneFrom?.match, match.teamTwoFrom?.match].filter((x): x is Types.ObjectId => !!x);
    if (!feederIds.length) return;
    const disputed = (await this.matches.findByIds(feederIds)).find((f) => f.resultStatus === MATCH_RESULT_STATUS.DISPUTED);
    if (disputed) throw new CustomHttpException(`${disputed.label} is disputed — this match waits until the organiser settles it`, HttpStatus.CONFLICT, { code: 'FEEDER_DISPUTED' });
  }

  private assertLive(match: TournamentMatch) {
    if (match.status === MATCH_STATUS.SCHEDULED) throw bad("This match hasn't started");
    if (match.status === MATCH_STATUS.FINISHED) throw bad('Match has already finished');
  }

  private assertScoreVersion(match: TournamentMatch, expected: number) {
    if ((match.scoreVersion ?? 0) !== expected) throw this.staleScore(match);
  }

  private staleScore(match: TournamentMatch) {
    return new CustomHttpException('The score changed since your screen loaded — showing the latest score', HttpStatus.CONFLICT, {
      scoreVersion: match.scoreVersion ?? 0,
      teamOneScore: match.teamOneScore,
      teamTwoScore: match.teamTwoScore,
    });
  }

  private async alreadyEnded(match: TournamentMatch, expectedScoreVersion: number) {
    if ((match.scoreVersion ?? 0) !== expectedScoreVersion) throw this.staleScore(match);
    return this.detail(match._id as Types.ObjectId);
  }

  private hasSub(match: TournamentMatch | null, eventId: string): boolean {
    return (match?.substitutions ?? []).some((c) => c.eventId === eventId);
  }

  private lockedSheet(match: TournamentMatch, team: TeamSide) {
    const sheet = match.lineups?.[team];
    if (!sheet?.lockedAt) throw bad('This team has no locked team sheet', 'NO_TEAM_SHEET');
    return sheet;
  }

  private substitution(data: SubChange, kind: SubstitutionKind, off: Types.ObjectId, on: Types.ObjectId, userId: string, referee: TournamentReferee | null): TournamentSubstitution {
    return {
      eventId: data.eventId,
      kind,
      team: data.team,
      off,
      on,
      ...(data.reason && { reason: data.reason }),
      recordedByUser: oid(userId),
      referee: (referee?._id as Types.ObjectId | undefined) ?? null,
      at: new Date(),
    };
  }

  private subsChanged(match: TournamentMatch) {
    return new CustomHttpException('The team changed since your screen loaded — showing who is on now', HttpStatus.CONFLICT, {
      code: 'SUBS_CHANGED',
      onPitch: this.pitchOf(match),
    });
  }

  private pitchOf(match: TournamentMatch): Record<TeamSide, string[]> {
    const side = (s: TeamSide) => {
      const sheet = match.lineups?.[s];
      return sheet ? onPitch(sheet, s, match.substitutions ?? []).map(String) : [];
    };
    return { teamOne: side('teamOne'), teamTwo: side('teamTwo') };
  }

  // The conditional update matched nothing: a racing retry, a status change, or another change first.
  private async afterSubChange(match: TournamentMatch, eventId: string, updated: TournamentMatch | null, change: TournamentSubstitution, status: MATCH_STATUS) {
    if (!updated) {
      const now = await this.matches.findOne({ _id: match._id });
      if (this.hasSub(now, eventId)) return this.detail(match._id as Types.ObjectId);
      if (now && now.status !== status) {
        throw status === MATCH_STATUS.LIVE ? bad('Substitutions are recorded while the match is live', 'MATCH_NOT_LIVE') : bad('Swaps are only before kick-off — record a substitution instead', 'MATCH_STARTED');
      }
      throw this.subsChanged(now ?? match);
    }
    await this.emitSub(updated, change);
    return this.detail(updated._id as Types.ObjectId);
  }

  private async emitSub(match: TournamentMatch, change: TournamentSubstitution) {
    await this.events.emit({
      type: 'substitution',
      matchId: match._id.toString(),
      tournamentId: match.tournament.toString(),
      kind: change.kind,
      team: change.team,
      off: change.off.toString(),
      on: change.on.toString(),
      reason: change.reason ?? null,
      undone: !!change.undoneBy,
      onPitch: this.pitchOf(match),
    });
    await this.state.publish(match.tournament, 'match.updated');
  }

  private hasEvent(match: TournamentMatch | null, eventId: string): boolean {
    return (match?.events ?? []).some((e) => e.eventId === eventId);
  }

  // The conditional update matched nothing: work out why, from fresh state.
  private async afterScoreChange(match: TournamentMatch, eventId: string, updated: TournamentMatch | null, latestScorer?: { player: string; team: TeamSide }) {
    if (!updated) {
      const now = await this.matches.findOne({ _id: match._id });
      if (this.hasEvent(now, eventId)) return this.detail(match._id as Types.ObjectId); // a racing retry landed first
      this.assertLive(now);
      throw this.staleScore(now);
    }
    // The answer's read (teams and scorers named) also gives the stream its
    // team and scorer names: no read of its own.
    const view = await this.detail(updated._id as Types.ObjectId);
    const named = view ?? updated;
    const scorer = latestScorer && (named.goalScorers ?? []).find((g) => g.eventId === eventId);
    await this.events.emit({
      type: 'score',
      matchId: updated._id.toString(),
      tournamentId: updated.tournament.toString(),
      teamOne: teamRef(named.teamOne),
      teamTwo: teamRef(named.teamTwo),
      teamOneScore: updated.teamOneScore,
      teamTwoScore: updated.teamTwoScore,
      scoreVersion: updated.scoreVersion ?? 0,
      ...(latestScorer && {
        latestScorer: {
          ...latestScorer,
          name: displayName(scorer?.player),
          ...(scorer?.assistedBy && { assist: { player: idOf(scorer.assistedBy), name: displayName(scorer.assistedBy) } }),
        },
      }),
    });
    await this.state.publish(updated.tournament, 'match.updated');
    return view;
  }

  private event(eventId: string, type: MATCH_EVENT_TYPE, team: TeamSide, userId: string, referee: TournamentReferee | null, extra: Record<string, unknown> = {}) {
    const clean = Object.fromEntries(Object.entries(extra).filter(([, v]) => v !== undefined));
    return { eventId, type, team, ...clean, recordedByUser: oid(userId), referee: referee?._id ?? null, at: new Date() };
  }

  // Who may be recorded as scorer or assist for each side: everyone who has
  // appeared so far on the locked team sheet (started, or came on — even if
  // since subbed off), or the squad for a match that has no sheet.
  private async playersOf(match: TournamentMatch): Promise<Record<TeamSide, Set<string>>> {
    const fresh = (await this.matches.findRaw().findById(match._id).select('lineups substitutions').lean<TournamentMatch>().exec()) ?? match;
    const [one, two] = await Promise.all([
      match.teamOne ? this.teams.findById(match.teamOne) : null,
      match.teamTwo ? this.teams.findById(match.teamTwo) : null,
    ]);
    const ids = (side: TeamSide, team: Team | null) => {
      const sheet = fresh.lineups?.[side];
      const players = sheet?.lockedAt ? appeared(sheet, side, fresh.substitutions ?? []) : (team?.players ?? []);
      return new Set(players.map(String));
    };
    return { teamOne: ids('teamOne', one), teamTwo: ids('teamTwo', two) };
  }

  private async teamNames(match: TournamentMatch) {
    const [one, two] = await Promise.all([
      match.teamOne ? this.teams.findById(match.teamOne) : null,
      match.teamTwo ? this.teams.findById(match.teamTwo) : null,
    ]);
    return {
      one: { id: String(match.teamOne ?? ''), name: one?.name ?? '' },
      two: { id: String(match.teamTwo ?? ''), name: two?.name ?? '' },
    };
  }

  // The match for the referee screen, with who is on the pitch now per side.
  async detail(matchId: Types.ObjectId) {
    const match = await this.matches.detail(matchId);
    return match && { ...match, onPitch: this.pitchOf(match) };
  }
}

// A side as detail() gives it (populated: { _id, name }) or as stored (an id).
type NamedRef = Types.ObjectId | { _id: Types.ObjectId; name?: string; firstName?: string; lastName?: string; nickname?: string } | null | undefined;
const idOf = (ref: NamedRef) => (ref && '_id' in ref ? ref._id.toString() : String(ref ?? ''));
const teamRef = (ref: NamedRef) => ({ id: idOf(ref), name: ref && 'name' in ref ? (ref.name ?? '') : '' });
// "ada9", else "Ada Obi".
function displayName(ref: NamedRef): string {
  if (!ref || !('_id' in ref) || ref instanceof Types.ObjectId) return '';
  return ref.nickname || [ref.firstName, ref.lastName].filter(Boolean).join(' ');
}
