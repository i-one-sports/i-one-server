import { Body, Controller, Delete, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { CurrentUser, User } from '@app/common';
import { JwtAuthGuard } from 'src/auth/guards/jwt.guard';
import { GuestReadable } from 'src/auth/decorators/guest-readable.decorator';
import { ClubsService } from './clubs.service';
import { CreateClubDto, HandOverDto, JoinClubDto, UpdateClubDto } from './dto/club.dto';

// Teams that live on across tournaments ("Club" in code). Entering a
// tournament is under /tournaments/:id.
@Controller('teams')
@UseGuards(JwtAuthGuard)
export class ClubsController {
  constructor(private readonly clubs: ClubsService) {}

  // Fixed paths before ':teamId'.
  @Post()
  create(@Body() dto: CreateClubDto, @CurrentUser() user: User) {
    return this.clubs.create(user._id.toString(), dto);
  }

  @Get('mine')
  mine(@CurrentUser() user: User) {
    return this.clubs.mine(user._id.toString());
  }

  // Opened from https://<link-domain>/teams/join/:code, before joining.
  @GuestReadable()
  @Get('invite/:code')
  invite(@Param('code') code: string, @CurrentUser() user: User | undefined) {
    return this.clubs.invitePreview(code, user?._id.toString());
  }

  @Post('join')
  join(@Body() dto: JoinClubDto, @CurrentUser() user: User) {
    return this.clubs.join(user._id.toString(), dto.code);
  }

  @Get(':teamId')
  findOne(@Param('teamId') teamId: string, @CurrentUser() user: User) {
    return this.clubs.view(teamId, user._id.toString());
  }

  @Patch(':teamId')
  update(@Param('teamId') teamId: string, @Body() dto: UpdateClubDto, @CurrentUser() user: User) {
    return this.clubs.update(teamId, user._id.toString(), dto);
  }

  @Delete(':teamId/players/:userId')
  removePlayer(@Param('teamId') teamId: string, @Param('userId') userId: string, @CurrentUser() user: User) {
    return this.clubs.removePlayer(teamId, user._id.toString(), userId);
  }

  @Post(':teamId/captain')
  handOver(@Param('teamId') teamId: string, @Body() dto: HandOverDto, @CurrentUser() user: User) {
    return this.clubs.handOver(teamId, user._id.toString(), dto.userId);
  }

  @Post(':teamId/invite/reset')
  resetInvite(@Param('teamId') teamId: string, @CurrentUser() user: User) {
    return this.clubs.resetInvite(teamId, user._id.toString());
  }

  @Delete(':teamId')
  archive(@Param('teamId') teamId: string, @CurrentUser() user: User) {
    return this.clubs.archive(teamId, user._id.toString());
  }
}
