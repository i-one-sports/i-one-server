import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { CurrentUser, User } from '@app/common';
import { JwtAuthGuard } from 'src/auth/guards/jwt.guard';
import { CastAwardVoteDto } from '../dto/awards.dto';
import { TournamentAwardsService } from './tournament-awards.service';

// Awards and voting (signed in: names players).
@Controller('tournaments/:id/awards')
@UseGuards(JwtAuthGuard)
export class TournamentAwardsController {
  constructor(private readonly awards: TournamentAwardsService) {}

  @Get()
  view(@Param('id') id: string, @CurrentUser() user: User) {
    return this.awards.view(id, user._id.toString());
  }

  @Post('vote')
  vote(@Param('id') id: string, @Body() dto: CastAwardVoteDto, @CurrentUser() user: User) {
    return this.awards.vote(id, user._id.toString(), dto.award, dto.nomineeId);
  }
}
