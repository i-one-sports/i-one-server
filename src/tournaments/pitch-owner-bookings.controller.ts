import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { IsOwner, IsOwnerGuard, User } from '@app/common';
import { JwtAuthGuard } from 'src/auth/guards/jwt.guard';
import { TournamentsService } from './tournaments.service';
import { TournamentApprovalsService } from './approvals/tournament-approvals.service';
import { DecideBookingDto, DeclineBookingDto, OwnerBookingsQueryDto } from './dto/tournament.dto';

// T05: a pitch owner's tournament booking requests. Each booking is one
// pitch for the days the organiser asked there, each day answered on its
// own; the price shown is the owner's own tournament price, paid to them
// directly by the organiser.
@Controller('pitch-owner/tournament-bookings')
@UseGuards(JwtAuthGuard, IsOwnerGuard)
export class PitchOwnerBookingsController {
  constructor(
    private readonly tournamentsService: TournamentsService,
    private readonly approvals: TournamentApprovalsService,
  ) {}

  @Get()
  list(@IsOwner() user: User, @Query() query: OwnerBookingsQueryDto) {
    return this.tournamentsService.ownerBookings(user._id.toString(), query.status);
  }

  // The Tournament Request screen: approve, decline or suggest other hours
  // for each day still waiting, in one call.
  @Post(':bookingId/decide')
  decide(@Param('bookingId') bookingId: string, @Body() dto: DecideBookingDto, @IsOwner() user: User) {
    return this.approvals.decide(bookingId, user._id.toString(), dto.days);
  }

  // "Approve all".
  @Post(':bookingId/approve')
  approve(@Param('bookingId') bookingId: string, @IsOwner() user: User) {
    return this.approvals.approveAll(bookingId, user._id.toString());
  }

  // "Decline all", one reason for every day.
  @Post(':bookingId/decline')
  decline(@Param('bookingId') bookingId: string, @Body() dto: DeclineBookingDto, @IsOwner() user: User) {
    return this.approvals.declineAll(bookingId, user._id.toString(), dto.reason);
  }
}
