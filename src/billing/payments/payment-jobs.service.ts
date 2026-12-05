import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PaymentOrchestrator } from './payment.orchestrator';

// Every minute, on every instance (each step is atomic, so instances never
// double up): unpaid checkouts past their time are expired (each payment
// type sets its own time, e.g. passes 30 min), and refunds that stopped
// part-way are finished.
@Injectable()
export class PaymentJobsService {
  private readonly logger = new Logger(PaymentJobsService.name);
  private running = false;

  constructor(private readonly orchestrator: PaymentOrchestrator) {}

  @Cron(CronExpression.EVERY_MINUTE, { name: 'payments' })
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.orchestrator.expireStale().catch((error: Error) => this.logger.error(`Expiring checkouts failed: ${error.message}`));
      await this.orchestrator.continueRefunds().catch((error: Error) => this.logger.error(`Finishing refunds failed: ${error.message}`));
    } finally {
      this.running = false;
    }
  }
}
