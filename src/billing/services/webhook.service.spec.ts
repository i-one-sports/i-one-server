import { Types } from 'mongoose';
import { WebhookOutcome } from '@app/common';
import { PaystackService } from '@app/common/providers/paystack.service';
import { WebhookService } from './webhook.service';
import { PaystackProvider } from '../payments/providers/paystack.provider';
import { PaymentProviders } from '../payments/providers/payment-providers';
import { PaymentOrchestrator } from '../payments/payment.orchestrator';

describe('WebhookService', () => {
  let service: WebhookService;
  let provider: PaystackProvider;
  let verifyWebhook: jest.SpyInstance;
  let orchestrator: { confirm: jest.Mock };
  let sessionPaymentService: { confirmSessionPayment: jest.Mock };
  let withdrawals: { markSent: jest.Mock; returnToWallet: jest.Mock };
  let webhookEventRepository: { create: jest.Mock; findRaw: jest.Mock };
  let rawFindOneAndUpdate: jest.Mock;
  let rawUpdateOne: jest.Mock;

  const sessionId = new Types.ObjectId().toString();
  const userId = new Types.ObjectId().toString();
  const body = {
    event: 'charge.success',
    data: {
      reference: 'REF_1',
      amount: 210000,
      metadata: { sessionId, userId },
      authorization: { authorization_code: 'AUTH_secret', last4: '4081', brand: 'visa' },
      customer: { email: 'ada@example.com', phone: '0801' },
    },
  };
  const headers = { 'x-paystack-signature': 'sig' };
  const duplicateKey = Object.assign(new Error('E11000'), { code: 11000 });

  beforeEach(() => {
    provider = new PaystackProvider({} as PaystackService);
    verifyWebhook = jest.spyOn(provider, 'verifyWebhook').mockReturnValue(true);
    orchestrator = { confirm: jest.fn().mockResolvedValue({ handled: false }) };
    sessionPaymentService = { confirmSessionPayment: jest.fn().mockResolvedValue({ status: 'PAID' }) };
    withdrawals = { markSent: jest.fn().mockResolvedValue(undefined), returnToWallet: jest.fn().mockResolvedValue(true) };
    rawFindOneAndUpdate = jest.fn();
    rawUpdateOne = jest.fn().mockResolvedValue({});
    webhookEventRepository = {
      create: jest.fn().mockResolvedValue({}),
      findRaw: jest.fn().mockReturnValue({ findOneAndUpdate: rawFindOneAndUpdate, updateOne: rawUpdateOne }),
    };

    service = new WebhookService(
      { find: (name: string) => (name === 'paystack' ? provider : undefined) } as unknown as PaymentProviders,
      orchestrator as unknown as PaymentOrchestrator,
      {} as never,
      sessionPaymentService as never,
      webhookEventRepository as never,
      {} as never,
      {} as never,
      { confirmPass: jest.fn(), handleRefundWebhookEvent: jest.fn() } as never,
      withdrawals as never,
    );
  });

  it('transfer events settle the withdrawal: success → sent; failed / reversed → money back; a reversal is its own event', async () => {
    const transfer = (event: string) => ({ event, data: { reference: 'WITHDRAWAL_1', amount: 5_000_000, status: event.split('.')[1] } });
    await service.handleWebhook('paystack', headers, transfer('transfer.success'), 'raw');
    expect(withdrawals.markSent).toHaveBeenCalledWith('WITHDRAWAL_1');
    await service.handleWebhook('paystack', headers, transfer('transfer.reversed'), 'raw');
    expect(withdrawals.returnToWallet).toHaveBeenCalledWith('WITHDRAWAL_1', 'REVERSED', expect.any(String));
    // Stored under different ids: the reversal isn't taken for a repeat of the success.
    const ids = webhookEventRepository.create.mock.calls.map(([doc]: [{ eventId: string }]) => doc.eventId);
    expect(ids).toEqual(['WITHDRAWAL_1', 'transfer.reversed_WITHDRAWAL_1']);
    await service.handleWebhook('paystack', headers, transfer('transfer.failed'), 'raw');
    expect(withdrawals.returnToWallet).toHaveBeenLastCalledWith('WITHDRAWAL_1', 'FAILED', expect.any(String));
  });

  it('stores the event sanitised, processes it, and records what it did', async () => {
    await expect(service.handleWebhook('paystack', headers, body, 'raw')).resolves.toEqual({ status: 'success' });

    const stored = webhookEventRepository.create.mock.calls[0][0];
    expect(stored).toMatchObject({ eventId: 'REF_1', reference: 'REF_1', processed: false, attempts: 1, deliveries: 1, signatureValid: true });
    // No card token or contact details in the database.
    expect(JSON.stringify(stored.payload)).not.toMatch(/AUTH_secret|ada@example\.com|0801/);
    expect(stored.payload.data.authorization).toMatchObject({ last4: '4081', brand: 'visa' });

    expect(sessionPaymentService.confirmSessionPayment).toHaveBeenCalledTimes(1);
    expect(rawUpdateOne).toHaveBeenLastCalledWith(
      { eventId: 'REF_1' },
      expect.objectContaining({ $set: expect.objectContaining({ processed: true, outcome: WebhookOutcome.HANDLED }) }),
    );
  });

  it('a payment made through the orchestrator is confirmed there, not by the old branches', async () => {
    const txId = new Types.ObjectId();
    orchestrator.confirm.mockResolvedValue({
      handled: true,
      outcome: WebhookOutcome.CREDITED,
      detail: 'WALLET_TOPUP 1000000 credited',
      paymentType: 'WALLET_TOPUP',
      transactionIds: [txId],
    });

    await service.handleWebhook('paystack', headers, body, 'raw');

    expect(sessionPaymentService.confirmSessionPayment).not.toHaveBeenCalled();
    expect(rawUpdateOne).toHaveBeenLastCalledWith(
      { eventId: 'REF_1' },
      expect.objectContaining({
        $set: expect.objectContaining({ outcome: WebhookOutcome.CREDITED, paymentType: 'WALLET_TOPUP', transactionIds: [txId] }),
      }),
    );
  });

  it('a bad signature is stored (sanitised, REJECTED) and refused', async () => {
    verifyWebhook.mockReturnValue(false);

    await expect(service.handleWebhook('paystack', headers, body, 'raw')).rejects.toThrow('Invalid webhook signature');
    const stored = webhookEventRepository.create.mock.calls[0][0];
    expect(stored).toMatchObject({ signatureValid: false, outcome: WebhookOutcome.REJECTED });
    expect(JSON.stringify(stored.payload)).not.toMatch(/AUTH_secret/);
    expect(orchestrator.confirm).not.toHaveBeenCalled();
  });

  it('an unknown provider in the URL is a 404', async () => {
    await expect(service.handleWebhook('flutterwave', headers, body, 'raw')).rejects.toThrow('Unknown payment provider');
  });

  it('a duplicate delivery is counted and not reprocessed', async () => {
    webhookEventRepository.create.mockRejectedValue(duplicateKey);
    rawFindOneAndUpdate.mockResolvedValue(null); // processed, or still in-flight

    await expect(service.handleWebhook('paystack', headers, body, 'raw')).resolves.toEqual({ status: 'duplicate' });
    expect(rawUpdateOne).toHaveBeenCalledWith({ eventId: 'REF_1' }, { $inc: { deliveries: 1 }, $set: { lastDeliveredAt: expect.any(Date) } });
    expect(sessionPaymentService.confirmSessionPayment).not.toHaveBeenCalled();
  });

  it('reprocesses a redelivery whose earlier attempt never finished', async () => {
    webhookEventRepository.create.mockRejectedValue(duplicateKey);
    rawFindOneAndUpdate.mockResolvedValue({ eventId: 'REF_1', attempts: 2 });

    await expect(service.handleWebhook('paystack', headers, body, 'raw')).resolves.toEqual({ status: 'success' });
    const [filter, update] = rawFindOneAndUpdate.mock.calls[0];
    expect(filter).toMatchObject({ eventId: 'REF_1', processed: false });
    expect(update).toEqual({ $set: { processingStartedAt: expect.any(Date) }, $inc: { attempts: 1 } });
    expect(sessionPaymentService.confirmSessionPayment).toHaveBeenCalledTimes(1);
  });

  it('a processing failure is recorded on the row (FAILED + error) and rethrown so the provider redelivers', async () => {
    sessionPaymentService.confirmSessionPayment.mockRejectedValue(new Error('wallet lookup failed'));

    await expect(service.handleWebhook('paystack', headers, body, 'raw')).rejects.toThrow('wallet lookup failed');
    expect(rawUpdateOne).toHaveBeenLastCalledWith(
      { eventId: 'REF_1' },
      { $set: expect.objectContaining({ outcome: WebhookOutcome.FAILED, error: { message: 'wallet lookup failed', at: expect.any(Date) } }) },
    );
    expect(rawUpdateOne).not.toHaveBeenCalledWith(
      { eventId: 'REF_1' },
      expect.objectContaining({ $set: expect.objectContaining({ processed: true }) }),
    );
  });
});
