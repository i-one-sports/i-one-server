import { Types } from 'mongoose';
import { WithdrawalService, withdrawalReference } from './withdrawal.service';
import { Posting } from './wallet-posting.service';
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
  let posting: { post: jest.Mock };
  let transactions: { findOne: jest.Mock };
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
    // post() returns the rows it wrote, like the real one.
    posting = { post: jest.fn(async (postings: Posting[]) => postings.map((p) => ({ ...p, status: 'SUCCESS' }))) };
    transactions = { findOne: jest.fn().mockResolvedValue(null) };
    paystack = {
      resolveAccount: jest.fn().mockResolvedValue({ data: { account_name: 'MARVELLOUS EZEMBA' } }),
      createTransferRecipient: jest.fn().mockResolvedValue({ recipient_code: 'RCP_abc' }),
      initiateTransfer: jest.fn().mockResolvedValue({ status: 'pending' }),
    };
    service = new WithdrawalService(
      bankAccounts as unknown as BankAccountRepository,
      wallets as unknown as WalletService,
      paystack as unknown as PaystackService,
      posting as unknown as WalletPostingService,
      {} as SettingsService,
      transactions as unknown as TransactionRepository,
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
    expect((posting.post.mock.calls[0][0] as Posting[])[0].metadata).toEqual(expect.objectContaining({ accountNumber: '******3411' }));
    expect(result.bankAccount?.accountNumber).toBe('******3411');
  });
});

describe('WithdrawalService: double spending and repeated requests', () => {
  const userId = new Types.ObjectId().toString();
  const walletId = new Types.ObjectId();
  const bankId = new Types.ObjectId();
  const KEY = 'tap-6f1c2b9e-0a4d';
  let posting: { post: jest.Mock };
  let transactions: { findOne: jest.Mock };
  let paystack: { initiateTransfer: jest.Mock };
  let wallets: { getWalletByUserId: jest.Mock; debitWallet: jest.Mock };
  let service: WithdrawalService;

  beforeEach(() => {
    posting = { post: jest.fn(async (postings: Posting[]) => postings.map((p) => ({ ...p, status: 'SUCCESS' }))) };
    transactions = { findOne: jest.fn().mockResolvedValue(null) };
    paystack = { initiateTransfer: jest.fn().mockResolvedValue({ status: 'pending' }) };
    wallets = {
      getWalletByUserId: jest.fn().mockResolvedValue({ _id: walletId, balance: 20_888_000 }),
      debitWallet: jest.fn(),
    };
    const bankAccounts = {
      findOne: jest.fn().mockResolvedValue({ _id: bankId, accountNumber: '******3411', bankName: 'Guaranty Trust Bank', accountName: 'M E', paystackRecipientCode: 'RCP_abc' }),
    };
    service = new WithdrawalService(
      bankAccounts as unknown as BankAccountRepository,
      wallets as unknown as WalletService,
      paystack as unknown as PaystackService,
      posting as unknown as WalletPostingService,
      {} as SettingsService,
      transactions as unknown as TransactionRepository,
    );
  });

  const firstRow = (overrides: Record<string, unknown> = {}) => ({
    reference: withdrawalReference(userId, KEY),
    amount: 200_000,
    metadata: { attemptId: 'first', bankAccountId: bankId.toString(), accountNumber: '******3411', bankName: 'Guaranty Trust Bank', transferStatus: 'SUCCESS' },
    ...overrides,
  });

  it('an owner withdrawal is checked by the posting write (≥ amount), with no earnings change', async () => {
    await service.withdrawFunds(userId, 200_000, undefined, undefined, true);

    const [p] = posting.post.mock.calls[0][0] as Posting[];
    expect(p).toEqual(expect.objectContaining({ walletId, type: 'DEBIT', amount: 200_000, source: 'WITHDRAWAL' }));
    expect(p.earnings).toBeUndefined();
    expect(wallets.debitWallet).not.toHaveBeenCalled();
  });

  it('the same key always gives the same reference, per user', () => {
    expect(withdrawalReference(userId, KEY)).toBe(withdrawalReference(userId, KEY));
    expect(withdrawalReference(userId, KEY)).toMatch(/^WITHDRAWAL_[0-9a-f]{32}$/);
    expect(withdrawalReference(new Types.ObjectId().toString(), KEY)).not.toBe(withdrawalReference(userId, KEY));
    expect(withdrawalReference(userId)).not.toBe(withdrawalReference(userId));
  });

  it('a key seen before → the first withdrawal, no debit and no transfer (even with the balance now lower)', async () => {
    transactions.findOne.mockResolvedValue(firstRow());
    wallets.getWalletByUserId.mockResolvedValue({ _id: walletId, balance: 0 });

    const result = await service.withdrawFunds(userId, 200_000, undefined, undefined, true, KEY);

    expect(result).toEqual(expect.objectContaining({ reference: withdrawalReference(userId, KEY), status: 'SUCCESS', replayed: true }));
    expect(posting.post).not.toHaveBeenCalled();
    expect(paystack.initiateTransfer).not.toHaveBeenCalled();
  });

  it.each([
    ['a different amount', 300_000, undefined],
    ['a different bank account', 200_000, new Types.ObjectId().toString()],
  ])('the same key for %s → 409 IDEMPOTENCY_KEY_REUSED', async (_label, amount, bankAccountId) => {
    transactions.findOne.mockResolvedValue(firstRow());

    await expect(service.withdrawFunds(userId, amount, bankAccountId, undefined, true, KEY)).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({ details: expect.objectContaining({ code: 'IDEMPOTENCY_KEY_REUSED' }) }),
    });
    expect(posting.post).not.toHaveBeenCalled();
  });

  it('a twin request committed first → answered with its row, no second transfer', async () => {
    posting.post.mockResolvedValue([firstRow({ metadata: { ...firstRow().metadata, transferStatus: 'PENDING' } })]);

    const result = await service.withdrawFunds(userId, 200_000, undefined, undefined, true, KEY);

    expect(result).toEqual(expect.objectContaining({ replayed: true, status: 'PENDING' }));
    expect(paystack.initiateTransfer).not.toHaveBeenCalled();
  });

  it('a new key makes a new withdrawal and starts the transfer with the derived reference', async () => {
    const result = await service.withdrawFunds(userId, 200_000, undefined, undefined, true, KEY);

    expect(paystack.initiateTransfer).toHaveBeenCalledWith(200_000, 'RCP_abc', withdrawalReference(userId, KEY), 'Withdrawal');
    expect(result).toEqual(expect.objectContaining({ status: 'PENDING', reference: withdrawalReference(userId, KEY) }));
    expect((result as { replayed?: boolean }).replayed).toBeUndefined();
  });
});
