import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser, User } from '@app/common';
import { JwtAuthGuard } from 'src/auth/guards/jwt.guard';
import { GuestReadable } from 'src/auth/decorators/guest-readable.decorator';
import { TournamentTeamsService } from './tournament-teams.service';
import { TournamentEntriesService } from './tournament-entries.service';
import { TournamentEntryRequestsService } from './entry-requests/tournament-entry-requests.service';
import {
  AskCaptainDto,
  EditSquadDto,
  EnterTournamentDto,
  EntryQuoteQueryDto,
  ExtendEntriesDto,
  JoinTeamDto,
  PayEntryDto,
  RegisterTeamDto,
} from './dto/team.dto';

// Team entries: a team's captain enters it (with a squad), edits the squad,
// withdraws; players pay; the organiser's entry decisions. Every change is
// pushed on the tournament's live stream (GET /tournaments/:id/stream).
//
// `…/entries/…` is the current API. `…/teams/…` paths are kept for one
// release for older apps (same handlers; POST …/teams and …/teams/join are
// the old register-in-tournament flow).
@Controller('tournaments/:id')
@UseGuards(JwtAuthGuard)
export class TeamsController {
  constructor(
    private readonly teams: TournamentTeamsService,
    private readonly entries: TournamentEntriesService,
    private readonly requests: TournamentEntryRequestsService,
  ) {}

  // ─── Entries ─────────────────────────────────────────────────────────────
  // Fixed paths before ':entryId'.
  @GuestReadable()
  @Get(['entries', 'teams'])
  list(@Param('id') id: string) {
    return this.teams.list(id);
  }

  @Get(['entries/mine', 'teams/mine'])
  mine(@Param('id') id: string, @CurrentUser() user: User) {
    return this.teams.mine(id, user._id.toString());
  }

  // Captain only: enter a team with a squad of its players.
  @Post('entries')
  enter(@Param('id') id: string, @Body() dto: EnterTournamentDto, @CurrentUser() user: User) {
    return this.teams.enter(id, user._id.toString(), dto.teamId, dto.playerIds);
  }

  // Deprecated (older apps): register a new team inside the tournament.
  @Post('teams')
  register(@Param('id') id: string, @Body() dto: RegisterTeamDto, @CurrentUser() user: User) {
    return this.teams.register(id, user._id.toString(), dto.name);
  }

  // Deprecated (older apps): join an entry's squad with its code.
  @Post('teams/join')
  join(@Param('id') id: string, @Body() dto: JoinTeamDto, @CurrentUser() user: User) {
    return this.teams.join(id, user._id.toString(), dto.code);
  }

  // Organiser: every ready team confirmed → the entry money is released to them.
  @Post(['entries/confirm', 'teams/confirm'])
  confirm(@Param('id') id: string, @CurrentUser() user: User) {
    return this.entries.confirmTeams(id, user._id.toString());
  }

  @Patch('entries/:entryId/squad')
  editSquad(@Param('id') id: string, @Param('entryId') entryId: string, @Body() dto: EditSquadDto, @CurrentUser() user: User) {
    return this.teams.editSquad(id, entryId, user._id.toString(), dto.add ?? [], dto.remove ?? []);
  }

  @Delete(['entries/:entryId/players/:userId', 'teams/:entryId/players/:userId'])
  removePlayer(@Param('id') id: string, @Param('entryId') entryId: string, @Param('userId') userId: string, @CurrentUser() user: User) {
    return this.teams.removePlayer(id, entryId, user._id.toString(), userId);
  }

  @Delete(['entries/:entryId', 'teams/:entryId'])
  withdraw(@Param('id') id: string, @Param('entryId') entryId: string, @CurrentUser() user: User) {
    return this.teams.withdraw(id, entryId, user._id.toString());
  }

  @Get(['entries/:entryId/pay/quote', 'teams/:entryId/pay/quote'])
  quote(@Param('id') id: string, @Param('entryId') entryId: string, @Query() query: EntryQuoteQueryDto, @CurrentUser() user: User) {
    return this.teams.quote(id, entryId, user._id.toString(), query.amount);
  }

  @Post(['entries/:entryId/pay', 'teams/:entryId/pay'])
  pay(@Param('id') id: string, @Param('entryId') entryId: string, @Body() dto: PayEntryDto, @CurrentUser() user: User) {
    return this.teams.pay(id, entryId, { _id: user._id, email: user.email }, dto.method, dto.amount);
  }

  // ─── Asking the captain ──────────────────────────────────────────────────
  @Post('entry-requests')
  ask(@Param('id') id: string, @Body() dto: AskCaptainDto, @CurrentUser() user: User) {
    return this.requests.ask(id, user._id.toString(), dto.teamId, dto.note);
  }

  @Post('entry-requests/:requestId/decline')
  decline(@Param('id') id: string, @Param('requestId') requestId: string, @CurrentUser() user: User) {
    return this.requests.decline(id, requestId, user._id.toString());
  }

  // ─── Organiser ───────────────────────────────────────────────────────────
  // Every spot has a ready team — close entries now.
  @Post('close-entries')
  closeEntries(@Param('id') id: string, @CurrentUser() user: User) {
    return this.entries.closeEntries(id, user._id.toString());
  }

  // Entries closed short — give them more time.
  @Post('extend')
  extend(@Param('id') id: string, @Body() dto: ExtendEntriesDto, @CurrentUser() user: User) {
    return this.entries.extend(id, user._id.toString(), dto.closesAt);
  }
}

// Captain: requests from the team's players to enter tournaments.
@Controller('teams')
@UseGuards(JwtAuthGuard)
export class TeamEntryRequestsController {
  constructor(private readonly requests: TournamentEntryRequestsService) {}

  @Get(':teamId/entry-requests')
  list(@Param('teamId') teamId: string, @CurrentUser() user: User) {
    return this.requests.listForClub(teamId, user._id.toString());
  }
}
