import { Body, Controller, Delete, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { CurrentUser, User } from '@app/common';
import { JwtAuthGuard } from 'src/auth/guards/jwt.guard';
import { GuestReadable } from 'src/auth/decorators/guest-readable.decorator';
import { TournamentTeamsService } from './tournament-teams.service';
import { TournamentEntriesService } from './tournament-entries.service';
import { EntryQuoteQueryDto, ExtendEntriesDto, JoinTeamDto, PayEntryDto, RegisterTeamDto } from './dto/team.dto';

// Team entries: register / join / leave / withdraw / pay, and the
// organiser's entry decisions. Every change is pushed on the tournament's
// live stream (GET /tournaments/:id/stream).
@Controller('tournaments/:id')
@UseGuards(JwtAuthGuard)
export class TeamsController {
  constructor(
    private readonly teams: TournamentTeamsService,
    private readonly entries: TournamentEntriesService,
  ) {}

  // Fixed paths before ':teamId'.
  @GuestReadable()
  @Get('teams')
  list(@Param('id') id: string) {
    return this.teams.list(id);
  }

  @Get('teams/mine')
  mine(@Param('id') id: string, @CurrentUser() user: User) {
    return this.teams.mine(id, user._id.toString());
  }

  @Post('teams')
  register(@Param('id') id: string, @Body() dto: RegisterTeamDto, @CurrentUser() user: User) {
    return this.teams.register(id, user._id.toString(), dto.name);
  }

  @Post('teams/join')
  join(@Param('id') id: string, @Body() dto: JoinTeamDto, @CurrentUser() user: User) {
    return this.teams.join(id, user._id.toString(), dto.code);
  }

  // Organiser: every ready team confirmed → the entry money is released to them.
  @Post('teams/confirm')
  confirm(@Param('id') id: string, @CurrentUser() user: User) {
    return this.entries.confirmTeams(id, user._id.toString());
  }

  @Delete('teams/:teamId/players/:userId')
  removePlayer(@Param('id') id: string, @Param('teamId') teamId: string, @Param('userId') userId: string, @CurrentUser() user: User) {
    return this.teams.removePlayer(id, teamId, user._id.toString(), userId);
  }

  @Delete('teams/:teamId')
  withdraw(@Param('id') id: string, @Param('teamId') teamId: string, @CurrentUser() user: User) {
    return this.teams.withdraw(id, teamId, user._id.toString());
  }

  @Get('teams/:teamId/pay/quote')
  quote(@Param('id') id: string, @Param('teamId') teamId: string, @Query() query: EntryQuoteQueryDto, @CurrentUser() user: User) {
    return this.teams.quote(id, teamId, user._id.toString(), query.amount);
  }

  @Post('teams/:teamId/pay')
  pay(@Param('id') id: string, @Param('teamId') teamId: string, @Body() dto: PayEntryDto, @CurrentUser() user: User) {
    return this.teams.pay(id, teamId, { _id: user._id, email: user.email }, dto.method, dto.amount);
  }

  // Organiser: every spot has a ready team — close entries now.
  @Post('close-entries')
  closeEntries(@Param('id') id: string, @CurrentUser() user: User) {
    return this.entries.closeEntries(id, user._id.toString());
  }

  // Organiser: entries closed short — give them more time.
  @Post('extend')
  extend(@Param('id') id: string, @Body() dto: ExtendEntriesDto, @CurrentUser() user: User) {
    return this.entries.extend(id, user._id.toString(), dto.closesAt);
  }
}
