import { Body, Controller, Delete, Get, Param, Post, Put, UseGuards } from '@nestjs/common';
import { CurrentUser, User } from '@app/common';
import { JwtAuthGuard } from 'src/auth/guards/jwt.guard';
import { GuestReadable } from 'src/auth/decorators/guest-readable.decorator';
import { FixturesService } from './fixtures.service';
import { TournamentRefereesService } from '../referees/tournament-referees.service';
import { AssignTournamentRefereeDto, DeviceTournamentRefereeDto, InviteTournamentRefereeDto } from '../dto/referee.dto';

// Fixtures and referees of a tournament.
@Controller('tournaments/:id')
@UseGuards(JwtAuthGuard)
export class TournamentFixturesController {
  constructor(
    private readonly fixtures: FixturesService,
    private readonly referees: TournamentRefereesService,
  ) {}

  // Organiser: seed the teams and make the fixtures (again, until published).
  @Post('fixtures/generate')
  generate(@Param('id') id: string, @CurrentUser() user: User) {
    return this.fixtures.generate(id, user._id.toString());
  }

  // Organiser: every pitch has a referee → SCHEDULED, players told their first match.
  @Post('schedule/publish')
  publish(@Param('id') id: string, @CurrentUser() user: User) {
    return this.fixtures.publish(id, user._id.toString());
  }

  @GuestReadable()
  @Get('fixtures')
  list(@Param('id') id: string, @CurrentUser() user: User | undefined) {
    return this.fixtures.list(id, user?._id.toString());
  }

  @GuestReadable()
  @Get('bracket')
  bracket(@Param('id') id: string, @CurrentUser() user: User | undefined) {
    return this.fixtures.bracket(id, user?._id.toString());
  }

  @Get('referees')
  roster(@Param('id') id: string, @CurrentUser() user: User) {
    return this.referees.roster(id, user._id.toString());
  }

  // Organiser picks an i-One user to referee a pitch on their own phone.
  @Post('referees/invite')
  invite(@Param('id') id: string, @Body() dto: InviteTournamentRefereeDto, @CurrentUser() user: User) {
    return this.referees.invite(id, user._id.toString(), dto.bookingId, dto.userId);
  }

  // Organiser or a captain: a guest referees on their phone.
  @Post('referees/device')
  device(@Param('id') id: string, @Body() dto: DeviceTournamentRefereeDto, @CurrentUser() user: User) {
    return this.referees.addOnDevice(id, user._id.toString(), dto.bookingId, dto.guestName, dto.guestPhone);
  }

  @Delete('referees/:refereeId')
  remove(@Param('id') id: string, @Param('refereeId') refereeId: string, @CurrentUser() user: User) {
    return this.referees.remove(id, user._id.toString(), refereeId);
  }
}

@Controller('tournament-referees')
@UseGuards(JwtAuthGuard)
export class TournamentRefereeInvitesController {
  constructor(private readonly referees: TournamentRefereesService) {}

  @Get('mine')
  mine(@CurrentUser() user: User) {
    return this.referees.mine(user._id.toString());
  }

  @Post(':refereeId/accept')
  accept(@Param('refereeId') refereeId: string, @CurrentUser() user: User) {
    return this.referees.respond(refereeId, user._id.toString(), true);
  }

  @Post(':refereeId/decline')
  decline(@Param('refereeId') refereeId: string, @CurrentUser() user: User) {
    return this.referees.respond(refereeId, user._id.toString(), false);
  }
}

@Controller('tournament-matches')
@UseGuards(JwtAuthGuard)
export class TournamentMatchesController {
  constructor(
    private readonly fixtures: FixturesService,
    private readonly referees: TournamentRefereesService,
  ) {}

  @GuestReadable()
  @Get(':matchId')
  detail(@Param('matchId') matchId: string, @CurrentUser() user: User | undefined) {
    return this.fixtures.match(matchId, user?._id.toString());
  }

  // Swap the match's referee (as PUT /matches/:matchId/referee for sessions).
  @Put(':matchId/referee')
  assign(@Param('matchId') matchId: string, @Body() dto: AssignTournamentRefereeDto, @CurrentUser() user: User) {
    return this.referees.swapMatchReferee(matchId, user._id.toString(), dto.refereeId ?? null);
  }

  @Delete(':matchId/referee')
  unassign(@Param('matchId') matchId: string, @CurrentUser() user: User) {
    return this.referees.swapMatchReferee(matchId, user._id.toString(), null);
  }
}
