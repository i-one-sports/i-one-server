import { HttpStatus, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import {
  CustomHttpException,
  PaymentMethod,
  PaymentType,
  Team,
  Tournament,
  TournamentFeeMode,
  TournamentStatus,
  Transaction,
  TransactionSource,
} from '@app/common';
import { PaymentOrchestrator } from 'src/billing/payments/payment.orchestrator';
import { Bill, BillHandler, PaymentIntent } from 'src/billing/payments/payment.types';
import { PlatformPostingService } from 'src/billing/services/platform-posting.service';
import { WalletService } from 'src/billing/services/wallet.service';
import { TransactionRepository } from 'src/billing/repositories/transaction.repository';
import { TeamRepository } from './teams.repository';
import { TournamentRepository } from './tournaments.repository';
import { TournamentStateService } from './tournament-state.service';

// Smallest part of a pool one payment can cover (₦100), unless less is left.
export const MIN_CONTRIBUTION = 10_000;
// An unpaid card checkout keeps its share for this long (then the payment
// jobs expire it); closing waits for it.
export const CHECKOUT_HOLD_MS = 15 * 60 * 1000;

export const holdKeyFor = (tournamentId: Types.ObjectId | string) => `tournament:${tournamentId}`;

const conflict = (message: string, code: string, extra: Record<string, unknown> = {}) =>
  new CustomHttpException(message, HttpStatus.CONFLICT, { code, ...extra });
const bad = (message: string, code: string) => new CustomHttpException(message, HttpStatus.BAD_REQUEST, { code });
const naira = (kobo: number) => `₦${(kobo / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;

// The bill for a share of a team's entry fee (the team's pool). Example:
// ₦14,000 per team, a player pays ₦2,000 of it:
//   from the wallet ₦2,300 (₦2,000 + 15% commission), through Paystack ₦2,344.55
//   (+ processing fee). The organiser gets ₦2,000 HELD until they confirm
//   teams; i-One gets the commission.
// The share is set aside in the pool (reserved) when the bill is made, so
// two teammates can't both pay the last ₦2,000; given back if never paid.
@Injectable()
export class TournamentEntryHandler implements BillHandler, OnModuleInit {
  private readonly logger = new Logger(TournamentEntryHandler.name);
  readonly type = PaymentType.TOURNAMENT_ENTRY;
  readonly allowedMethods = [PaymentMethod.WALLET, PaymentMethod.PROVIDER];
  readonly checkoutTtlMs = CHECKOUT_HOLD_MS;

  constructor(
    private readonly orchestrator: PaymentOrchestrator,
    private readonly teams: TeamRepository,
    private readonly tournaments: TournamentRepository,
    private readonly transactions: TransactionRepository,
    private readonly wallets: WalletService,
    private readonly pricing: PlatformPostingService,
    private readonly state: TournamentStateService,
    @InjectConnection() private readonly connection: Connection,
  ) {}

  onModuleInit(): void {
    this.orchestrator.registerHandler(this);
  }

  // One payment at a time per player per team per amount: a double tap gets
  // the same card checkout (or a 409 while the first wallet payment runs).
  idempotencyKey(intent: PaymentIntent): string {
    return `tournament-entry:${intent.context?.teamId}:${intent.payer.userId}:${intent.amount}:${intent.method}`;
  }

  async assertCanPay(intent: PaymentIntent): Promise<void> {
    const { tournament, team } = await this.load(intent);
    if (tournament.entry.mode !== TournamentFeeMode.PER_TEAM || tournament.entry.amount <= 0) {
      throw bad('This tournament is free to enter', 'NOTHING_TO_PAY');
    }
    if (tournament.status !== TournamentStatus.OPEN || new Date(tournament.entry.closesAt) <= new Date()) {
      throw bad('Entries for this tournament are closed', 'ENTRIES_CLOSED');
    }
    if (!team.active) throw bad('This team is no longer in the tournament', 'TEAM_NOT_ACTIVE');
    if (!team.players.some((p) => p.equals(intent.payer.userId))) {
      throw new CustomHttpException('Only players in this team can pay its entry fee', HttpStatus.FORBIDDEN);
    }
    const left = team.pool.target - team.pool.paid - team.pool.reserved;
    if (left <= 0) {
      throw conflict(
        team.pool.reserved > 0 ? 'The rest of the fee is being paid by a teammate right now' : 'The entry fee is already paid',
        'POOL_COVERED',
        { left: 0 },
      );
    }
    if (!Number.isInteger(intent.amount) || intent.amount <= 0) throw bad('Enter an amount in kobo', 'INVALID_AMOUNT');
    if (intent.amount > left) throw conflict(`Only ${naira(left)} of the fee is left to pay`, 'MORE_THAN_LEFT', { left });
    if (intent.amount < Math.min(MIN_CONTRIBUTION, left)) {
      throw bad(`The smallest payment is ${naira(Math.min(MIN_CONTRIBUTION, left))}`, 'CONTRIBUTION_TOO_SMALL');
    }
  }

  async bill(intent: PaymentIntent): Promise<Bill> {
    const { tournament, team } = await this.load(intent);
    const quote = await this.quote(intent.amount, intent.method);
    const organiserWallet = await this.wallets.getOrCreateWallet(tournament.organizer);

    // Set the share aside; fails if a teammate took it a moment ago.
    if (!(await this.teams.reserve(team._id as Types.ObjectId, intent.amount))) {
      const fresh = await this.teams.findById(team._id as Types.ObjectId);
      const left = fresh ? Math.max(0, fresh.pool.target - fresh.pool.paid - fresh.pool.reserved) : 0;
      throw conflict(left ? `Only ${naira(left)} of the fee is left to pay` : 'The rest of the fee is being paid right now', 'MORE_THAN_LEFT', { left });
    }

    return {
      type: this.type,
      payerId: intent.payer.userId,
      base: intent.amount,
      commission: quote.commission,
      processingFee: quote.processingFee,
      total: quote.total,
      payeeWalletId: organiserWallet._id as Types.ObjectId,
      source: TransactionSource.TOURNAMENT_ENTRY,
      description: `${tournament.name} — ${team.name} entry`,
      hold: { key: holdKeyFor(tournament._id) },
      metadata: { tournamentId: tournament._id.toString(), teamId: team._id.toString() },
    };
  }

  // What paying `amount` of the pool costs by each method.
  async quote(amount: number, method: PaymentMethod) {
    const share = await this.pricing.priceShare(amount);
    if (method === PaymentMethod.WALLET) {
      return { amount, commission: share.commissionAmount, processingFee: 0, total: amount + share.commissionAmount };
    }
    return { amount, commission: share.commissionAmount, processingFee: share.processingFee, total: share.amount };
  }

  async releaseBill(bill: { base: number; metadata?: Record<string, unknown> }): Promise<void> {
    const teamId = bill.metadata?.teamId;
    if (!teamId) return;
    await this.teams.unreserve(new Types.ObjectId(String(teamId)), bill.base);
    await this.state.publish(new Types.ObjectId(String(bill.metadata?.tournamentId)), 'pool.updated');
  }

  // A card payment confirmed after its team left (withdrawn, dropped,
  // cancelled) is sent back in full instead of credited.
  async refuseReason(payment: Transaction): Promise<string | null> {
    const team = await this.teams.findById(new Types.ObjectId(String(payment.metadata?.teamId)));
    if (!team) return 'team not found';
    return team.active ? null : `team is ${team.status}`;
  }

  // Moves the share from reserved to paid (once per payment, in one
  // transaction with the marker), then READY if the fee is covered and the
  // squad is big enough.
  async onPaid(payment: Transaction): Promise<void> {
    const teamId = new Types.ObjectId(String(payment.metadata?.teamId));
    const tournamentId = new Types.ObjectId(String(payment.metadata?.tournamentId));
    await this.connection.transaction(async (tx) => {
      const marked = await this.transactions
        .findRaw()
        .updateOne({ _id: payment._id, 'metadata.poolAppliedAt': { $exists: false } }, { $set: { 'metadata.poolAppliedAt': new Date() } }, { session: tx })
        .exec();
      if (marked.modifiedCount === 1) await this.teams.applyPaid(teamId, payment.amount, tx);
    });
    const ready = await this.teams.markReadyIfComplete(teamId);
    await this.state.publish(tournamentId, ready ? 'team.confirmed' : 'pool.updated');
    if (ready) this.logger.log(`Team ${ready.name} (${teamId}) is ready for tournament ${tournamentId}`);
  }

  private async load(intent: PaymentIntent): Promise<{ tournament: Tournament; team: Team }> {
    const tournamentId = intent.context?.tournamentId;
    const teamId = intent.context?.teamId;
    if (!tournamentId || !teamId || !Types.ObjectId.isValid(tournamentId) || !Types.ObjectId.isValid(teamId)) {
      throw bad('Invalid id', 'INVALID_ID');
    }
    const [tournament, team] = await Promise.all([
      this.tournaments.findRaw().findById(tournamentId).lean<Tournament>().exec(),
      this.teams.findById(new Types.ObjectId(teamId)),
    ]);
    if (!tournament || !team || !team.tournamentId.equals(tournament._id)) {
      throw new CustomHttpException('Team not found', HttpStatus.NOT_FOUND);
    }
    return { tournament, team };
  }
}
