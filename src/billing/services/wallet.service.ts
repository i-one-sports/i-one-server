import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  InternalServerErrorException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Types } from 'mongoose';
import { WalletRepository } from '../repositories/wallet.repository';
import { TransactionRepository } from '../repositories/transaction.repository';
import { LedgerRepository } from '../repositories/ledger.repository';
import { PaystackService } from '@app/common/providers/paystack.service';
import {
  TransactionType,
  TransactionStatus,
  TransactionSource,
} from '@app/common/schemas/transaction.schema';
import { Wallet, WALLET_KIND } from '@app/common/schemas/wallet.schema';
import { randomUUID } from 'crypto';

@Injectable()
export class WalletService {
  private readonly logger = new Logger(WalletService.name);

  constructor(
    private readonly walletRepository: WalletRepository,
    private readonly transactionRepository: TransactionRepository,
    private readonly ledgerRepository: LedgerRepository,
    private readonly paystackService: PaystackService,
    private readonly configService: ConfigService,
  ) {}

  // Called when a location owner's verification is approved. Creates an
  // OWNER wallet with zero balance — or turns the user's existing PLAYER
  // wallet (topped up before they became an owner) into their OWNER wallet,
  // balance kept.
  async createWallet(userId: Types.ObjectId): Promise<Wallet> {
    const existing = await this.walletRepository.findOne({ userId });
    if (existing) {
      if (existing.kind === WALLET_KIND.PLAYER) {
        const upgraded = await this.walletRepository.findOneAndUpdate({ _id: existing._id }, { kind: WALLET_KIND.OWNER });
        this.logger.log(`Wallet ${existing._id} upgraded from PLAYER to OWNER for user: ${userId}`);
        return upgraded;
      }
      this.logger.warn(`Wallet already exists for user: ${userId}`);
      return existing;
    }

    const wallet = await this.walletRepository.create({
      userId,
      balance: 0,
      status: 'ACTIVE',
      currency: 'NGN',
    });

    this.logger.log(`Created wallet: ${wallet._id} for user: ${userId}`);
    return wallet;
  }

  // The user's wallet, created on first use. Every user can have one: owners
  // get theirs on KYC approval (createWallet); anyone else gets a PLAYER wallet
  // here (top up and spend in the app, no withdrawals). Two requests racing
  // to create it end up with the same wallet (unique userId index).
  async getOrCreateWallet(userId: Types.ObjectId): Promise<Wallet> {
    const existing = await this.walletRepository.findOne({ userId, kind: { $ne: WALLET_KIND.PLATFORM } });
    if (existing) return existing;
    try {
      const created = await this.walletRepository.create({
        kind: WALLET_KIND.PLAYER,
        userId,
        balance: 0,
        status: 'ACTIVE',
        currency: 'NGN',
      });
      this.logger.log(`Created player wallet: ${created._id} for user: ${userId}`);
      return created;
    } catch (error: unknown) {
      if ((error as { code?: number }).code !== 11000) throw error;
      const winner = await this.walletRepository.findOne({ userId, kind: { $ne: WALLET_KIND.PLATFORM } });
      if (!winner) throw error;
      return winner;
    }
  }

  // i-One's own wallet (commission, processing-fee surplus, Paystack fees).
  // Created on first use; the partial unique index on kind guarantees there
  // is only ever one, even if two requests race to create it.
  async getPlatformWallet(): Promise<Wallet> {
    const existing = await this.walletRepository.findOne({ kind: WALLET_KIND.PLATFORM });
    if (existing) return existing;

    try {
      const created = await this.walletRepository.create({
        kind: WALLET_KIND.PLATFORM,
        balance: 0,
        status: 'ACTIVE',
        currency: 'NGN',
      } as any);
      this.logger.log(`Created platform wallet: ${created._id}`);
      return created;
    } catch (error: any) {
      if (error?.code !== 11000) throw error;
      return this.walletRepository.findOne({ kind: WALLET_KIND.PLATFORM });
    }
  }

  async findTransactionByReference(reference: string) {
    return this.transactionRepository.findOne({ reference });
  }

  // Successful CREDIT/DEBIT totals per source for one wallet — the breakdown
  // of the PLATFORM wallet (commission, reversals, fees collected/paid).
  async summarizeBySource(walletId: Types.ObjectId): Promise<Record<string, { credits: number; debits: number }>> {
    const rows = await this.transactionRepository.findRaw().aggregate([
      { $match: { walletId: new Types.ObjectId(walletId.toString()), status: TransactionStatus.SUCCESS } },
      { $group: { _id: { source: '$source', type: '$type' }, total: { $sum: '$amount' } } },
    ]);
    const summary: Record<string, { credits: number; debits: number }> = {};
    for (const r of rows) {
      const entry = (summary[r._id.source] ??= { credits: 0, debits: 0 });
      if (r._id.type === TransactionType.CREDIT) entry.credits += r.total;
      else entry.debits += r.total;
    }
    return summary;
  }

  // What i-One currently owes pitch owners: the sum of OWNER wallet balances
  // (wallets created before platform accounts have no `kind` — also owners).
  // Player balances are separate (totalHeldForPlayers).
  async totalOwedToOwners(): Promise<{ total: number; wallets: number }> {
    const [row] = await this.walletRepository.findRaw().aggregate([
      { $match: { $or: [{ kind: WALLET_KIND.OWNER }, { kind: { $exists: false } }] } },
      { $group: { _id: null, total: { $sum: '$balance' }, wallets: { $sum: 1 } } },
    ]);
    return { total: row?.total ?? 0, wallets: row?.wallets ?? 0 };
  }

  // Money players have topped up and not spent yet (spend-only wallets).
  async totalHeldForPlayers(): Promise<{ total: number; wallets: number }> {
    const [row] = await this.walletRepository.findRaw().aggregate([
      { $match: { kind: WALLET_KIND.PLAYER } },
      { $group: { _id: null, total: { $sum: '$balance' }, wallets: { $sum: 1 } } },
    ]);
    return { total: row?.total ?? 0, wallets: row?.wallets ?? 0 };
  }

  async getWalletByUserId(userId: string): Promise<Wallet> {
    const wallet = await this.walletRepository.findOne({
      userId: new Types.ObjectId(userId),
    });

    if (!wallet) throw new NotFoundException('Wallet not found');
    return wallet;
  }

  // Credits a wallet atomically: balance update + transaction record + ledger entry
  // all happen in one MongoDB transaction — if any step fails, nothing commits.
  //
  // The idempotency guard (reference uniqueness) prevents double-credits from
  // duplicate webhook deliveries. If the same reference arrives twice, the
  // WebhookEventRepository's unique index blocks it before we ever get here.
  async creditWallet(
    walletId: Types.ObjectId,
    amount: number,
    source: TransactionSource,
    reference: string,
    metadata?: Record<string, any>,
    sessionId?: Types.ObjectId,
    initiatedBy?: Types.ObjectId,
  ) {
    this.logger.log(`Crediting wallet: ${walletId}, amount: ${amount}, ref: ${reference}`);

    const existingTx = await this.transactionRepository.findOne({ reference });
    if (existingTx?.status === TransactionStatus.SUCCESS) {
      this.logger.warn(`Duplicate credit detected for reference: ${reference}`);
      return existingTx;
    }
    // existingTx may still be a PENDING placeholder created at checkout time
    // (e.g. initializeWalletFunding) — that's not a duplicate, it's the row
    // this credit is meant to complete. Fall through and credit normally,
    // updating that row in place below instead of inserting a second one
    // (reference has a unique index, so inserting would fail anyway).

    const wallet = await this.walletRepository.findOne({ _id: walletId });
    if (!wallet) throw new NotFoundException('Wallet not found');

    const session = await this.walletRepository.startTransaction();
    try {
      const balanceBefore = wallet.balance;
      const balanceAfter = balanceBefore + amount;

      const updatedWallet = await this.walletRepository.updateBalance(
        walletId.toString(),
        amount,
        balanceBefore,
        session,
      );

      if (!updatedWallet) {
        throw new InternalServerErrorException(
          'Balance update failed — concurrent modification detected',
        );
      }

      const transactionData = {
        walletId,
        userId: wallet.userId,
        type: TransactionType.CREDIT,
        amount,
        balanceBefore,
        balanceAfter,
        status: TransactionStatus.SUCCESS,
        source,
        reference,
        description: `Credit: ${source}`,
        sessionId,
        initiatedBy,
        metadata,
      };

      const transaction = existingTx
        ? await this.transactionRepository
            .findRaw()
            .findOneAndUpdate({ _id: existingTx._id }, transactionData, { session, new: true })
        : await this.transactionRepository.create(transactionData, { session });

      await this.ledgerRepository.create(
        {
          walletId,
          transactionId: transaction._id,
          type: 'CREDIT',
          amount,
          balanceAfter,
          reason: `${source}${sessionId ? ` — session ${sessionId}` : ''}`,
        },
        { session },
      );

      await session?.commitTransaction();
      this.logger.log(`Wallet credited: ${walletId}, new balance: ${balanceAfter}`);
      return transaction;
    } catch (error: any) {
      await session?.abortTransaction();
      // Another request posted this exact reference first (the unique index
      // on Transaction.reference stopped a second posting). Nothing was
      // applied here — the transaction rolled back — so return the posting
      // that won instead of failing.
      if (error?.code === 11000) {
        const winner = await this.transactionRepository.findOne({ reference });
        if (winner) return winner;
      }
      throw error;
    } finally {
      await session?.endSession();
    }
  }

  // Debits a wallet atomically — same three-write transaction as credit.
  async debitWallet(
    walletId: Types.ObjectId,
    amount: number,
    source: TransactionSource,
    reference: string,
    metadata?: Record<string, any>,
    initiatedBy?: Types.ObjectId,
  ) {
    this.logger.log(`Debiting wallet: ${walletId}, amount: ${amount}, ref: ${reference}`);

    const existingTx = await this.transactionRepository.findOne({ reference });
    if (existingTx) {
      this.logger.warn(`Duplicate debit detected for reference: ${reference}`);
      return existingTx;
    }

    const wallet = await this.walletRepository.findOne({ _id: walletId });
    if (!wallet) throw new NotFoundException('Wallet not found');

    // Owner wallets can't go negative. The PLATFORM wallet can: e.g. a
    // foreign card whose Paystack fee exceeds the processing fee collected.
    if (wallet.kind !== WALLET_KIND.PLATFORM && wallet.balance < amount) {
      throw new BadRequestException('Insufficient wallet balance');
    }

    const session = await this.walletRepository.startTransaction();
    try {
      const balanceBefore = wallet.balance;
      const balanceAfter = balanceBefore - amount;

      const updatedWallet = await this.walletRepository.updateBalance(
        walletId.toString(),
        -amount,
        balanceBefore,
        session,
      );

      if (!updatedWallet) {
        throw new InternalServerErrorException(
          'Balance update failed — concurrent modification detected',
        );
      }

      const transaction = await this.transactionRepository.create(
        {
          walletId,
          userId: wallet.userId,
          type: TransactionType.DEBIT,
          amount,
          balanceBefore,
          balanceAfter,
          status: TransactionStatus.SUCCESS,
          source,
          reference,
          description: `Debit: ${source}`,
          initiatedBy,
          metadata,
        },
        { session },
      );

      await this.ledgerRepository.create(
        {
          walletId,
          transactionId: transaction._id,
          type: 'DEBIT',
          amount,
          balanceAfter,
          reason: source,
        },
        { session },
      );

      await session?.commitTransaction();
      this.logger.log(`Wallet debited: ${walletId}, new balance: ${balanceAfter}`);
      return transaction;
    } catch (error: any) {
      await session?.abortTransaction();
      // Another request posted this exact reference first (the unique index
      // on Transaction.reference stopped a second posting). Nothing was
      // applied here — the transaction rolled back — so return the posting
      // that won instead of failing.
      if (error?.code === 11000) {
        const winner = await this.transactionRepository.findOne({ reference });
        if (winner) return winner;
      }
      throw error;
    } finally {
      await session?.endSession();
    }
  }

  async getTransactionHistory(walletId: string, page = 1, limit = 50) {
    const skip = (page - 1) * limit;

    const [transactions, total] = await Promise.all([
      this.transactionRepository
        .findRaw()
        .find({ walletId: new Types.ObjectId(walletId) })
        // Provider call records are for debugging in the database, not the app.
        .select('-apiCalls -apiRequest -apiResponse')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean()
        .exec(),
      this.transactionRepository
        .findRaw()
        .countDocuments({ walletId: new Types.ObjectId(walletId) }),
    ]);

    return { transactions, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  async getLedger(walletId: string, page = 1, limit = 50) {
    const skip = (page - 1) * limit;

    const [entries, total] = await Promise.all([
      this.ledgerRepository
        .findRaw()
        .find({ walletId: new Types.ObjectId(walletId) })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean()
        .exec(),
      this.ledgerRepository
        .findRaw()
        .countDocuments({ walletId: new Types.ObjectId(walletId) }),
    ]);

    return { entries, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } };
  }

  async getBalance(userId: string) {
    const wallet = await this.getWalletByUserId(userId);
    return { balance: wallet.balance, currency: wallet.currency };
  }
}
