import { PitchAvailabilityModule } from 'src/locations/availability/pitch-availability.module';
import { SetsModule } from 'src/sets/sets.module';
import {
  Location,
  LocationSchema,
  Match,
  MatchSchema,
  Session,
  SessionSchema,
  Tournament,
  TournamentSchema,
  User,
  UserSchema,
} from '@app/common';
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { SessionLifecycleService } from './session-lifecycle.service';
import { SessionsService } from './sessions.service';
import { SessionReminderService } from './session-reminder.service';
import { SessionsController } from './sessions.controller';
import { UserRepository } from 'src/users/users.repository';
import { LocationRepository } from 'src/locations/locations.repository';
import { MatchRepository } from 'src/matches/matches.repository';
import { SessionRepository } from './sessions.repository';
import { TournamentRepository } from 'src/tournaments/tournaments.repository';
import { CaptainsModule } from 'src/captains/captains.module';
import { BillingModule } from 'src/billing/billing.module';
import { NotificationsModule } from 'src/notifications/notifications.module';

@Module({
  imports: [
    PitchAvailabilityModule,
    MongooseModule.forFeature([
      { name: Session.name, schema: SessionSchema },
      { name: User.name, schema: UserSchema },
      { name: Location.name, schema: LocationSchema },
      { name: Match.name, schema: MatchSchema },
      { name: Tournament.name, schema: TournamentSchema },
    ]),
    CaptainsModule,
    BillingModule,
    NotificationsModule,
    SetsModule,
  ],
  controllers: [SessionsController],
  providers: [
    SessionsService,
    SessionReminderService,
    SessionLifecycleService,
    SessionRepository,
    UserRepository,
    LocationRepository,
    MatchRepository,
    TournamentRepository,
  ],
  exports: [SessionsService],
})
export class SessionsModule {}
