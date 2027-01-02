import { Body, Controller, Delete, HttpException, HttpStatus, Param, Post, Put, Query, Sse, UseGuards, Get } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Observable, defer, filter, finalize, map, merge, startWith, switchMap } from 'rxjs';
import { CurrentUser, User } from '@app/common';
import { JwtAuthGuard } from 'src/auth/guards/jwt.guard';
import { GuestReadable } from 'src/auth/decorators/guest-readable.decorator';
import { GUEST_CONNECTION_PREFIX } from 'src/matches/match-event.service';
import { EndMatchDto, RecordGoalScorerDto, ScoreChangeDto } from 'src/matches/dto/match.dto';
import { FixturesService } from '../fixtures/fixtures.service';
import { AddGoalDto, ChangeGoalDto, PostponeDto, RemoveGoalDto, RescheduleDto, ResolveResultDto, SubstitutionDto, UndoSubstitutionDto, WalkoverDto } from '../dto/results.dto';
import { TournamentRecordingService } from './tournament-recording.service';
import { TournamentResultsService } from './tournament-results.service';
import { TournamentMatchEventService } from './tournament-match-event.service';
import { TournamentStatsService } from '../stats/tournament-stats.service';
import { TournamentPostponeService } from '../fixtures/tournament-postpone.service';

interface SseMessage {
  data: string;
}

const assertTeam = (team: string): 'teamOne' | 'teamTwo' => {
  if (team !== 'teamOne' && team !== 'teamTwo') throw new HttpException('team must be teamOne or teamTwo', HttpStatus.BAD_REQUEST);
  return team;
};

// Recording a tournament match: the same paths after the prefix, the same
// bodies (DTOs from src/matches) and the same answers as /matches/... for
// sessions, so the referee screen works for both.
@Controller('tournament-matches')
@UseGuards(JwtAuthGuard)
export class TournamentRecordingController {
  constructor(
    private readonly recording: TournamentRecordingService,
    private readonly results: TournamentResultsService,
    private readonly fixtures: FixturesService,
    private readonly events: TournamentMatchEventService,
  ) {}

  @Post('start/:matchId')
  start(@Param('matchId') matchId: string, @CurrentUser() user: User) {
    return this.recording.start(matchId, user._id.toString());
  }

  @Post('goal-scorer/:matchId')
  goalScorer(@Param('matchId') matchId: string, @Body() dto: RecordGoalScorerDto, @CurrentUser() user: User) {
    return this.recording.goal(matchId, user._id.toString(), dto);
  }

  @Put('increment-score/:matchId')
  increment(@Param('matchId') matchId: string, @Query('team') team: string, @Body() dto: ScoreChangeDto, @CurrentUser() user: User) {
    return this.recording.goal(matchId, user._id.toString(), { team: assertTeam(team), ...dto });
  }

  @Put('decrement-score/:matchId')
  decrement(@Param('matchId') matchId: string, @Query('team') team: string, @Body() dto: ScoreChangeDto, @CurrentUser() user: User) {
    return this.recording.undo(matchId, user._id.toString(), assertTeam(team), dto);
  }

  @Post('end/:matchId')
  end(@Param('matchId') matchId: string, @Body() dto: EndMatchDto, @CurrentUser() user: User) {
    return this.recording.end(matchId, user._id.toString(), dto.expectedScoreVersion, dto.penaltyWinner);
  }

  // Referee: rolling substitutions while live; a no-show swap before kick-off.
  @Post(':matchId/substitutions')
  substitute(@Param('matchId') matchId: string, @Body() dto: SubstitutionDto, @CurrentUser() user: User) {
    return this.recording.substitute(matchId, user._id.toString(), dto);
  }

  @Put(':matchId/substitutions/undo')
  undoSubstitution(@Param('matchId') matchId: string, @Body() dto: UndoSubstitutionDto, @CurrentUser() user: User) {
    return this.recording.undoSubstitution(matchId, user._id.toString(), dto);
  }

  @Post(':matchId/swaps')
  swap(@Param('matchId') matchId: string, @Body() dto: SubstitutionDto, @CurrentUser() user: User) {
    return this.recording.swap(matchId, user._id.toString(), dto);
  }

  @Post(':matchId/confirm')
  confirm(@Param('matchId') matchId: string, @CurrentUser() user: User) {
    return this.results.confirm(matchId, user._id.toString());
  }

  @Post(':matchId/dispute')
  dispute(@Param('matchId') matchId: string, @CurrentUser() user: User) {
    return this.results.dispute(matchId, user._id.toString());
  }

  // Live events for one match (score, match_started, match_finished,
  // referee_changed, substitution) — as GET /matches/stream/:matchId.
  @GuestReadable()
  @Sse('stream/:matchId')
  stream(@Param('matchId') matchId: string, @CurrentUser() user: User | undefined): Observable<SseMessage> {
    const viewerKey = user ? user._id.toString() : `${GUEST_CONNECTION_PREFIX}${randomUUID()}`;
    return defer(() => this.fixtures.match(matchId, user?._id.toString())).pipe(
      switchMap(() => {
        const check = this.events.canConnect(matchId, viewerKey);
        if (!check.allowed) throw new HttpException(check.reason ?? 'Connection not allowed', HttpStatus.TOO_MANY_REQUESTS);
        const connectionId = this.events.addConnection(matchId, viewerKey);
        return merge(
          this.events.events().pipe(
            filter((event) => event.matchId === matchId),
            map((event) => (user ? event.json : event.guestJson)),
            filter((json): json is string => json !== null),
          ),
          this.events.heartbeat(),
        ).pipe(
          startWith(JSON.stringify({ type: 'connected', matchId, timestamp: Date.now() })),
          finalize(() => this.events.removeConnection(matchId, connectionId)),
        );
      }),
      map((data): SseMessage => ({ data })),
    );
  }
}

// Organiser: settle results, walkovers, overruns; everyone: standings.
@Controller('tournaments/:id')
@UseGuards(JwtAuthGuard)
export class TournamentResultsController {
  constructor(
    private readonly results: TournamentResultsService,
    private readonly playerStats: TournamentStatsService,
    private readonly postponer: TournamentPostponeService,
  ) {}

  // Goals, assists, clean sheets per player (signed in: it names players).
  @Get('stats')
  stats(@Param('id') id: string) {
    return this.playerStats.leaderboard(id);
  }

  @GuestReadable()
  @Get('standings')
  standings(@Param('id') id: string) {
    return this.results.standings(id);
  }

  @Post('matches/:matchId/resolve')
  resolve(@Param('id') id: string, @Param('matchId') matchId: string, @Body() dto: ResolveResultDto, @CurrentUser() user: User) {
    return this.results.resolve(id, matchId, user._id.toString(), dto);
  }

  // Organiser, any time after full time: add, change or remove a goal.
  @Post('matches/:matchId/goals')
  addGoal(@Param('id') id: string, @Param('matchId') matchId: string, @Body() dto: AddGoalDto, @CurrentUser() user: User) {
    return this.results.addGoal(id, matchId, user._id.toString(), dto);
  }

  @Put('matches/:matchId/goals/:eventId')
  changeGoal(@Param('id') id: string, @Param('matchId') matchId: string, @Param('eventId') eventId: string, @Body() dto: ChangeGoalDto, @CurrentUser() user: User) {
    return this.results.changeGoal(id, matchId, user._id.toString(), eventId, dto);
  }

  @Delete('matches/:matchId/goals/:eventId')
  removeGoal(@Param('id') id: string, @Param('matchId') matchId: string, @Param('eventId') eventId: string, @Query() dto: RemoveGoalDto, @CurrentUser() user: User) {
    return this.results.removeGoal(id, matchId, user._id.toString(), eventId, dto);
  }

  @Post('matches/:matchId/walkover')
  walkover(@Param('id') id: string, @Param('matchId') matchId: string, @Body() dto: WalkoverDto, @CurrentUser() user: User) {
    return this.results.walkover(id, matchId, user._id.toString(), dto.winner);
  }

  @Post('reschedule-from/:matchId')
  reschedule(@Param('id') id: string, @Param('matchId') matchId: string, @Body() dto: RescheduleDto, @CurrentUser() user: User) {
    return this.results.rescheduleFrom(id, matchId, user._id.toString(), dto.delayMin);
  }

  // Organiser: move a day's unplayed matches, or picked ones, to another day.
  @Post('postpone')
  postpone(@Param('id') id: string, @Body() dto: PostponeDto, @CurrentUser() user: User) {
    return this.postponer.postpone(id, user._id.toString(), dto);
  }
}
