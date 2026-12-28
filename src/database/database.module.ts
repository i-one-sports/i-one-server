import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MongooseModule, MongooseModuleOptions } from '@nestjs/mongoose';

// How long a query waits for a usable server (the primary, for writes)
// before failing. The driver's default is 30 s: during an outage every
// request then hangs for 30 s and the jobs pile up. 10 s still rides out a
// normal primary election (a few seconds) without failing requests.
export const SERVER_SELECTION_TIMEOUT_MS = 10_000;
// How long opening one connection (TCP + TLS) may take (default 30 s).
export const CONNECT_TIMEOUT_MS = 10_000;

export const databaseUri = (env: { get: (key: string) => string | undefined }, test = process.env.NODE_ENV === 'test'): string => {
  const key = test ? 'TEST_MONGODB_URI' : 'MONGODB_URI';
  const uri = env.get(key);
  // No fallback: starting against a default address would hide a missing
  // setting (and kept a password in the code).
  if (!uri) throw new Error(`${key} is not set`);
  return uri;
};

@Module({
  imports: [
    MongooseModule.forRootAsync({
      useFactory: (configService: ConfigService): MongooseModuleOptions => ({
        uri: databaseUri({ get: (key) => configService.get<string>(key) }),
        serverSelectionTimeoutMS: SERVER_SELECTION_TIMEOUT_MS,
        connectTimeoutMS: CONNECT_TIMEOUT_MS,
      }),
      inject: [ConfigService],
    }),
  ],
})
export class DatabaseModule {}
