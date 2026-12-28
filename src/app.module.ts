import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { UsersModule } from './users/users.module';
import { DatabaseModule } from './database/database.module';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { PassportModule } from '@nestjs/passport';
import { JwtModule } from '@nestjs/jwt';
import { AuthModule } from './auth/auth.module';
import { SetsModule } from './sets/sets.module';
import { SessionsModule } from './sessions/sessions.module';
import { MatchesModule } from './matches/matches.module';
import { LocationsModule } from './locations/locations.module';
import { ScheduleModule } from '@nestjs/schedule';
import { TournamentsModule } from './tournaments/tournaments.module';
import { StatsModule } from './stats/stats.module';
import { CaptainsModule } from './captains/captains.module';
import { LoggingInterceptor } from '@app/common';
import { BillingModule } from './billing/billing.module';
import { VerificationModule } from './verification/verification.module';
import { CacheModule } from './cache/cache.module';
import { NotificationsModule } from './notifications/notifications.module';
import { RedisModule } from './redis/redis.module';
import { BanksModule } from './banks/banks.module';
import { SettingsModule } from './settings/settings.module';
import { DeepLinksModule } from './deep-links/deep-links.module';
import { ClubsModule } from './clubs/clubs.module';
import { RefereesModule } from './referees/referees.module';
import { VotesModule } from './votes/votes.module';
import { BadgesModule } from './badges/badges.module';
import { LoggerModule } from 'nestjs-pino';
import { randomUUID } from 'node:crypto';

@Module({
  imports: [
    LoggerModule.forRoot({
      pinoHttp: {
        level: process.env.LOG_LEVEL || 'info',
        autoLogging: false,
        genReqId: (_request, response) => {
          const requestId = randomUUID();
          response.setHeader('x-request-id', requestId);
          return requestId;
        },
        redact: {
          paths: [
            'req.headers.authorization',
            'req.headers.cookie',
            'req.headers["set-cookie"]',
          ],
          censor: '[REDACTED]',
        },
      },
    }),
    ScheduleModule.forRoot(),
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
    }),
    PassportModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      useFactory: (configService: ConfigService) => ({
        secret: configService.get<string>('JWT_SECRET'),
        signOptions: {
          expiresIn: '1d',
        },
      }),
      inject: [ConfigService],
    }),
    DatabaseModule,
    AuthModule,
    UsersModule,
    SessionsModule,
    SetsModule,
    MatchesModule,
    LocationsModule,
    TournamentsModule,
    ClubsModule,
    StatsModule,
    CaptainsModule,
    BillingModule,
    VerificationModule,
    CacheModule,
    RedisModule,
    NotificationsModule,
    BanksModule,
    SettingsModule,
    DeepLinksModule,
    RefereesModule,
    VotesModule,
    BadgesModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    {
      provide: APP_INTERCEPTOR,
      useClass: LoggingInterceptor,
    },
  ],
})
export class AppModule {}
