import { Body, Controller, Get, HttpException, HttpStatus, Param, Patch, Post, Query, Sse, UseGuards } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Observable, defer, filter, finalize, map, merge, startWith, switchMap } from 'rxjs';
import { CurrentUser, User } from '@app/common';
import { JwtAuthGuard } from 'src/auth/guards/jwt.guard';
import { GuestReadable } from 'src/auth/decorators/guest-readable.decorator';
import { GUEST_CONNECTION_PREFIX } from 'src/matches/match-event.service';
import { TournamentsService } from './tournaments.service';
import { TournamentEventService } from './tournament-event.service';
import { TournamentApprovalsService } from './approvals/tournament-approvals.service';
import {
  AnswerSuggestionsDto,
  CancelTournamentDto,
  CreateTournamentDto,
  EstimateTournamentDto,
  ListTournamentsQueryDto,
  TournamentPitchRequestDto,
  UpdateTournamentDto,
} from './dto/tournament.dto';

// `data` is JSON text, sent as-is (see SerializedTournamentEvent).
interface SseMessage {
  data: string;
}

@Controller('tournaments')
@UseGuards(JwtAuthGuard)
export class TournamentsController {
  constructor(
    private readonly tournamentsService: TournamentsService,
    private readonly tournamentEventService: TournamentEventService,
    private readonly approvals: TournamentApprovalsService,
  ) {}

  // Fixed paths first so they win over ':id'. Pitches are picked from the
  // same pitch list as sessions (GET /location/nearby, /location/search).

  // T03: how many pitches the settings need, live while the form is filled in.
  @Post('estimate')
  estimate(@Body() dto: EstimateTournamentDto) {
    return this.tournamentsService.estimate(dto);
  }

  // Tournaments I organise, drafts included.
  @Get('mine')
  mine(@CurrentUser() user: User) {
    return this.tournamentsService.mine(user._id.toString());
  }

  // T01: open, running and finished tournaments.
  @GuestReadable()
  @Get()
  list(@Query() query: ListTournamentsQueryDto) {
    return this.tournamentsService.list(query);
  }

  @Post()
  create(@Body() dto: CreateTournamentDto, @CurrentUser() user: User) {
    return this.tournamentsService.create(dto, user._id.toString());
  }

  @GuestReadable()
  @Get(':id')
  findOne(@Param('id') id: string, @CurrentUser() user: User | undefined) {
    return user ? this.tournamentsService.detail(id, user._id.toString()) : this.tournamentsService.publicSnapshot(id);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateTournamentDto, @CurrentUser() user: User) {
    return this.tournamentsService.update(id, dto, user._id.toString());
  }

  // T04 "Send for approval".
  @Post(':id/submit')
  submit(@Param('id') id: string, @CurrentUser() user: User) {
    return this.tournamentsService.submit(id, user._id.toString());
  }

  // While waiting for pitch approval: accept or turn down owners' suggested hours.
  @Post(':id/suggestions')
  async answerSuggestions(@Param('id') id: string, @Body() dto: AnswerSuggestionsDto, @CurrentUser() user: User) {
    await this.approvals.answerSuggestions(id, user._id.toString(), dto.responses);
    return this.tournamentsService.detail(id, user._id.toString());
  }

  // While waiting for pitch approval: ask a pitch for more days (e.g. one another owner declined).
  @Post(':id/pitches')
  async addPitch(@Param('id') id: string, @Body() dto: TournamentPitchRequestDto, @CurrentUser() user: User) {
    await this.approvals.addPitch(id, user._id.toString(), dto);
    return this.tournamentsService.detail(id, user._id.toString());
  }

  // Back to draft: every hold is released.
  @Post(':id/withdraw')
  async withdraw(@Param('id') id: string, @CurrentUser() user: User) {
    await this.approvals.withdraw(id, user._id.toString());
    return this.tournamentsService.detail(id, user._id.toString());
  }

  @Post(':id/cancel')
  cancel(@Param('id') id: string, @Body() dto: CancelTournamentDto, @CurrentUser() user: User) {
    return this.tournamentsService.cancel(id, user._id.toString(), dto.reason);
  }

  // Every change to the tournament (status, pitches, details; later teams,
  // payments and matches) arrives here as an event carrying the full public
  // snapshot. Guests may watch listed tournaments.
  //
  // Nest sends the SSE headers (no-cache, keep-alive, X-Accel-Buffering: no)
  // before this Observable runs, so problems — not allowed to see it, stream
  // full — arrive as one `error` event and the stream closes; no data is
  // sent. Nest unsubscribes when the viewer disconnects, which frees the slot.
  @GuestReadable()
  @Sse(':id/stream')
  stream(@Param('id') id: string, @CurrentUser() user: User | undefined): Observable<SseMessage> {
    const viewerId = user?._id.toString();
    const viewerKey = viewerId ?? `${GUEST_CONNECTION_PREFIX}${randomUUID()}`;

    return defer(() => this.tournamentsService.assertCanWatch(id, viewerId)).pipe(
      switchMap(() => {
        const check = this.tournamentEventService.canConnect(id, viewerKey);
        if (!check.allowed) throw new HttpException(check.reason ?? 'Connection not allowed', HttpStatus.TOO_MANY_REQUESTS);
        const connectionId = this.tournamentEventService.addConnection(id, viewerKey);
        return merge(
          this.tournamentEventService.updates().pipe(
            filter((event) => event.tournamentId === id),
            map((event) => event.json),
          ),
          this.tournamentEventService.heartbeat(),
        ).pipe(
          startWith(JSON.stringify({ type: 'connected', tournamentId: id, timestamp: Date.now() })),
          finalize(() => this.tournamentEventService.removeConnection(id, connectionId)),
        );
      }),
      map((data): SseMessage => ({ data })),
    );
  }
}
