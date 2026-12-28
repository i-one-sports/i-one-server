import { Body, Controller, Get, Param, Put, UseGuards } from '@nestjs/common';
import { CurrentUser, User } from '@app/common';
import { JwtAuthGuard } from 'src/auth/guards/jwt.guard';
import { SubmitLineupDto } from '../dto/lineup.dto';
import { TournamentLineupsService } from './tournament-lineups.service';

// Team sheets: each captain picks starters and subs for every match.
@Controller('tournaments/:id')
@UseGuards(JwtAuthGuard)
export class TournamentLineupsController {
  constructor(private readonly lineups: TournamentLineupsService) {}

  // Captain: my sheet, my squad to pick from, and the deadline.
  @Get('matches/:matchId/lineup')
  mine(@Param('id') id: string, @Param('matchId') matchId: string, @CurrentUser() user: User) {
    return this.lineups.mine(id, matchId, user._id.toString());
  }

  // Captain: submit or change the sheet until 30 minutes before kick-off.
  @Put('matches/:matchId/lineup')
  submit(@Param('id') id: string, @Param('matchId') matchId: string, @Body() dto: SubmitLineupDto, @CurrentUser() user: User) {
    return this.lineups.submit(id, matchId, user._id.toString(), dto.starters, dto.subs ?? []);
  }

  // Anyone signed in: both sheets, as soon as each is in.
  @Get('matches/:matchId/lineups')
  both(@Param('id') id: string, @Param('matchId') matchId: string) {
    return this.lineups.both(id, matchId);
  }

  // Organiser: upcoming matches still missing a sheet.
  @Get('lineups/pending')
  pending(@Param('id') id: string, @CurrentUser() user: User) {
    return this.lineups.pending(id, user._id.toString());
  }
}
