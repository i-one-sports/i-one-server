import { Injectable, Logger, NotFoundException, BadRequestException, ForbiddenException, HttpStatus } from '@nestjs/common';
import { CustomHttpException } from '@app/common';
import { TransactionType } from '@app/common/schemas/transaction.schema';
import { Wallet, WALLET_KIND } from '@app/common/schemas/wallet.schema';
import { SettingsService } from '../../settings/settings.service';
import { WalletPostingService } from './wallet-posting.service';
import { BankAccountRepository } from '../repositories/bank-account.repository';
import { BankAccount } from '@app/common/schemas/bank-account.schema';
import { WalletService } from './wallet.service';
import { PaystackService } from '@app/common/providers/paystack.service';
import { Types } from 'mongoose';
import { TransactionSource } from '@app/common/schemas/transaction.schema';
import { randomUUID } from 'crypto';

@Injectable()
export class WithdrawalService {
  private readonly logger = new Logger(WithdrawalService.name);

  constructor(
    private readonly bankAccountRepository: BankAccountRepository,
    private readonly walletService: WalletService,
    private readonly paystackService: PaystackService,
    private readonly posting: WalletPostingService,
    private readonly settings: SettingsService,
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

    const bankAccount = await this.bankAccountRepository.create({
      userId: new Types.ObjectId(userId),
      accountNumber,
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
  ) {
    this.logger.log(`Processing withdrawal for user: ${userId}, amount: ${amount}`);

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

    const reference = `WITHDRAWAL_${randomUUID()}`;

    try {
      const meta = {
        bankAccountId: bankAccount._id.toString(),
        accountNumber: bankAccount.accountNumber,
        bankName: bankAccount.bankName,
      };
      if (earningsOnly) {
        // Earnings and balance both checked inside the same write.
        await this.posting.post([
          {
            walletId: wallet._id as Types.ObjectId,
            type: TransactionType.DEBIT,
            amount,
            source: TransactionSource.WITHDRAWAL,
            reference,
            earnings: -amount,
            metadata: meta,
            initiatedBy: new Types.ObjectId(userId),
          },
        ]);
      } else {
        await this.walletService.debitWallet(wallet._id, amount, TransactionSource.WITHDRAWAL, reference, meta, new Types.ObjectId(userId));
      }

      const transferData = await this.paystackService.initiateTransfer(
        amount,
        bankAccount.paystackRecipientCode,
        reference,
        reason || 'Withdrawal',
      );

      this.logger.log(`Withdrawal initiated successfully: ${reference}`);

      return {
        message: 'Withdrawal request submitted successfully',
        reference,
        amount,
        bankAccount: {
          accountNumber: bankAccount.accountNumber,
          bankName: bankAccount.bankName,
          accountName: bankAccount.accountName,
        },
        transferData,
      };
    } catch (error: any) {
      this.logger.error(`Withdrawal failed: ${error.message}`);
      throw new BadRequestException('Withdrawal request failed. Please try again later.');
    }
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
