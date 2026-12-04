import { Location, LocationSchema, Session, SessionSchema, Team, TeamSchema, Tournament, TournamentSchema, User, UserSchema } from '@app/common';
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { LocationRepository } from 'src/locations/locations.repository';
import { SessionRepository } from 'src/sessions/sessions.repository';
import { UserRepository } from 'src/users/users.repository';
import { NotificationsModule } from 'src/notifications/notifications.module';
import { TeamRepository } from './teams.repository';
import { TournamentRepository } from './tournaments.repository';
import { TournamentsService } from './tournaments.service';
import { TournamentStateService } from './tournament-state.service';
import { TournamentEventService } from './tournament-event.service';
import { TournamentsController } from './tournaments.controller';
import { PitchOwnerBookingsController } from './pitch-owner-bookings.controller';

@Module({
  imports: [
    NotificationsModule,
    MongooseModule.forFeature([
      { name: Tournament.name, schema: TournamentSchema },
      { name: Team.name, schema: TeamSchema },
      { name: Location.name, schema: LocationSchema },
      { name: Session.name, schema: SessionSchema },
      { name: User.name, schema: UserSchema },
    ]),
  ],
  controllers: [TournamentsController, PitchOwnerBookingsController],
  providers: [
    TournamentRepository,
    TeamRepository,
    LocationRepository,
    SessionRepository,
    UserRepository,
    TournamentsService,
    TournamentStateService,
    TournamentEventService,
  ],
  exports: [TournamentsService, TournamentStateService],
})
export class TournamentsModule {}
