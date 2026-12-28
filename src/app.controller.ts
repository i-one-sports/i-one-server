import { Controller, Get, HttpStatus, Res } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import type { Response } from 'express';
import { AppService } from './app.service';

// The database check answers within this, even while the driver is still
// waiting for a server.
const DB_CHECK_TIMEOUT_MS = 5_000;

export interface DatabaseHealth {
  status: 'ok' | 'down';
  database: 'up' | 'down';
  // A writable primary: without one, writes and normal reads fail.
  primary: boolean;
  latencyMs: number;
}

@Controller()
export class AppController {
  constructor(
    private readonly appService: AppService,
    @InjectConnection() private readonly connection: Connection,
  ) {}

  @Get()
  getHello(): string {
    return this.appService.getHello();
  }

  // Process liveness only (kept as is: restarting the server doesn't help
  // when the database is down).
  @Get('/healthcheck')
  healthCheck(): string {
    return 'I-one server is up and running!';
  }

  // Can the server use the database right now? 200 when there's a writable
  // primary, 503 otherwise. For checking an outage, not for restarts.
  @Get('/healthcheck/db')
  async databaseHealth(@Res({ passthrough: true }) res: Response): Promise<DatabaseHealth> {
    const health = await this.checkDatabase();
    res.status(health.status === 'ok' ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE);
    return health;
  }

  async checkDatabase(): Promise<DatabaseHealth> {
    const started = Date.now();
    let timer: NodeJS.Timeout | undefined;
    try {
      const db = this.connection.db;
      if (!db) throw new Error('not connected');
      const hello = await Promise.race([
        db.admin().command({ hello: 1 }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('timed out')), DB_CHECK_TIMEOUT_MS);
        }),
      ]);
      const primary = hello.isWritablePrimary === true || typeof hello.primary === 'string';
      return { status: primary ? 'ok' : 'down', database: 'up', primary, latencyMs: Date.now() - started };
    } catch {
      return { status: 'down', database: 'down', primary: false, latencyMs: Date.now() - started };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
