import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import {
  CustomHttpException,
  PaymentType,
  Team,
  Tournament,
  TournamentStatus,
  TournamentTeamStatus,
} from '@app/common';
import { PaymentOrchestrator } from 'src/billing/payments/payment.orchestrator';
import { InsufficientFundsError, WalletPostingService } from 'src/billing/services/wallet-posting.service';
import { WalletService } from 'src/billing/services/wallet.service';
import { TransactionRepository } from 'src/billing/repositories/transaction.repository';
import { NOTIFICATION_TYPE } from 'src/notifications/notification.types';
import { Announcement, TournamentAnnouncer, formatNaira } from './tournament-announcer';
import { TournamentStateService } from './tournament-state.service';
import { TeamRepository } from './teams.repository';
import { TournamentRepository } from './tournaments.repository';
import { holdKeyFor } from './tournament-entry.handler';

const S = TournamentStatus;
// An unpaid card checkout keeps its share for this long; closing waits for it.
export const CHECKOUT_HOLD_MS = 15 * 60 * 1000;
// The organiser's time to decide when entries close short.
export const DECISION_WINDOW_MS = 24 * 60 * 60 * 1000;
// A new closing time must leave this long before the first match.
export const MIN_CLOSE_BEFORE_START_MS = 2 * 60 * 60 * 1000;

const bad = (message: string, code?: string) => new CustomHttpException(message, HttpStatus.BAD_REQUEST, code ? { code } : undefined);
const releasedRef = (id: Types.ObjectId) => `HELD_RELEASED_${id}`;
const returnedRef = (id: Types.ObjectId) => `HELD_RETURNED_${id}`;

// Entry deadlines and the entry money, for one tournament:
//   closing → teams not ready are dropped (refunded); full → TEAMS_LOCKED,
//             short → AWAITING_DECISION (24 h to extend or cancel)
//   confirm → the organiser's held entry money is released to them
//   cancel  → every remaining team refunded (entry + commission); after a
//             release the money is first taken back to held (O-1)
// Refunds themselves run per payment through the orchestrator, picked up
// by the jobs until every payment of every team that left is refunded.
@Injectable()
export class TournamentEntriesService {
  private readonly logger = new Logger(TournamentEntriesService.name);

  constructor(
    private readonly tournaments: TournamentRepository,
    private readonly teams: TeamRepository,
    private readonly state: TournamentStateService,
    private readonly announcer: TournamentAnnouncer,
    private readonly orchestrator: PaymentOrchestrator,
    private readonly posting: WalletPostingService,
    private readonly wallets: WalletService,
    private readonly transactions: TransactionRepository,
    @InjectConnection() private readonly connection: Connection,
  ) {}

  // ─── Organiser actions ───────────────────────────────────────────────────
  // Every spot taken by a ready team: no need to wait for the closing time.
  async closeEntries(id: string, userId: string): Promise<Tournament> {
    const t = await this.getOwned(id, userId);
    if (t.status !== S.OPEN) throw bad(`Entries can only be closed while open (this tournament is ${t.status})`);
    const active = await this.teams.findActive(t._id);
    const ready = active.filter((team) => team.status === TournamentTeamStatus.READY).length;
    if (ready < t.teamCount) {
      throw bad(`${ready} of ${t.teamCount} teams are ready — entries close by themselves at the closing time`, 'TEAMS_NOT_READY');
    }
    return this.state.transition(t._id, S.OPEN, S.TEAMS_LOCKED, { where: { registeredTeams: { $size: t.teamCount } } });
  }

  // Entries closed short: give them more time.
  async extend(id: string, userId: string, closesAt: Date): Promise<Tournament> {
    const t = await this.getOwned(id, userId);
    if (t.status !== S.AWAITING_DECISION) throw bad('Entries can only be extended when they closed without enough teams');
    if (Number.isNaN(closesAt.getTime()) || closesAt <= new Date()) throw bad('Pick a closing time in the future');
    if (closesAt.getTime() > new Date(t.startsAt).getTime() - MIN_CLOSE_BEFORE_START_MS) {
      throw bad('Entries must close at least 2 hours before the first match');
    }
    return this.state.transition(t._id, S.AWAITING_DECISION, S.OPEN, { set: { 'entry.closesAt': closesAt, decisionDeadline: null } });
  }

  // The organiser confirms the teams: the entry money held for them becomes
  // theirs (spendable and withdrawable). Once.
  async confirmTeams(id: string, userId: string): Promise<{ released: number }> {
    const t = await this.getOwned(id, userId);
    if (t.status !== S.TEAMS_LOCKED) throw bad('Teams can be confirmed once entries are closed and every spot is filled');
    if (t.fundsReleasedAt) throw new CustomHttpException('Teams are already confirmed', HttpStatus.CONFLICT);
    const wallet = await this.wallets.getOrCreateWallet(t.organizer);

    const released = await this.connection.transaction(async (tx) => {
      if (!(await this.tournaments.markFundsReleased(t._id, new Date(), tx))) {
        throw new CustomHttpException('Teams are already confirmed', HttpStatus.CONFLICT);
      }
      return this.posting.release(wallet._id as Types.ObjectId, holdKeyFor(t._id), releasedRef(t._id), tx);
    });

    await this.state.publish(t._id, 'details.updated');
    await this.notify(t, [{
      to: t.organizer,
      key: `tournament-funds-released:${t._id}`,
      title: `${t.name}: teams confirmed`,
      body: released ? `${formatNaira(released)} of entry fees is now in your wallet.` : 'Your teams are confirmed.',
      decision: 'Teams confirmed',
      reasonLine: released ? `${formatNaira(released)} of entry fees is now in your i-One wallet.` : 'Your teams are confirmed.',
      nextLine: 'You can withdraw it to your bank account from the wallet screen.',
    }]);
    return { released };
  }

  // Cancels with refunds (the organiser, or the decision deadline). After the
  // money was released it goes back to held first, in the same transaction:
  // if the organiser no longer has it all, nothing changes and they get a 402
  // with the shortfall to top up.
  async cancel(t: Tournament, reason: string): Promise<{ cancelled: Tournament; teams: Team[] }> {
    const wallet = t.fundsReleasedAt ? await this.wallets.getOrCreateWallet(t.organizer) : null;
    let result: { cancelled: Tournament; teams: Team[] };
    try {
      result = await this.connection.transaction(async (tx) => {
        if (wallet) {
          const released = await this.posting.amountOf(releasedRef(t._id), tx);
          await this.posting.returnToHeld(wallet._id as Types.ObjectId, released, holdKeyFor(t._id), returnedRef(t._id), tx);
        }
        const cancelled = await this.state.transition(t._id, t.status, S.CANCELLED, { tx, set: { cancelledReason: reason } });
        const teams = await this.teams.leave({ tournamentId: t._id }, TournamentTeamStatus.CANCELLED, { includeCommission: true, reason: 'Tournament cancelled' }, tx);
        return { cancelled, teams };
      });
    } catch (error) {
      if (error instanceof InsufficientFundsError) {
        throw new CustomHttpException(
          `Every team gets its entry fee back. Top up ${formatNaira(error.shortfall)} to your wallet, then cancel again.`,
          HttpStatus.PAYMENT_REQUIRED,
          { code: 'TOP_UP_TO_CANCEL', shortfall: error.shortfall },
        );
      }
      throw error;
    }

    await this.state.pitchesChanged(result.cancelled); // released: after the commit
    await this.state.publish(result.cancelled, 'status.changed');
    await this.notifyTeamsLeft(result.cancelled, result.teams, {
      decision: 'Tournament cancelled',
      reasonLine: `${result.cancelled.name} was cancelled (${reason}). Anything you paid is being refunded — entry and commission; card fees aren't refundable.`,
      nextLine: 'Card refunds take 3–10 working days; wallet refunds are instant.',
    });
    this.kickRefunds();
    return result;
  }

  // ─── Jobs ────────────────────────────────────────────────────────────────
  async closeDue(now = new Date()): Promise<number> {
    let closed = 0;
    for (const t of await this.tournaments.findDueToClose(now, 20)) {
      // Someone may be mid-checkout for the last share: wait for it (or for
      // the checkout to expire) before judging which teams are ready.
      if ((await this.teams.hasReservations(t._id)) && new Date(t.entry.closesAt).getTime() > now.getTime() - CHECKOUT_HOLD_MS) continue;
      try {
        await this.closeOne(t, now);
        closed++;
      } catch (error) {
        this.logger.error(`Closing entries for ${t._id} failed: ${(error as Error).message}`);
      }
    }
    return closed;
  }

  private async closeOne(t: Tournament, now: Date): Promise<void> {
    const dropped = await this.connection.transaction(async (tx) => {
      const removed = await this.teams.leave(
        { tournamentId: t._id, status: TournamentTeamStatus.FORMING },
        TournamentTeamStatus.DROPPED,
        { includeCommission: true, reason: 'Team not ready when entries closed' },
        tx,
      );
      await this.tournaments.releaseSlots(t._id, removed.map((team) => team._id as Types.ObjectId), tx);
      return removed;
    });

    const fresh = (await this.tournaments.findRaw().findById(t._id).lean<Tournament>().exec())!;
    const full = fresh.registeredTeams.length >= fresh.teamCount;
    const moved = await this.state
      .transition(t._id, S.OPEN, full ? S.TEAMS_LOCKED : S.AWAITING_DECISION, {
        ...(!full && { set: { decisionDeadline: new Date(now.getTime() + DECISION_WINDOW_MS) } }),
      })
      .catch(() => null); // another instance closed it first
    if (dropped.length) {
      await this.state.publish(t._id, 'registration.updated');
      await this.notifyTeamsLeft(fresh, dropped, {
        decision: 'Your team was removed',
        reasonLine: `Entries for ${fresh.name} closed before your team was ready (fee paid and enough players). Anything you paid is being refunded — entry and commission; card fees aren't refundable.`,
        nextLine: 'Card refunds take 3–10 working days; wallet refunds are instant.',
      });
      this.kickRefunds();
    }
    if (!moved) return;
    await this.notify(moved, [{
      to: moved.organizer,
      key: `tournament-entries-closed:${moved._id}:${new Date(t.entry.closesAt).getTime()}`,
      title: full ? `${moved.name}: entries closed` : `${moved.name}: not enough teams`,
      body: full ? 'Every spot is filled. Confirm your teams to receive the entry fees.' : `${fresh.registeredTeams.length} of ${fresh.teamCount} teams are ready. Extend entries or cancel within 24 hours.`,
      decision: full ? 'Entries closed' : 'Not enough teams',
      reasonLine: full
        ? 'Every spot is filled with a ready team.'
        : `${fresh.registeredTeams.length} of ${fresh.teamCount} teams are ready.`,
      nextLine: full
        ? 'Confirm your teams in the app to receive the entry fees.'
        : 'Extend entries or cancel within 24 hours, or the tournament is cancelled and every team refunded.',
    }]);
  }

  // The organiser didn't decide in time.
  async cancelOverdue(now = new Date()): Promise<number> {
    let cancelled = 0;
    for (const t of await this.tournaments.findDecisionOverdue(now, 20)) {
      try {
        await this.cancel(t, 'Not enough teams by the deadline');
        cancelled++;
      } catch (error) {
        this.logger.error(`Auto-cancel of ${t._id} failed: ${(error as Error).message}`);
      }
    }
    return cancelled;
  }

  // Card checkouts never paid: given back to their pool (after asking the provider).
  async expireCheckouts(now = new Date()): Promise<number> {
    const stale = await this.transactions.findStalePending(PaymentType.TOURNAMENT_ENTRY, new Date(now.getTime() - CHECKOUT_HOLD_MS), 50);
    let expired = 0;
    for (const tx of stale) {
      try {
        if ((await this.orchestrator.expire(tx.reference)) !== 'SKIPPED') expired++;
      } catch (error) {
        this.logger.error(`Expiring checkout ${tx.reference} failed: ${(error as Error).message}`);
      }
    }
    return expired;
  }

  // Refunds every payment of every team that left, then finishes any refund
  // that stopped part-way. Safe to run anywhere, any number of times.
  async processRefunds(): Promise<void> {
    for (const team of await this.teams.findWithRefundsPending(20)) {
      await this.refundTeam(team).catch((error: Error) => this.logger.error(`Refunds for team ${team._id} failed: ${error.message}`));
    }
    await this.orchestrator.continueRefunds();
  }

  async refundTeam(team: Team): Promise<void> {
    const teamId = (team._id as Types.ObjectId).toString();
    const includeCommission = team.refunds?.includeCommission ?? true;
    const reason = team.refunds?.reason ?? 'Team left the tournament';
    for (const payment of await this.transactions.findRefundableTeamPayments(teamId, 50)) {
      try {
        await this.orchestrator.refundPayment(
          payment.reference,
          { entry: payment.amount, commission: includeCommission ? Number(payment.metadata?.commission ?? 0) : 0 },
          reason,
        );
      } catch (error) {
        // Left claimed: continueRefunds() finishes it.
        this.logger.error(`Refund of ${payment.reference} failed: ${(error as Error).message}`);
      }
    }
    const left = await this.transactions.findRefundableTeamPayments(teamId, 1);
    if (!left.length && !(await this.transactions.teamHasOpenPayments(teamId))) await this.teams.refundsDone(team._id as Types.ObjectId);
  }

  // Starts refunds now rather than at the next job run. Never throws.
  kickRefunds(): void {
    void this.processRefunds().catch((error: Error) => this.logger.error(`Refund run failed: ${error.message}`));
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────
  private async getOwned(id: string, userId: string): Promise<Tournament> {
    if (!Types.ObjectId.isValid(id)) throw bad('Invalid id');
    const t = await this.tournaments.findRaw().findById(id).lean<Tournament>().exec();
    if (!t) throw new CustomHttpException('Tournament not found', HttpStatus.NOT_FOUND);
    if (t.organizer.toString() !== userId) throw new CustomHttpException('Only the organiser can do this', HttpStatus.FORBIDDEN);
    return t;
  }

  async notifyTeamsLeft(t: Tournament, teams: Team[], email: { decision: string; reasonLine: string; nextLine: string }): Promise<void> {
    const items = teams.flatMap((team) =>
      team.players.map((player) => ({
        to: player,
        key: `tournament-team-left:${team._id}:${player}`,
        title: `${t.name}: ${email.decision.toLowerCase()}`,
        body: email.reasonLine,
        ...email,
      })),
    );
    await this.notify(t, items);
  }

  private async notify(
    t: Tournament,
    items: Array<{ to: Types.ObjectId; key: string; title: string; body: string; decision: string; reasonLine: string; nextLine: string }>,
  ): Promise<void> {
    const announcements: Announcement[] = items.map((item) => ({
      to: item.to,
      type: NOTIFICATION_TYPE.TOURNAMENT_ENTRY_UPDATE,
      title: item.title,
      body: item.body,
      key: item.key,
      email: { decision: item.decision, reasonLine: item.reasonLine, nextLine: item.nextLine },
    }));
    await this.announcer.announce(t, announcements);
  }
}
