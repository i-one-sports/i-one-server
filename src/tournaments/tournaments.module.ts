import { ClubsModule } from 'src/clubs/clubs.module';
import { PitchAvailabilityModule } from 'src/locations/availability/pitch-availability.module';
import {
  Location,
  LocationSchema,
  Session,
  SessionSchema,
  Team,
  TeamSchema,
  Tournament,
  TournamentAwardPoll,
  TournamentEntryRequest,
  TournamentEntryRequestSchema,
  TournamentAwardPollSchema,
  TournamentAwardVote,
  TournamentAwardVoteSchema,
  TournamentMatch,
  TournamentMatchSchema,
  TournamentReferee,
  TournamentRefereeSchema,
  TournamentSchema,
  User,
  UserSchema,
} from '@app/common';
import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { LocationRepository } from 'src/locations/locations.repository';
import { SessionRepository } from 'src/sessions/sessions.repository';
import { UserRepository } from 'src/users/users.repository';
import { NotificationsModule } from 'src/notifications/notifications.module';
import { BillingModule } from 'src/billing/billing.module';
import { SettingsModule } from 'src/settings/settings.module';
import { StatsModule } from 'src/stats/stats.module';
import { TournamentMatchRepository } from './fixtures/tournament-match.repository';
import { FixturesService } from './fixtures/fixtures.service';
import { TournamentPostponeService } from './fixtures/tournament-postpone.service';
import { TournamentFixturesController, TournamentMatchesController, TournamentRefereeInvitesController } from './fixtures/fixtures.controller';
import { TournamentRefereeRepository } from './referees/tournament-referee.repository';
import { TournamentRefereesService } from './referees/tournament-referees.service';
import { TournamentRecordingService } from './matches/tournament-recording.service';
import { TournamentResultsService } from './matches/tournament-results.service';
import { TournamentMatchEventService } from './matches/tournament-match-event.service';
import { TournamentStatsService } from './stats/tournament-stats.service';
import { TournamentAwardsService } from './awards/tournament-awards.service';
import { TournamentAwardsController } from './awards/tournament-awards.controller';
import { TournamentAwardPollRepository, TournamentAwardVoteRepository } from './awards/tournament-award.repository';
import { TournamentRecordingController, TournamentResultsController } from './matches/tournament-recording.controller';
import { TeamRepository } from './teams.repository';
import { TournamentRepository } from './tournaments.repository';
import { TournamentsService } from './tournaments.service';
import { TournamentApprovalsService } from './approvals/tournament-approvals.service';
import { PitchHoldsService } from './approvals/pitch-holds.service';
import { TournamentStateService } from './tournament-state.service';
import { TournamentEventService } from './tournament-event.service';
import { TournamentsController } from './tournaments.controller';
import { PitchOwnerBookingsController } from './pitch-owner-bookings.controller';
import { TeamEntryRequestsController, TeamsController } from './teams.controller';
import { TournamentEntryRequestRepository } from './entry-requests/tournament-entry-request.repository';
import { TournamentEntryRequestsService } from './entry-requests/tournament-entry-requests.service';
import { TournamentAnnouncer } from './tournament-announcer';
import { TournamentEntryHandler } from './tournament-entry.handler';
import { TournamentEntriesService } from './tournament-entries.service';
import { TournamentTeamsService } from './tournament-teams.service';
import { TournamentEntryJobsService } from './tournament-entry-jobs.service';
import { TournamentLineupsService } from './lineups/tournament-lineups.service';
import { TournamentLineupJobsService } from './lineups/tournament-lineup-jobs.service';
import { TournamentLineupsController } from './lineups/tournament-lineups.controller';

@Module({
  imports: [
    PitchAvailabilityModule,
    ClubsModule,
    NotificationsModule,
    BillingModule,
    SettingsModule,
    StatsModule,
    MongooseModule.forFeature([
      { name: Tournament.name, schema: TournamentSchema },
      { name: Team.name, schema: TeamSchema },
      { name: TournamentEntryRequest.name, schema: TournamentEntryRequestSchema },
      { name: TournamentMatch.name, schema: TournamentMatchSchema },
      { name: TournamentReferee.name, schema: TournamentRefereeSchema },
      { name: TournamentAwardPoll.name, schema: TournamentAwardPollSchema },
      { name: TournamentAwardVote.name, schema: TournamentAwardVoteSchema },
      { name: Location.name, schema: LocationSchema },
      { name: Session.name, schema: SessionSchema },
      { name: User.name, schema: UserSchema },
    ]),
  ],
  controllers: [
    TournamentsController,
    PitchOwnerBookingsController,
    TeamsController,
    TeamEntryRequestsController,
    TournamentFixturesController,
    TournamentRefereeInvitesController,
    TournamentMatchesController,
    TournamentRecordingController,
    TournamentResultsController,
    TournamentAwardsController,
    TournamentLineupsController,
  ],
  providers: [
    TournamentRepository,
    TeamRepository,
    TournamentEntryRequestRepository,
    TournamentEntryRequestsService,
    LocationRepository,
    SessionRepository,
    UserRepository,
    TournamentsService,
    TournamentApprovalsService,
    PitchHoldsService,
    TournamentStateService,
    TournamentEventService,
    TournamentAnnouncer,
    TournamentEntryHandler,
    TournamentEntriesService,
    TournamentTeamsService,
    TournamentEntryJobsService,
    TournamentMatchRepository,
    TournamentRefereeRepository,
    TournamentRefereesService,
    FixturesService,
    TournamentPostponeService,
    TournamentMatchEventService,
    TournamentResultsService,
    TournamentRecordingService,
    TournamentStatsService,
    TournamentAwardsService,
    TournamentAwardPollRepository,
    TournamentAwardVoteRepository,
    TournamentLineupsService,
    TournamentLineupJobsService,
  ],
  exports: [TournamentsService, TournamentStateService],
})
export class TournamentsModule {}
