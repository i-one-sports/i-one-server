import { HttpStatus, Injectable } from '@nestjs/common';
import { Types } from 'mongoose';
import {
  CustomHttpException,
  LentPlayer,
  Match,
  MATCH_RESULT_STATUS,
  MATCH_STATUS,
  REFEREE_MODE,
  REFEREE_STATUS,
  Session,
  SessionReferee,
} from '@app/common';
import { MatchRepository } from './matches.repository';
import { SetRepository } from 'src/sets/sets.repository';
import { SessionRepository } from 'src/sessions/sessions.repository';
import { RefereesService } from 'src/referees/referees.service';
import { MatchStatsService } from 'src/stats/match-stats.service';
import { MatchEventService } from './match-event.service';
import { NotificationOutboxService } from 'src/notifications/notification-outbox.service';
import { NOTIFICATION_TYPE } from 'src/notifications/notification.types';
import { teamPlayers } from 'src/sets/sets.service';

// How long the opposing side has to dispute a Referee-mode result. The result
// counts toward stats immediately; a dispute inside this window voids it.
export const RESULT_REVIEW_WINDOW_MS = 24 * 60 * 60 * 1000;

type TeamSide = 'teamOne' | 'teamTwo';
type Players = Record<TeamSide, globalThis.Set<string>>;
type Id = Types.ObjectId | string;
// What playersOf / shortOf need from a match.
type Lineup = { teamOne: unknown; teamTwo: unknown; lent?: Array<Pick<LentPlayer, 'userId' | 'team'>> };
type TeamRow = { _id: Id; players?: Id[] };
const lentCount = (match: Lineup, side: TeamSide): number => (match.lent ?? []).filter((l) => l.team === side).length;

export interface Officiating {
  match: any;
  // null: the match has no referee and the caller is one of its players.
  referee: SessionReferee | null;
}

// Per-match referee rules: who may record a match, who may referee it (not
// someone playing in it), handing the role on, and confirming results that
// were recorded in Referee mode on a captain's phone.
@Injectable()
export class MatchRefereeService {
  constructor(
    private readonly matchRepository: MatchRepository,
    private readonly setRepository: SetRepository,
    private readonly sessionRepository: SessionRepository,
    private readonly refereesService: RefereesService,
    private readonly matchStats: MatchStatsService,
    private readonly outbox: NotificationOutboxService,
    private readonly matchEvents: MatchEventService,
  ) {}

  // Gate for start / end / score / goal scorer. With a referee, only the
  // referee (or, in Referee mode, the captain's login they're using) may
  // record. Without one, the two playing teams can run the scoreboard so
  // rotation still knows the winner — but the result stays UNOFFICIAL.
  // The location owner has no recording power of their own.
  async assertCanOfficiate(matchId: string, userId: string): Promise<Officiating> {
    const match = await this.matchRepository.findOne({ _id: matchId });
    if (!match) throw new CustomHttpException('Match not found', HttpStatus.NOT_FOUND);

    if (match.referee) {
      const referee = await this.refereesService.findById(match.referee);
      if (referee?.status === REFEREE_STATUS.ACCEPTED && this.actsAs(referee, userId)) {
        return { match, referee };
      }
      throw new CustomHttpException("Only this match's referee can record it", HttpStatus.FORBIDDEN);
    }

    const players = await this.playersOf(match);
    if (players.teamOne.has(userId) || players.teamTwo.has(userId)) return { match, referee: null };
    throw new CustomHttpException(
      'This match has no referee — only its players can run the scoreboard',
      HttpStatus.FORBIDDEN,
    );
  }

  // Throws unless `referee` may referee `match`: accepted, on this session's
  // roster, not on either team in it, and not refereeing another live match.
  async assertEligible(referee: SessionReferee | null, match: any): Promise<void> {
    if (!referee || referee.status !== REFEREE_STATUS.ACCEPTED) {
      throw new CustomHttpException('That referee has not accepted yet', HttpStatus.BAD_REQUEST);
    }
    if (referee.session.toString() !== match.session.toString()) {
      throw new CustomHttpException("That referee isn't on this session's referee list", HttpStatus.BAD_REQUEST);
    }
    if (referee.user) {
      const players = await this.playersOf(match);
      const id = referee.user.toString();
      if (players.teamOne.has(id) || players.teamTwo.has(id)) {
        throw new CustomHttpException("That referee plays in this match — pick someone whose team isn't playing", HttpStatus.BAD_REQUEST);
      }
    }
    const busy = await this.matchRepository.findOne({
      _id: { $ne: match._id },
      status: MATCH_STATUS.LIVE,
      referee: { $in: await this.refereesService.entryIdsFor(referee) },
    });
    if (busy) {
      throw new CustomHttpException('That referee is already refereeing a live match', HttpStatus.BAD_REQUEST);
    }
  }

  // Assign before kick-off, or hand off mid-match.
  async assign(matchId: string, userId: string, refereeId: string) {
    const match = await this.getUnfinishedMatch(matchId);
    await this.assertCanManageReferee(match, userId);

    const referee = await this.refereesService.findById(refereeId);
    if (!referee) throw new CustomHttpException('Referee not found', HttpStatus.NOT_FOUND);
    if (match.referee?.toString() === referee._id.toString()) return match;
    await this.assertEligible(referee, match);

    return this.swapReferee(match, referee._id, userId);
  }

  // The match carries on unofficiated: no goal scorers, result UNOFFICIAL.
  async remove(matchId: string, userId: string) {
    const match = await this.getUnfinishedMatch(matchId);
    await this.assertCanManageReferee(match, userId);
    if (!match.referee) return match;
    return this.swapReferee(match, null, userId);
  }

  // The referee of a finished game moves to the next one if still eligible
  // (their own team might be coming on). Null leaves the slot empty for
  // someone to pick.
  async carryOver(
    refereeId: Types.ObjectId | null | undefined,
    next: { session: any; teamOne: string; teamTwo: string },
  ): Promise<Types.ObjectId | null> {
    if (!refereeId) return null;
    const referee = await this.refereesService.findById(refereeId);
    try {
      await this.assertEligible(referee, { _id: null, ...next });
      return referee._id;
    } catch {
      return null;
    }
  }

  resultStatusFor(referee: SessionReferee | null): MATCH_RESULT_STATUS {
    if (!referee) return MATCH_RESULT_STATUS.UNOFFICIAL;
    return referee.mode === REFEREE_MODE.CAPTAIN_DEVICE
      ? MATCH_RESULT_STATUS.PENDING_CONFIRMATION
      : MATCH_RESULT_STATUS.CONFIRMED;
  }

  // A Referee-mode result arrives with the captain's login, so the server
  // can't tell the referee's taps from the captain's. It counts straight away,
  // and the other side can dispute it until reviewUntil; a dispute takes it
  // out of stats. Who may respond: see canReview.
  async respondToResult(matchId: string, userId: string, confirm: boolean) {
    const match = await this.matchRepository.findOne({ _id: matchId });
    if (!match) throw new CustomHttpException('Match not found', HttpStatus.NOT_FOUND);
    if (match.resultStatus !== MATCH_RESULT_STATUS.PENDING_CONFIRMATION) {
      throw new CustomHttpException('This result is not waiting for review', HttpStatus.BAD_REQUEST);
    }
    if (match.reviewUntil && new Date() > new Date(match.reviewUntil)) {
      throw new CustomHttpException('The review window for this result has closed', HttpStatus.BAD_REQUEST);
    }

    const referee = await this.refereesService.findById(match.referee);
    const players = await this.playersOf(match);
    if (!this.canReview(userId, referee?.deviceOwner?.toString(), players)) {
      throw new CustomHttpException(
        'Only a player on the other team can confirm or dispute this result',
        HttpStatus.FORBIDDEN,
      );
    }

    const updated = await this.matchRepository.findOneAndUpdate(
      { _id: matchId, resultStatus: MATCH_RESULT_STATUS.PENDING_CONFIRMATION },
      {
        resultStatus: confirm ? MATCH_RESULT_STATUS.CONFIRMED : MATCH_RESULT_STATUS.DISPUTED,
        confirmedBy: new Types.ObjectId(userId),
        confirmedAt: new Date(),
      },
    );
    if (!updated) {
      throw new CustomHttpException('This result was already confirmed or disputed', HttpStatus.CONFLICT);
    }

    // Disputed: out of stats until reviewed. Confirmed: already counted —
    // posting again is a no-op, but repairs it if the first post failed.
    if (confirm) await this.matchStats.postMatchStats(matchId);
    else await this.matchStats.voidMatchStats(matchId);
    return updated;
  }

  // Push every player allowed to review a Referee-mode result. dedupeKey
  // makes a retried end request harmless.
  async notifyReviewers(match: any): Promise<void> {
    const referee = await this.refereesService.findById(match.referee);
    const players = await this.playersOf(match);
    const deviceOwner = referee?.deviceOwner?.toString();
    const reviewers = [...players.teamOne, ...players.teamTwo].filter((id) => this.canReview(id, deviceOwner, players));

    await this.outbox.enqueueMany(
      reviewers.map((userId) => ({
        params: {
          type: NOTIFICATION_TYPE.MATCH_RESULT_REVIEW,
          targetUserId: userId,
          title: 'Check the result',
          body: `Final score ${match.teamOneScore}–${match.teamTwoScore}, recorded on a captain's phone. It already counts — dispute it if it's wrong.`,
          payload: { matchId: match._id.toString(), sessionId: match.session.toString() },
        },
        options: {
          dedupeKey: `match-review:${match._id}:${userId}`,
          deliverBefore: match.reviewUntil ? new Date(match.reviewUntil) : undefined,
        },
      })),
    );
  }

  // A player on the team opposing the captain whose phone was used. If that
  // captain's team wasn't in the match, a player from either team. Never the
  // captain themselves.
  private canReview(userId: string, deviceOwner: string | undefined, players: Players): boolean {
    if (!userId || userId === deviceOwner) return false;
    if (players.teamOne.has(deviceOwner)) return players.teamTwo.has(userId);
    if (players.teamTwo.has(deviceOwner)) return players.teamOne.has(userId);
    return players.teamOne.has(userId) || players.teamTwo.has(userId);
  }

  // Who plays for each side in this game: the team's players plus anyone
  // lent to it for this game. Used for goals, assists, referee eligibility
  // and the no-referee scoreboard.
  async playersOf(match: Lineup): Promise<Players> {
    const sets: Array<{ _id: Id; players?: Id[] }> = await this.setRepository.find({ _id: { $in: [match.teamOne, match.teamTwo] } });
    const playersFor = (side: TeamSide) =>
      new globalThis.Set<string>([
        ...(sets.find((s) => String(s._id) === String(match[side]))?.players ?? []).map(String),
        ...(match.lent ?? []).filter((l) => l.team === side).map((l) => String(l.userId)),
      ]);
    return { teamOne: playersFor('teamOne'), teamTwo: playersFor('teamTwo') };
  }

  // Lends a player to a short team for this one game (sessions have no subs:
  // the players left over after full teams are a team too). Before the game
  // starts, by its referee, the session captain or a deputy. The player must
  // be at the pitch (checked in) and not playing in this game already; after
  // it they're back on their own team.
  //
  // The checks that need other collections (teams, check-ins, referee) run on
  // one read of each, in memory; the update itself re-checks what can change
  // underneath it (still scheduled, not lent yet, room on that side).
  async lendPlayer(matchId: string, userId: string, playerId: string, team: TeamSide) {
    const ctx = await this.forLending(matchId, userId);
    const { match, size } = ctx;
    if (!teamPlayers(ctx.session).includes(playerId)) {
      throw new CustomHttpException("That player isn't checked in to this session", HttpStatus.BAD_REQUEST, { code: 'NOT_CHECKED_IN' });
    }
    if ((match.lent ?? []).some((l) => String(l.userId) === playerId)) {
      throw new CustomHttpException('That player is already lent for this game', HttpStatus.BAD_REQUEST, { code: 'ALREADY_LENT' });
    }
    const own = ctx.teams.find((t) => (t.players ?? []).some((p) => String(p) === playerId));
    if (own && [String(match.teamOne), String(match.teamTwo)].includes(String(own._id))) {
      throw new CustomHttpException("That player's team is in this game", HttpStatus.BAD_REQUEST, { code: 'PLAYER_IN_THIS_GAME' });
    }
    if (ctx.referee && String(ctx.referee.user) === playerId) {
      throw new CustomHttpException('That player is refereeing this game', HttpStatus.BAD_REQUEST, { code: 'PLAYER_IS_REFEREE' });
    }
    const room = size - ctx.sizeOf(match[team]);
    if (room - lentCount(match, team) <= 0) {
      throw new CustomHttpException('That team is already full', HttpStatus.BAD_REQUEST, { code: 'TEAM_FULL' });
    }

    const player = new Types.ObjectId(playerId);
    const updated: Match | null = await this.matchRepository.findOneAndUpdate(
      {
        _id: match._id,
        status: MATCH_STATUS.SCHEDULED,
        'lent.userId': { $ne: player },
        $expr: { $lt: [{ $size: { $filter: { input: { $ifNull: ['$lent', []] }, as: 'l', cond: { $eq: ['$$l.team', team] } } } }, room] },
      },
      { $push: { lent: { userId: player, team, from: own?._id ?? null, by: new Types.ObjectId(userId), at: new Date() } } },
    );
    if (!updated) {
      throw new CustomHttpException('The game changed while lending — refresh and try again', HttpStatus.CONFLICT);
    }
    return this.lentChanged(updated, userId, ctx);
  }

  async unlendPlayer(matchId: string, userId: string, playerId: string) {
    const ctx = await this.forLending(matchId, userId);
    const updated: Match | null = await this.matchRepository.findOneAndUpdate(
      { _id: ctx.match._id, status: MATCH_STATUS.SCHEDULED },
      { $pull: { lent: { userId: new Types.ObjectId(playerId) } } },
    );
    if (!updated) throw new CustomHttpException("This game has started: lent players can't change", HttpStatus.BAD_REQUEST, { code: 'GAME_STARTED' });
    return this.lentChanged(updated, userId, ctx);
  }

  // One read each of the match, the session, its teams and the referee, then
  // the permission check.
  private async forLending(matchId: string, userId: string) {
    const match: Match | null = await this.matchRepository.findOne({ _id: matchId });
    if (!match) throw new CustomHttpException('Match not found', HttpStatus.NOT_FOUND);
    if (match.status !== MATCH_STATUS.SCHEDULED) {
      throw new CustomHttpException("This game has started: lent players can't change", HttpStatus.BAD_REQUEST, { code: 'GAME_STARTED' });
    }
    const [session, teams, referee]: [Session | null, TeamRow[], SessionReferee | null] = await Promise.all([
      this.sessionRepository.findOne({ _id: match.session }),
      this.setRepository.find({ session: match.session }),
      match.referee ? this.refereesService.findById(match.referee) : Promise.resolve(null),
    ]);
    if (!session) throw new CustomHttpException('Session not found', HttpStatus.NOT_FOUND);

    const isReferee = !!referee && referee.status === REFEREE_STATUS.ACCEPTED && this.actsAs(referee, userId);
    if (!isReferee && !(await this.refereesService.isCaptain(session, userId))) {
      throw new CustomHttpException("Only this game's referee, the captain or a deputy can lend players", HttpStatus.FORBIDDEN);
    }
    const sizeOf = (teamId: unknown) => (teams.find((t) => String(t._id) === String(teamId))?.players ?? []).length;
    return { match, session, teams, referee, sizeOf, size: Number(session.playersPerTeam) || 0 };
  }

  private lentChanged(match: Match, userId: string, ctx: { size: number; sizeOf: (teamId: unknown) => number }) {
    const short = (side: TeamSide) => Math.max(0, ctx.size - ctx.sizeOf(match[side]) - lentCount(match, side));
    const shortBy = { teamOne: short('teamOne'), teamTwo: short('teamTwo') };
    const lent = (match.lent ?? []).map((l) => ({ userId: l.userId, team: l.team, from: l.from ?? null }));
    this.matchEvents
      .emitMatchEvent({ type: 'lent_changed', matchId: match._id, sessionId: match.session, lent, short: shortBy, by: new Types.ObjectId(userId) })
      .catch(() => undefined);
    return { match, lent, short: shortBy };
  }

  private actsAs(referee: SessionReferee, userId: string): boolean {
    const login = referee.mode === REFEREE_MODE.CAPTAIN_DEVICE ? referee.deviceOwner : referee.user;
    return login?.toString() === userId;
  }

  // Any session captain (or their deputies), the location owner, or the referee handing over.
  private async assertCanManageReferee(match: any, userId: string): Promise<void> {
    const session = await this.sessionRepository.findOne({ _id: match.session });
    if (!session) throw new CustomHttpException('Session not found', HttpStatus.NOT_FOUND);

    if (await this.refereesService.isCaptain(session, userId)) return;
    if (await this.refereesService.isOwner(session, userId)) return;
    if (match.referee) {
      const current = await this.refereesService.findById(match.referee);
      if (current && this.actsAs(current, userId)) return;
    }
    throw new CustomHttpException(
      'Only a session captain, the pitch owner or the current referee can change the referee',
      HttpStatus.FORBIDDEN,
    );
  }

  private async getUnfinishedMatch(matchId: string) {
    const match = await this.matchRepository.findOne({ _id: matchId });
    if (!match) throw new CustomHttpException('Match not found', HttpStatus.NOT_FOUND);
    if (match.status === MATCH_STATUS.FINISHED) {
      throw new CustomHttpException('This match has finished', HttpStatus.BAD_REQUEST);
    }
    return match;
  }

  // Filters on the referee we read, so two people handing off at the same
  // moment can't silently overwrite each other.
  private async swapReferee(match: any, refereeId: Types.ObjectId | null, userId: string) {
    const updated = await this.matchRepository.findOneAndUpdate(
      { _id: match._id, status: { $ne: MATCH_STATUS.FINISHED }, referee: match.referee ?? null },
      {
        referee: refereeId,
        $push: { refereeHistory: { referee: refereeId, at: new Date(), by: new Types.ObjectId(userId) } },
      },
    );
    if (!updated) {
      throw new CustomHttpException('The referee or match just changed — refresh and try again', HttpStatus.CONFLICT);
    }
    // The old referee's app should stop recording; viewers see who's in charge.
    this.matchEvents
      .emitMatchEvent({
        type: 'referee_changed',
        matchId: updated._id,
        sessionId: updated.session,
        referee: refereeId,
        by: new Types.ObjectId(userId),
      })
      .catch(() => undefined);
    return updated;
  }
}
