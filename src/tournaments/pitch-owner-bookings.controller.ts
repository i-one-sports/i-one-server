import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { IsOwner, IsOwnerGuard, User } from '@app/common';
import { JwtAuthGuard } from 'src/auth/guards/jwt.guard';
import { TournamentsService } from './tournaments.service';
import { DeclineBookingDto, OwnerBookingsQueryDto } from './dto/tournament.dto';

// T05: a pitch owner's tournament booking requests. Each booking is one
// pitch for every day of the tournament; the price shown is the owner's own
// tournament price, paid to them directly by the organiser.
@Controller('pitch-owner/tournament-bookings')
@UseGuards(JwtAuthGuard, IsOwnerGuard)
export class PitchOwnerBookingsController {
  constructor(private readonly tournamentsService: TournamentsService) {}

  @Get()
  list(@IsOwner() user: User, @Query() query: OwnerBookingsQueryDto) {
    return this.tournamentsService.ownerBookings(user._id.toString(), query.status);
  }

  @Post(':bookingId/approve')
  approve(@Param('bookingId') bookingId: string, @IsOwner() user: User) {
    return this.tournamentsService.approveBooking(bookingId, user._id.toString());
  }

  @Post(':bookingId/decline')
  decline(@Param('bookingId') bookingId: string, @Body() dto: DeclineBookingDto, @IsOwner() user: User) {
    return this.tournamentsService.declineBooking(bookingId, user._id.toString(), dto.reason);
  }
}
