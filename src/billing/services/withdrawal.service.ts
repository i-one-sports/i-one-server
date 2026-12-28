import { Injectable, Logger, NotFoundException, BadRequestException, ForbiddenException, HttpStatus } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { TransactionRepository } from '../repositories/transaction.repository';
import { CustomHttpException, maskAccountNumber } from '@app/common';
import { Transaction, TransactionType } from '@app/common/schemas/transaction.schema';
import { Wallet, WALLET_KIND } from '@app/common/schemas/wallet.schema';
import { SettingsService } from '../../settings/settings.service';
import { WalletPostingService } from './wallet-posting.service';
import { BankAccountRepository } from '../repositories/bank-account.repository';
import { BankAccount } from '@app/common/schemas/bank-account.schema';
import { WalletService } from './wallet.service';
import { PaystackService } from '@app/common/providers/paystack.service';
import { Types } from 'mongoose';
import { TransactionSource } from '@app/common/schemas/transaction.schema';
import { createHash, randomUUID } from 'crypto';

// Where a withdrawal's bank transfer is (Transaction.metadata.transferStatus).
// The wallet is debited when the withdrawal starts; FAILED and REVERSED mean
// the money came back to the wallet (once, WITHDRAWAL_RETURNED_<reference>).
export enum TRANSFER_STATUS {
  PENDING = 'PENDING',
  SUCCESS = 'SUCCESS',
  FAILED = 'FAILED',
  REVERSED = 'REVERSED',
}
const SETTLED = [TRANSFER_STATUS.SUCCESS, TRANSFER_STATUS.FAILED, TRANSFER_STATUS.REVERSED];
// A transfer still pending this long is checked with Paystack by the job.
const CHECK_AFTER_MS = 15 * 60 * 1000;
// …and flagged for a person after this long.
const STUCK_AFTER_MS = 24 * 60 * 60 * 1000;
const naira = (kobo: number) => `₦${(kobo / 100).toLocaleString('en-NG')}`;

// What the app may send as Idempotency-Key: one per withdrawal it means to
// make (e.g. a UUID made when the user confirms), reused on retries.
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{8,100}$/;

// The withdrawal's reference — also Paystack's transfer reference. With a key
// it's derived from it (per user), so a repeat of the same request finds the
// first withdrawal; without one it's random, as before.
export function withdrawalReference(userId: string, idempotencyKey?: string): string {
  if (!idempotencyKey) return `WITHDRAWAL_${randomUUID()}`;
  return `WITHDRAWAL_${createHash('sha256').update(`${userId}:${idempotencyKey}`).digest('hex').slice(0, 32)}`;
}

@Injectable()
export class WithdrawalService {
  private readonly logger = new Logger(WithdrawalService.name);

  constructor(
    private readonly bankAccountRepository: BankAccountRepository,
    private readonly walletService: WalletService,
    private readonly paystackService: PaystackService,
    private readonly posting: WalletPostingService,
    private readonly settings: SettingsService,
    private readonly transactions: TransactionRepository,
  ) {}

  // Pitch owners withdraw their balance. Anyone else only ever withdraws
  // released earnings (tournament entry fees after teams were confirmed) —
  // money they topped up stays spend-only — so they need some to hold a
  // bank account at all.
  async assertCanWithdraw(user: { _id: Types.ObjectId; isOwner?: boolean }): Promise<void> {
    if (user.isOwner === true) return;
    const wallet = await this.walletService.getOrCreateWallet(user._id);
    if ((wallet.earningsAvailable ?? 0) > 0 || (wallet.heldBalance ?? 0) > 0) return;
    throw new ForbiddenException('Only pitch owners and tournament organisers with entry fees can withdraw');
  }

  // What this wallet can withdraw right now.
  withdrawable(wallet: Wallet, isOwner: boolean): number {
    if (isOwner || wallet.kind === WALLET_KIND.OWNER) return wallet.balance;
    return Math.min(wallet.earningsAvailable ?? 0, wallet.balance);
  }

  async addBankAccount(
    userId: string,
    accountNumber: string,
    bankCode: string,
    bankName: string,
  ) {
    this.logger.log(`Adding bank account for user: ${userId}`);

    const wallet = await this.walletService.getWalletByUserId(userId);

    const resolvedAccount = await this.paystackService.resolveAccount(
      accountNumber,
      bankCode,
    );

    if (!resolvedAccount || !resolvedAccount.data) {
      throw new BadRequestException('Unable to verify bank account');
    }

    const accountName = resolvedAccount.data.account_name;

    const recipientData = await this.paystackService.createTransferRecipient(
      'nuban',
      accountName,
      accountNumber,
      bankCode,
    );

    const existingAccounts = await this.bankAccountRepository.find({
      userId: new Types.ObjectId(userId),
    });

    const isFirstAccount = existingAccounts.length === 0;

    // Paystack now holds the full number as the transfer recipient; we keep
    // only the last 4 (transfers use the recipient code alone).
    const bankAccount = await this.bankAccountRepository.create({
      userId: new Types.ObjectId(userId),
      accountNumber: maskAccountNumber(accountNumber),
      bankCode,
      bankName,
      accountName,
      paystackRecipientCode: recipientData.recipient_code,
      isDefault: isFirstAccount,
      status: 'ACTIVE',
    });

    this.logger.log(`Bank account added successfully for user: ${userId}`);

    return bankAccount;
  }

  async getBankAccounts(userId: string): Promise<BankAccount[]> {
    return await this.bankAccountRepository.find({
      userId: new Types.ObjectId(userId),
      status: 'ACTIVE',
    });
  }

  async getDefaultBankAccount(userId: string) {
    const defaultAccount = await this.bankAccountRepository.findOne({
      userId: new Types.ObjectId(userId),
      isDefault: true,
      status: 'ACTIVE',
    });

    if (!defaultAccount) {
      throw new NotFoundException('No default bank account found. Please add a bank account first.');
    }

    return defaultAccount;
  }

  async activatePendingBankAccounts(userId: string) {
    const pendingAccounts = await this.bankAccountRepository.find({
      userId: new Types.ObjectId(userId),
      status: 'PENDING',
    });

    if (pendingAccounts.length === 0) {
      return [];
    }

    const activeAccounts = await this.bankAccountRepository.find({
      userId: new Types.ObjectId(userId),
      status: 'ACTIVE',
    });

    const activatedAccounts = [];
    for (let index = 0; index < pendingAccounts.length; index += 1) {
      const account = pendingAccounts[index];
      const recipientData = await this.paystackService.createTransferRecipient(
        'nuban',
        account.accountName,
        account.accountNumber,
        account.bankCode,
      );

      const activated = await this.bankAccountRepository.findOneAndUpdate(
        { _id: account._id },
        {
          paystackRecipientCode: recipientData.recipient_code,
          accountNumber: maskAccountNumber(account.accountNumber),
          isDefault: activeAccounts.length === 0 && index === 0,
          status: 'ACTIVE',
        },
      );

      activatedAccounts.push(activated);
    }

    return activatedAccounts;
  }

  async setDefaultBankAccount(userId: string, bankAccountId: string) {
    await this.bankAccountRepository.findRaw().updateMany(
      { userId: new Types.ObjectId(userId) },
      { $set: { isDefault: false } },
    );

    const updatedAccount = await this.bankAccountRepository.findOneAndUpdate(
      {
        _id: new Types.ObjectId(bankAccountId),
        userId: new Types.ObjectId(userId),
      },
      { isDefault: true },
    );

    if (!updatedAccount) {
      throw new NotFoundException('Bank account not found');
    }

    return updatedAccount;
  }

  async withdrawFunds(
    userId: string,
    amount: number,
    bankAccountId?: string,
    reason?: string,
    isOwner = true,
    idempotencyKey?: string,
  ) {
    this.logger.log(`Processing withdrawal for user: ${userId}, amount: ${amount}`);

    // Same key again (a retry or a double tap): answer with the first
    // withdrawal, before any balance check — never a second debit or transfer.
    const reference = withdrawalReference(userId, idempotencyKey);
    if (idempotencyKey) {
      const existing = await this.withdrawal(reference);
      if (existing) return this.replay(existing, amount, bankAccountId);
    }

    const wallet = await this.walletService.getWalletByUserId(userId);
    const earningsOnly = !isOwner && wallet.kind !== WALLET_KIND.OWNER;

    if (earningsOnly) {
      const min = await this.settings.getOrganiserMinWithdrawal();
      if (amount < min) {
        throw new CustomHttpException(`The smallest withdrawal is ₦${(min / 100).toLocaleString('en-NG')}`, HttpStatus.BAD_REQUEST, { code: 'WITHDRAWAL_TOO_SMALL', min });
      }
      const available = this.withdrawable(wallet, false);
      if (amount > available) {
        throw new CustomHttpException(
          `You can withdraw up to ₦${(available / 100).toLocaleString('en-NG')} — released entry fees only; money you topped up can be spent in the app`,
          HttpStatus.BAD_REQUEST,
          { code: 'MORE_THAN_WITHDRAWABLE', available },
        );
      }
    } else if (wallet.balance < amount) {
      throw new BadRequestException('Insufficient balance');
    }

    let bankAccount;
    if (bankAccountId) {
      bankAccount = await this.bankAccountRepository.findOne({
        _id: new Types.ObjectId(bankAccountId),
        userId: new Types.ObjectId(userId),
        status: 'ACTIVE',
      });

      if (!bankAccount) {
        throw new NotFoundException('Bank account not found');
      }
    } else {
      bankAccount = await this.getDefaultBankAccount(userId);
    }

    if (!bankAccount.paystackRecipientCode) {
      throw new BadRequestException('Bank account is not properly configured');
    }

    // Marks this attempt's row: if a twin request with the same key commits
    // first, post() hands us its row and we must not start a second transfer.
    const attemptId = randomUUID();
    const meta = {
      attemptId,
      bankAccountId: bankAccount._id.toString(),
      accountNumber: bankAccount.accountNumber,
      bankName: bankAccount.bankName,
      transferStatus: TRANSFER_STATUS.PENDING,
      ...(earningsOnly && { earningsOnly: true }),
    };
    const bankView = { accountNumber: bankAccount.accountNumber, bankName: bankAccount.bankName, accountName: bankAccount.accountName };

    // The money is set aside first (taken from the wallet), then sent. The
    // write itself checks there's still enough (and, for organisers, enough
    // released earnings), so two withdrawals at once can't both spend it.
    const [row] = await this.posting.post([
      {
        walletId: wallet._id as Types.ObjectId,
        type: TransactionType.DEBIT,
        amount,
        source: TransactionSource.WITHDRAWAL,
        reference,
        ...(earningsOnly && { earnings: -amount }),
        metadata: meta,
        initiatedBy: new Types.ObjectId(userId),
      },
    ]);
    if (row?.metadata?.attemptId !== attemptId) {
      this.logger.warn(`Withdrawal ${reference} was already made by a twin request; answering with it`);
      return this.replay(row, amount, bankAccountId);
    }

    try {
      const transferData = await this.paystackService.initiateTransfer(amount, bankAccount.paystackRecipientCode, reference, reason || 'Withdrawal');
      this.logger.log(`Withdrawal initiated successfully: ${reference}`);
      return { message: 'Withdrawal request submitted successfully', reference, amount, status: TRANSFER_STATUS.PENDING, bankAccount: bankView, transferData };
    } catch (error: unknown) {
      this.logger.error(`Starting the transfer for withdrawal ${reference} failed: ${(error as Error)?.message}`);
      return this.afterStartFailed(reference, amount, bankView);
    }
  }

  // Paystack refused or didn't answer: was anything sent? Never sent → the
  // money goes straight back; sent or unknown → it stays on its way and the
  // webhook (or the check job) settles it.
  private async afterStartFailed(reference: string, amount: number, bankView: Record<string, string>) {
    let transfer: { status: string } | null;
    try {
      transfer = await this.paystackService.verifyTransfer(reference);
    } catch {
      return {
        message: "We're confirming this withdrawal with the bank. If it doesn't go through, the money comes back to your wallet.",
        reference,
        amount,
        status: TRANSFER_STATUS.PENDING,
        bankAccount: bankView,
      };
    }
    if (!transfer || ['failed', 'reversed', 'abandoned'].includes(transfer.status)) {
      await this.returnToWallet(reference, TRANSFER_STATUS.FAILED, 'The transfer could not be started');
      throw new CustomHttpException(
        `The withdrawal couldn't be sent — nothing left your account and your ${naira(amount)} is back in your wallet. Please try again later.`,
        HttpStatus.BAD_REQUEST,
        { code: 'WITHDRAWAL_FAILED', reference },
      );
    }
    if (transfer.status === 'success') await this.markSent(reference);
    return { message: 'Withdrawal request submitted successfully', reference, amount, status: TRANSFER_STATUS.PENDING, bankAccount: bankView };
  }

  // ─── Settling a withdrawal (webhooks and the check job) ─────────────────
  async markSent(reference: string): Promise<void> {
    const tx = await this.withdrawal(reference);
    if (!tx) return;
    const status = tx.metadata?.transferStatus;
    if (status === TRANSFER_STATUS.FAILED || status === TRANSFER_STATUS.REVERSED) {
      // Money was returned and also sent: needs a person (no automatic clawback).
      this.logger.error(`CRITICAL: withdrawal ${reference} reported sent after it was returned to the wallet — check with Paystack`);
      return;
    }
    await this.transactions
      .findRaw()
      .updateOne({ _id: tx._id }, { $set: { status: 'SUCCESS', 'metadata.transferStatus': TRANSFER_STATUS.SUCCESS, 'metadata.settledAt': new Date() } })
      .exec();
  }

  // The transfer failed or was reversed: the money comes back to the wallet —
  // once, whatever arrives twice — and an organiser can withdraw it again.
  async returnToWallet(reference: string, status: TRANSFER_STATUS.FAILED | TRANSFER_STATUS.REVERSED, reason: string): Promise<boolean> {
    const tx = await this.withdrawal(reference);
    if (!tx) return false;
    await this.posting.post([
      {
        walletId: tx.walletId,
        type: TransactionType.CREDIT,
        amount: tx.amount,
        source: TransactionSource.REFUND,
        reference: `WITHDRAWAL_RETURNED_${reference}`,
        ...(tx.metadata?.earningsOnly && { earnings: tx.amount }),
        description: `Withdrawal returned: ${reason}`,
        metadata: { withdrawal: reference, reason },
      },
    ]);
    await this.transactions
      .findRaw()
      .updateOne({ _id: tx._id }, { $set: { 'metadata.transferStatus': status, 'metadata.settledAt': new Date(), 'metadata.returnReason': reason } })
      .exec();
    this.logger.log(`Withdrawal ${reference} returned to the wallet (${reason})`);
    return true;
  }

  // Every 10 minutes: withdrawals still on their way after 15 minutes are
  // checked with Paystack (a lost webhook, or a start we couldn't confirm).
  @Cron(CronExpression.EVERY_10_MINUTES, { name: 'withdrawal-transfers' })
  async checkPendingTransfers(now = new Date()): Promise<void> {
    const pending = await this.transactions.findPendingWithdrawals(new Date(now.getTime() - CHECK_AFTER_MS), 50);
    for (const tx of pending) {
      try {
        const transfer = await this.paystackService.verifyTransfer(tx.reference);
        if (!transfer) await this.returnToWallet(tx.reference, TRANSFER_STATUS.FAILED, 'Paystack has no record of the transfer');
        else if (transfer.status === 'success') await this.markSent(tx.reference);
        else if (transfer.status === 'failed' || transfer.status === 'abandoned') await this.returnToWallet(tx.reference, TRANSFER_STATUS.FAILED, `Transfer ${transfer.status}`);
        else if (transfer.status === 'reversed') await this.returnToWallet(tx.reference, TRANSFER_STATUS.REVERSED, 'Transfer reversed');
        else if (now.getTime() - new Date(tx.createdAt ?? now).getTime() > STUCK_AFTER_MS) {
          this.logger.error(`Withdrawal ${tx.reference} has been ${transfer.status} at Paystack for over 24 hours — needs a person`);
        }
      } catch (error: unknown) {
        this.logger.warn(`Couldn't check withdrawal ${tx.reference} with Paystack: ${(error as Error)?.message}`);
      }
    }
  }

  // The answer to a repeated request: the first withdrawal as it stands now.
  private replay(existing: Transaction, amount: number, bankAccountId?: string) {
    const meta = existing.metadata ?? {};
    if (existing.amount !== amount || (bankAccountId && meta.bankAccountId !== bankAccountId)) {
      throw new CustomHttpException(
        'This Idempotency-Key was already used for a different withdrawal — use a new key for a new withdrawal',
        HttpStatus.CONFLICT,
        { code: 'IDEMPOTENCY_KEY_REUSED', reference: existing.reference },
      );
    }
    return {
      message: 'Withdrawal already submitted',
      reference: existing.reference,
      amount: existing.amount,
      status: (meta.transferStatus as TRANSFER_STATUS | undefined) ?? TRANSFER_STATUS.PENDING,
      bankAccount: { accountNumber: meta.accountNumber, bankName: meta.bankName },
      replayed: true,
    };
  }

  private async withdrawal(reference: string): Promise<Transaction | null> {
    return this.transactions.findOne({ reference, source: TransactionSource.WITHDRAWAL });
  }

  async deleteBankAccount(userId: string, bankAccountId: string) {
    const bankAccount = await this.bankAccountRepository.findOne({
      _id: new Types.ObjectId(bankAccountId),
      userId: new Types.ObjectId(userId),
    });

    if (!bankAccount) {
      throw new NotFoundException('Bank account not found');
    }

    if (bankAccount.isDefault) {
      const otherAccounts = await this.bankAccountRepository.find({
        userId: new Types.ObjectId(userId),
        _id: { $ne: new Types.ObjectId(bankAccountId) },
        status: 'ACTIVE',
      });

      if (otherAccounts.length > 0) {
        await this.bankAccountRepository.findOneAndUpdate(
          { _id: otherAccounts[0]._id },
          { isDefault: true },
        );
      }
    }

    await this.bankAccountRepository.findOneAndUpdate(
      { _id: new Types.ObjectId(bankAccountId) },
      { status: 'INACTIVE' },
    );

    return { message: 'Bank account deleted successfully' };
  }
}
