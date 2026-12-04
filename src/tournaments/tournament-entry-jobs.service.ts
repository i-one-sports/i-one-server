import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { TournamentEntriesService } from './tournament-entries.service';

// Every minute, on every instance (each step is atomic, so instances never
// double up): unpaid card checkouts expire, entries close on time, overdue
// decisions cancel, and refunds are worked through until none are left.
@Injectable()
export class TournamentEntryJobsService {
  private readonly logger = new Logger(TournamentEntryJobsService.name);
  private running = false;

  constructor(private readonly entries: TournamentEntriesService) {}

  @Cron(CronExpression.EVERY_MINUTE, { name: 'tournament-entries' })
  async tick(): Promise<void> {
    if (this.running) return; // the last run is still going on this instance
    this.running = true;
    try {
      const now = new Date();
      await this.step('expire checkouts', () => this.entries.expireCheckouts(now));
      await this.step('close entries', () => this.entries.closeDue(now));
      await this.step('overdue decisions', () => this.entries.cancelOverdue(now));
      await this.step('refunds', () => this.entries.processRefunds());
    } finally {
      this.running = false;
    }
  }

  private async step(name: string, run: () => Promise<unknown>): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.logger.error(`Tournament entries job (${name}) failed: ${(error as Error).message}`);
    }
  }
}
