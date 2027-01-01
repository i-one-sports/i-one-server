import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Club, ClubSchema, Team, TeamSchema, Tournament, TournamentMatch, TournamentMatchSchema, TournamentSchema, User, UserSchema } from '@app/common';
import { TournamentMatchRepository } from 'src/tournaments/fixtures/tournament-match.repository';
import { TeamRepository } from 'src/tournaments/teams.repository';
import { TournamentRepository } from 'src/tournaments/tournaments.repository';
import { UserRepository } from 'src/users/users.repository';
import { ClubRepository } from './clubs.repository';
import { ClubsService } from './clubs.service';
import { ClubsController } from './clubs.controller';
import { NotificationsModule } from 'src/notifications/notifications.module';

@Module({
  imports: [
    NotificationsModule,
    MongooseModule.forFeature([
      { name: Club.name, schema: ClubSchema },
      { name: Team.name, schema: TeamSchema },
      { name: Tournament.name, schema: TournamentSchema },
      { name: TournamentMatch.name, schema: TournamentMatchSchema },
      { name: User.name, schema: UserSchema },
    ]),
  ],
  controllers: [ClubsController],
  providers: [ClubRepository, ClubsService, TeamRepository, TournamentRepository, TournamentMatchRepository, UserRepository],
  exports: [ClubRepository],
})
export class ClubsModule {}
