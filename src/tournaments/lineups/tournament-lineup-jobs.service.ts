import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { TournamentLineupsService } from './tournament-lineups.service';

// Every minute, on every instance (each lock is a guarded write and each
// reminder is deduped, so instances never double up): remind captains whose
// team sheet isn't in, and lock sheets at their deadline.
@Injectable()
export class TournamentLineupJobsService {
  private readonly logger = new Logger(TournamentLineupJobsService.name);
  private running = false;

  constructor(private readonly lineups: TournamentLineupsService) {}

  @Cron(CronExpression.EVERY_MINUTE, { name: 'tournament-lineups' })
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = new Date();
      await this.step('lock sheets', () => this.lineups.lockDue(now));
      await this.step('reminders', () => this.lineups.remind(now));
    } finally {
      this.running = false;
    }
  }

  private async step(name: string, run: () => Promise<unknown>): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.logger.error(`Tournament lineups job (${name}) failed: ${(error as Error).message}`);
    }
  }
}
