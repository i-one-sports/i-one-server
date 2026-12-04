import { Types } from 'mongoose';
import { PaymentMethod, PaymentType, TournamentFeeMode, TournamentStatus, TournamentTeamStatus, Transaction, TransactionSource } from '@app/common';
import { TournamentEntryHandler } from './tournament-entry.handler';

const tournamentId = new Types.ObjectId();
const teamId = new Types.ObjectId();
const organiser = new Types.ObjectId();
const ada = new Types.ObjectId();
const outsider = new Types.ObjectId();
const organiserWallet = new Types.ObjectId();

const tournament = (over = {}) => ({
  _id: tournamentId,
  name: 'Lekki Cup',
  organizer: organiser,
  status: TournamentStatus.OPEN,
  entry: { mode: TournamentFeeMode.PER_TEAM, amount: 1_400_000, closesAt: new Date(Date.now() + 3_600_000) },
  ...over,
});
const team = (over = {}) => ({
  _id: teamId,
  name: 'Lions',
  tournamentId,
  active: true,
  status: TournamentTeamStatus.FORMING,
  players: [ada],
  pool: { target: 1_400_000, paid: 1_000_000, reserved: 0 },
  ...over,
});
const intent = (amount: number, payer = ada, method = PaymentMethod.WALLET) => ({
  type: PaymentType.TOURNAMENT_ENTRY,
  method,
  payer: { userId: payer, email: 'ada@example.com' },
  amount,
  context: { tournamentId: tournamentId.toString(), teamId: teamId.toString() },
});
const code = (c: string) => expect.objectContaining({ response: expect.objectContaining({ details: expect.objectContaining({ code: c }) }) });

describe('TournamentEntryHandler (team pool)', () => {
  let found: { tournament: object | null; team: object | null };
  const tournaments = { findRaw: () => ({ findById: () => ({ lean: () => ({ exec: async () => found.tournament }) }) }) };
  const teams = { findById: jest.fn(async () => found.team), reserve: jest.fn(), unreserve: jest.fn(), applyPaid: jest.fn(), markReadyIfComplete: jest.fn() };
  const txUpdate = jest.fn();
  const transactions = { findRaw: () => ({ updateOne: (...args: unknown[]) => ({ exec: () => txUpdate(...args) }) }) };
  const wallets = { getOrCreateWallet: jest.fn().mockResolvedValue({ _id: organiserWallet }) };
  // 15% commission; card fee from the real formula (1.9% + ₦100, cap ₦2,000).
  const pricing = { priceShare: jest.fn(async (base: number) => ({ commissionAmount: Math.round(base * 0.15), processingFee: 4_455, amount: base + Math.round(base * 0.15) + 4_455 })) };
  const state = { publish: jest.fn() };
  const connection = { transaction: async (fn: (tx: object) => Promise<unknown>) => fn({}) };
  const orchestrator = { registerHandler: jest.fn() };
  const handler = new TournamentEntryHandler(
    orchestrator as never, teams as never, tournaments as never, transactions as never,
    wallets as never, pricing as never, state as never, connection as never,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    found = { tournament: tournament(), team: team() };
  });

  it('registers itself with the orchestrator, for wallet and card', () => {
    handler.onModuleInit();
    expect(orchestrator.registerHandler).toHaveBeenCalledWith(handler);
    expect(handler.allowedMethods).toEqual([PaymentMethod.WALLET, PaymentMethod.PROVIDER]);
  });

  it('₦2,000 costs ₦2,300 from the wallet, ₦2,344.55 by card', async () => {
    await expect(handler.quote(200_000, PaymentMethod.WALLET)).resolves.toEqual({ amount: 200_000, commission: 30_000, processingFee: 0, total: 230_000 });
    await expect(handler.quote(200_000, PaymentMethod.PROVIDER)).resolves.toEqual({ amount: 200_000, commission: 30_000, processingFee: 4_455, total: 234_455 });
  });

  it('only teammates, only what is left, only while entries are open', async () => {
    await expect(handler.assertCanPay(intent(200_000, outsider))).rejects.toMatchObject({ status: 403 });
    await expect(handler.assertCanPay(intent(500_000))).rejects.toEqual(code('MORE_THAN_LEFT')); // ₦4,000 left
    await expect(handler.assertCanPay(intent(5_000))).rejects.toEqual(code('CONTRIBUTION_TOO_SMALL'));
    await expect(handler.assertCanPay(intent(400_000))).resolves.toBeUndefined();
    found.tournament = tournament({ status: TournamentStatus.TEAMS_LOCKED });
    await expect(handler.assertCanPay(intent(200_000))).rejects.toEqual(code('ENTRIES_CLOSED'));
    found.tournament = tournament({ entry: { mode: TournamentFeeMode.FREE, amount: 0, closesAt: new Date(Date.now() + 1000) } });
    await expect(handler.assertCanPay(intent(200_000))).rejects.toEqual(code('NOTHING_TO_PAY'));
  });

  it('pool covered by a teammate mid-checkout → 409, not a second payment', async () => {
    found.team = team({ pool: { target: 1_400_000, paid: 1_000_000, reserved: 400_000 } });
    await expect(handler.assertCanPay(intent(200_000))).rejects.toEqual(code('POOL_COVERED'));
  });

  it('bill: sets the share aside first; held for the organiser, the payer pays commission on top', async () => {
    teams.reserve.mockResolvedValue(true);
    await expect(handler.bill(intent(200_000))).resolves.toMatchObject({
      base: 200_000,
      commission: 30_000,
      processingFee: 0,
      total: 230_000,
      payeeWalletId: organiserWallet,
      source: TransactionSource.TOURNAMENT_ENTRY,
      hold: { key: `tournament:${tournamentId}` },
      metadata: { tournamentId: tournamentId.toString(), teamId: teamId.toString() },
    });
    expect(teams.reserve).toHaveBeenCalledWith(teamId, 200_000);
  });

  it('bill: a teammate took the last share a moment ago → 409 with what is left', async () => {
    teams.reserve.mockResolvedValue(false);
    found.team = team({ pool: { target: 1_400_000, paid: 1_200_000, reserved: 200_000 } });
    await expect(handler.bill(intent(200_000))).rejects.toEqual(code('MORE_THAN_LEFT'));
  });

  it('onPaid: reserved → paid once per payment, then READY when covered', async () => {
    const payment = { _id: new Types.ObjectId(), amount: 400_000, metadata: { teamId: teamId.toString(), tournamentId: tournamentId.toString() } } as unknown as Transaction;
    txUpdate.mockResolvedValueOnce({ modifiedCount: 1 }).mockResolvedValueOnce({ modifiedCount: 0 });
    teams.markReadyIfComplete.mockResolvedValueOnce({ name: 'Lions' }).mockResolvedValueOnce(null);
    await handler.onPaid(payment);
    await handler.onPaid(payment); // redelivery
    expect(teams.applyPaid).toHaveBeenCalledTimes(1);
    expect(state.publish.mock.calls.map((c) => c[1])).toEqual(['team.confirmed', 'pool.updated']);
  });

  it('a card payment landing after the team left is refused (the orchestrator refunds it in full)', async () => {
    found.team = team({ active: false, status: TournamentTeamStatus.DROPPED });
    await expect(handler.refuseReason({ metadata: { teamId: teamId.toString() } } as unknown as Transaction)).resolves.toBe('team is DROPPED');
  });
});
