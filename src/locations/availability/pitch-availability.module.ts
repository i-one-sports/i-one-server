import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Location, LocationSchema, Tournament, TournamentSchema } from '@app/common';
import { Session, SessionSchema } from '@app/common/schemas/session.schema';
import { PitchAvailabilityService } from './pitch-availability.service';

// Its own small module so sessions, tournaments and locations can all use it
// without importing each other.
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Session.name, schema: SessionSchema },
      { name: Tournament.name, schema: TournamentSchema },
      { name: Location.name, schema: LocationSchema },
    ]),
  ],
  providers: [PitchAvailabilityService],
  exports: [PitchAvailabilityService],
})
export class PitchAvailabilityModule {}
