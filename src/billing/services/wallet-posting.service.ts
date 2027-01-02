import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { ClientSession, Connection, Types } from 'mongoose';
import { CustomHttpException, PaymentMethod, PaymentType } from '@app/common';
import {
  Transaction,
  TransactionSource,
  TransactionStatus,
  TransactionType,
  WalletBucket,
} from '@app/common/schemas/transaction.schema';
import { Wallet, WALLET_KIND } from '@app/common/schemas/wallet.schema';
import { WalletRepository } from '../repositories/wallet.repository';
import { TransactionRepository } from '../repositories/transaction.repository';
import { LedgerRepository } from '../repositories/ledger.repository';

// One movement of money on one wallet. Several postings are applied together
// or not at all (see WalletPostingService.post).
export interface Posting {
  walletId: Types.ObjectId;
  type: TransactionType;
  amount: number; // kobo, > 0
  source: TransactionSource;
  // Unique across all transactions: posting the same reference twice is a
  // no-op, which makes every caller safe to retry.
  reference: string;
  bucket?: WalletBucket; // default BALANCE
  // Change to Wallet.earningsAvailable alongside this posting (+ on release,
  // − on withdrawal / return to held). A negative change needs that much.
  earnings?: number;
  description?: string;
  metadata?: Record<string, unknown>;
  initiatedBy?: Types.ObjectId;
  holdKey?: string;
  // For the row that is a payment's record.
  payment?: { paymentType: PaymentType; method: PaymentMethod; provider?: string; channel?: string };
  // A PENDING transaction this posting completes in place (provider
  // payments: the row written at checkout). Already completed → nothing done.
  completes?: Types.ObjectId;
}

export class InsufficientFundsError extends CustomHttpException {
  constructor(
    readonly walletId: Types.ObjectId,
    readonly shortfall: number,
    bucket: WalletBucket,
  ) {
    super(
      bucket === WalletBucket.HELD
        ? 'Not enough held money for this'
        : `Not enough in the wallet: ₦${(shortfall / 100).toLocaleString('en-NG')} short`,
      HttpStatus.PAYMENT_REQUIRED,
      { code: 'INSUFFICIENT_BALANCE', shortfall },
    );
  }
}

const FIELD: Record<WalletBucket, 'balance' | 'heldBalance'> = {
  [WalletBucket.BALANCE]: 'balance',
  [WalletBucket.HELD]: 'heldBalance',
};

const isDuplicateKey = (error: unknown) => (error as { code?: number })?.code === 11000;

// The one place that moves money between wallets for the payment
// orchestrator: every posting = wallet update + Transaction + LedgerEntry, and
// a set of postings commits in ONE MongoDB transaction (retried on write
// conflicts). Rules checked inside the same writes, so they hold under races:
//   - no wallet but i-One's goes below ₦0 (balance, held or earnings);
//   - a reference is posted once (unique index) — a retry returns what the
//     first run wrote.
@Injectable()
export class WalletPostingService {
  private readonly logger = new Logger(WalletPostingService.name);

  constructor(
    @InjectConnection() private readonly connection: Connection,
    private readonly wallets: WalletRepository,
    private readonly transactions: TransactionRepository,
    private readonly ledger: LedgerRepository,
  ) {}

  // Applies every posting or none. Pass `tx` to join a transaction the caller
  // already runs (the caller then owns commit/retry).
  async post(postings: Posting[], tx?: ClientSession): Promise<Transaction[]> {
    if (!postings.length) return [];
    for (const p of postings) {
      if (!Number.isInteger(p.amount) || p.amount <= 0) throw new Error(`Posting ${p.reference}: amount must be a positive whole number of kobo`);
    }
    if (tx) return this.apply(postings, tx);

    const done = await this.alreadyPosted(postings);
    if (done) return done;
    try {
      return await this.connection.transaction((session) => this.apply(postings, session));
    } catch (error) {
      // Someone posted the same reference first; nothing of ours committed.
      if (isDuplicateKey(error)) {
        const winner = await this.alreadyPosted(postings);
        if (winner) return winner;
      }
      throw error;
    }
  }

  // Runs `work` in one transaction (for callers that combine postings with
  // their own writes, e.g. a status change).
  inTransaction<T>(work: (tx: ClientSession) => Promise<T>): Promise<T> {
    return this.connection.transaction(work);
  }

  private async alreadyPosted(postings: Posting[]): Promise<Transaction[] | null> {
    const first = await this.transactions.findOne({ reference: postings[0].reference });
    if (!first || first.status !== TransactionStatus.SUCCESS) return null;
    return this.transactions
      .findRaw()
      .find({ reference: { $in: postings.map((p) => p.reference) } })
      .lean<Transaction[]>()
      .exec();
  }

  private async apply(postings: Posting[], session: ClientSession): Promise<Transaction[]> {
    const rows: Transaction[] = [];
    for (const p of postings) rows.push(await this.applyOne(p, session));
    return rows;
  }

  private async applyOne(p: Posting, session: ClientSession): Promise<Transaction> {
    const bucket = p.bucket ?? WalletBucket.BALANCE;
    const field = FIELD[bucket];
    const sign = p.type === TransactionType.CREDIT ? 1 : -1;
    const earnings = p.earnings ?? 0;

    // i-One's wallet may go below 0 (a foreign card's fee above what was
    // collected); no other wallet may, in any bucket.
    const guards: Record<string, unknown>[] = [];
    if (sign < 0) guards.push({ $or: [{ kind: WALLET_KIND.PLATFORM }, { [field]: { $gte: p.amount } }] });
    if (earnings < 0) guards.push({ earningsAvailable: { $gte: -earnings } });

    const updated = await this.wallets
      .findRaw()
      .findOneAndUpdate(
        { _id: p.walletId, ...(guards.length && { $and: guards }) },
        { $inc: { [field]: sign * p.amount, ...(earnings && { earningsAvailable: earnings }) } },
        { new: true, session },
      )
      .lean<Wallet>()
      .exec();
    if (!updated) throw await this.whyNot(p, bucket, session);

    const after = (bucket === WalletBucket.HELD ? updated.heldBalance : updated.balance) ?? 0;
    const row = {
      walletId: p.walletId,
      userId: updated.userId,
      type: p.type,
      amount: p.amount,
      balanceBefore: after - sign * p.amount,
      balanceAfter: after,
      status: TransactionStatus.SUCCESS,
      source: p.source,
      reference: p.reference,
      description: p.description ?? `${p.type === TransactionType.CREDIT ? 'Credit' : 'Debit'}: ${p.source}`,
      initiatedBy: p.initiatedBy,
      metadata: p.metadata,
      ...(bucket === WalletBucket.HELD && { bucket }),
      ...(p.holdKey && { holdKey: p.holdKey }),
      ...(p.payment && { paymentType: p.payment.paymentType, method: p.payment.method, provider: p.payment.provider }),
      ...(p.payment?.channel && { channel: p.payment.channel }),
    };

    let transaction: Transaction | null;
    if (p.completes) {
      transaction = await this.transactions
        .findRaw()
        .findOneAndUpdate({ _id: p.completes, status: TransactionStatus.PENDING }, { $set: row }, { new: true, session })
        .lean<Transaction>()
        .exec();
      // Not pending any more: someone completed it first. Throwing undoes our
      // wallet update; post() then returns the completed row.
      if (!transaction) throw Object.assign(new Error(`Payment ${p.reference} is no longer pending`), { code: 11000 });
    } else {
      transaction = await this.transactions.create(row, { session });
    }

    await this.ledger.create(
      {
        walletId: p.walletId,
        transactionId: transaction._id,
        type: p.type,
        amount: p.amount,
        balanceAfter: after,
        reason: `${bucket === WalletBucket.HELD ? 'held:' : ''}${p.source}${p.holdKey ? ` — ${p.holdKey}` : ''}`,
      },
      { session },
    );
    return transaction;
  }

  private async whyNot(p: Posting, bucket: WalletBucket, session: ClientSession): Promise<Error> {
    const wallet = await this.wallets.findRaw().findById(p.walletId).session(session).lean<Wallet>().exec();
    if (!wallet) return new CustomHttpException('Wallet not found', HttpStatus.NOT_FOUND);
    const have = bucket === WalletBucket.HELD ? wallet.heldBalance ?? 0 : wallet.balance;
    if (have < p.amount) return new InsufficientFundsError(p.walletId, p.amount - have, bucket);
    return new CustomHttpException('Not enough withdrawable earnings for this', HttpStatus.BAD_REQUEST, {
      code: 'INSUFFICIENT_EARNINGS',
      available: wallet.earningsAvailable ?? 0,
    });
  }

  // Held money still under `holdKey` on this wallet (credits − debits).
  async heldFor(walletId: Types.ObjectId, holdKey: string, session?: ClientSession): Promise<number> {
    const [row] = await this.transactions
      .findRaw()
      .aggregate<{ net: number }>([
        { $match: { walletId, holdKey, bucket: WalletBucket.HELD, status: TransactionStatus.SUCCESS } },
        { $group: { _id: null, net: { $sum: { $cond: [{ $eq: ['$type', TransactionType.CREDIT] }, '$amount', { $multiply: ['$amount', -1] }] } } } },
      ])
      .session(session ?? null);
    return row?.net ?? 0;
  }

  // Held money under `holdKey` becomes the wallet's own: spendable and, as
  // released earnings, withdrawable. Inside the caller's transaction. Returns
  // how much was released (0 when nothing was held).
  async release(walletId: Types.ObjectId, holdKey: string, reference: string, tx: ClientSession): Promise<number> {
    const amount = await this.heldFor(walletId, holdKey, tx);
    if (amount <= 0) return 0;
    await this.post(
      [
        { walletId, type: TransactionType.DEBIT, amount, source: TransactionSource.HELD_RELEASED, reference: `${reference}_OUT`, bucket: WalletBucket.HELD, holdKey },
        { walletId, type: TransactionType.CREDIT, amount, source: TransactionSource.HELD_RELEASED, reference, earnings: amount, metadata: { holdKey } },
      ],
      tx,
    );
    return amount;
  }

  // The opposite, for refunding after a release: `amount` goes back to held
  // under `holdKey` (taken from earnings first). Throws InsufficientFundsError
  // with the shortfall if the wallet no longer has it — never below ₦0.
  async returnToHeld(walletId: Types.ObjectId, amount: number, holdKey: string, reference: string, tx: ClientSession): Promise<void> {
    if (amount <= 0) return;
    const wallet = await this.wallets.findRaw().findById(walletId).session(tx).lean<Wallet>().exec();
    if (!wallet) throw new CustomHttpException('Wallet not found', HttpStatus.NOT_FOUND);
    if (wallet.balance < amount) throw new InsufficientFundsError(walletId, amount - wallet.balance, WalletBucket.BALANCE);
    await this.post(
      [
        {
          walletId,
          type: TransactionType.DEBIT,
          amount,
          source: TransactionSource.HELD_RETURNED,
          reference,
          earnings: -Math.min(wallet.earningsAvailable ?? 0, amount),
          metadata: { holdKey },
        },
        { walletId, type: TransactionType.CREDIT, amount, source: TransactionSource.HELD_RETURNED, reference: `${reference}_IN`, bucket: WalletBucket.HELD, holdKey },
      ],
      tx,
    );
  }

  // Amount of a posting by reference (0 if none), e.g. what was released.
  async amountOf(reference: string, tx?: ClientSession): Promise<number> {
    const row = await this.transactions.findRaw().findOne({ reference, status: TransactionStatus.SUCCESS }).session(tx ?? null).lean<Transaction>().exec();
    return row?.amount ?? 0;
  }
}
