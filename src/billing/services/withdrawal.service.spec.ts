import { Types } from 'mongoose';
import { WithdrawalService } from './withdrawal.service';
import { BankAccountRepository } from '../repositories/bank-account.repository';
import { WalletService } from './wallet.service';
import { PaystackService } from '@app/common/providers/paystack.service';
import { WalletPostingService } from './wallet-posting.service';
import { SettingsService } from '../../settings/settings.service';
import { TransactionRepository } from '../repositories/transaction.repository';

describe('WithdrawalService: bank account numbers', () => {
  const userId = new Types.ObjectId();
  const walletId = new Types.ObjectId();
  let bankAccounts: { create: jest.Mock; find: jest.Mock; findOne: jest.Mock; findOneAndUpdate: jest.Mock };
  let wallets: { getWalletByUserId: jest.Mock; debitWallet: jest.Mock };
  let paystack: { resolveAccount: jest.Mock; createTransferRecipient: jest.Mock; initiateTransfer: jest.Mock };
  let service: WithdrawalService;

  beforeEach(() => {
    bankAccounts = {
      create: jest.fn(async (row: object) => ({ _id: new Types.ObjectId(), ...row })),
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn(),
      findOneAndUpdate: jest.fn(async (_filter: object, update: object) => update),
    };
    wallets = {
      getWalletByUserId: jest.fn().mockResolvedValue({ _id: walletId, balance: 1_000_000, kind: 'OWNER' }),
      debitWallet: jest.fn().mockResolvedValue(undefined),
    };
    paystack = {
      resolveAccount: jest.fn().mockResolvedValue({ data: { account_name: 'MARVELLOUS EZEMBA' } }),
      createTransferRecipient: jest.fn().mockResolvedValue({ recipient_code: 'RCP_abc' }),
      initiateTransfer: jest.fn().mockResolvedValue({ status: 'pending' }),
    };
    service = new WithdrawalService(
      bankAccounts as unknown as BankAccountRepository,
      wallets as unknown as WalletService,
      paystack as unknown as PaystackService,
      {} as WalletPostingService,
      {} as SettingsService,
      {} as TransactionRepository,
    );
  });

  it('gives Paystack the full number but saves only the last 4', async () => {
    await service.addBankAccount(userId.toString(), '0405543411', '058', 'Guaranty Trust Bank');

    expect(paystack.resolveAccount).toHaveBeenCalledWith('0405543411', '058');
    expect(paystack.createTransferRecipient).toHaveBeenCalledWith('nuban', 'MARVELLOUS EZEMBA', '0405543411', '058');
    expect(bankAccounts.create).toHaveBeenCalledWith(
      expect.objectContaining({ accountNumber: '******3411', paystackRecipientCode: 'RCP_abc', status: 'ACTIVE' }),
    );
  });

  it('masks a pending account (owner sign-up) when it becomes active', async () => {
    const pending = { _id: new Types.ObjectId(), accountName: 'MARVELLOUS EZEMBA', accountNumber: '0405543411', bankCode: '058' };
    bankAccounts.find.mockResolvedValueOnce([pending]).mockResolvedValueOnce([]);

    await service.activatePendingBankAccounts(userId.toString());

    expect(paystack.createTransferRecipient).toHaveBeenCalledWith('nuban', 'MARVELLOUS EZEMBA', '0405543411', '058');
    expect(bankAccounts.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: pending._id },
      expect.objectContaining({ paystackRecipientCode: 'RCP_abc', accountNumber: '******3411', status: 'ACTIVE' }),
    );
  });

  it('withdraws with the recipient code alone: a masked number is enough', async () => {
    bankAccounts.findOne.mockResolvedValue({
      _id: new Types.ObjectId(),
      accountNumber: '******3411',
      bankName: 'Guaranty Trust Bank',
      accountName: 'MARVELLOUS EZEMBA',
      paystackRecipientCode: 'RCP_abc',
    });

    const result = await service.withdrawFunds(userId.toString(), 200_000);

    expect(paystack.initiateTransfer).toHaveBeenCalledWith(200_000, 'RCP_abc', expect.stringMatching(/^WITHDRAWAL_/), 'Withdrawal');
    expect(wallets.debitWallet.mock.calls[0][4]).toEqual(expect.objectContaining({ accountNumber: '******3411' }));
    expect(result.bankAccount.accountNumber).toBe('******3411');
  });
});
