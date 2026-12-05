import { createHmac } from 'crypto';
import { PaystackService } from '@app/common/providers/paystack.service';
import { PaystackProvider } from './paystack.provider';
import { ProviderCallError } from './payment-provider.interface';

describe('PaystackProvider', () => {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  beforeAll(() => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_unit';
  });
  afterAll(() => {
    process.env.PAYSTACK_SECRET_KEY = secret;
  });

  const paystack = {
    initializeTransaction: jest.fn(),
    verifyTransaction: jest.fn(),
    refundTransaction: jest.fn(),
  };
  const provider = new PaystackProvider(paystack as unknown as PaystackService);

  it('names itself; the interface does not', () => {
    expect(provider.name).toBe('paystack');
  });

  describe('verifyWebhook', () => {
    const raw = JSON.stringify({ event: 'charge.success', data: { reference: 'R' } });
    const sign = (body: string) => createHmac('sha512', 'sk_test_unit').update(body).digest('hex');

    it('accepts the right HMAC-SHA512 signature', () => {
      expect(provider.verifyWebhook({ 'x-paystack-signature': sign(raw) }, raw)).toBe(true);
    });

    it('refuses a wrong, missing or tampered signature', () => {
      expect(provider.verifyWebhook({ 'x-paystack-signature': sign(raw + ' ') }, raw)).toBe(false);
      expect(provider.verifyWebhook({}, raw)).toBe(false);
      expect(provider.verifyWebhook({ 'x-paystack-signature': 'short' }, raw)).toBe(false);
    });
  });

  describe('parseEvent', () => {
    it('charge.success → reference, amount, fees; stored copy sanitised', () => {
      const event = provider.parseEvent({
        event: 'charge.success',
        data: { reference: 'R1', amount: 1029562, fees: 25443, status: 'success', authorization: { authorization_code: 'AUTH_x' } },
      });
      expect(event).toMatchObject({ provider: 'paystack', kind: 'charge.success', reference: 'R1', amount: 1029562, fees: 25443 });
      expect(JSON.stringify(event.raw)).not.toContain('AUTH_x');
    });

    it('refund events point at the refunded charge', () => {
      expect(provider.parseEvent({ event: 'refund.processed', data: { transaction_reference: 'R2', status: 'processed' } })).toMatchObject({
        kind: 'refund',
        reference: 'R2',
      });
      expect(provider.parseEvent({ event: 'refund.failed', data: { transaction: { reference: 'R3' } } }).reference).toBe('R3');
    });

    it('transfers and anything else', () => {
      expect(provider.parseEvent({ event: 'transfer.success', data: { reference: 'T1' } }).kind).toBe('transfer');
      expect(provider.parseEvent({ event: 'subscription.create', data: {} }).kind).toBe('other');
      expect(provider.parseEvent(null).event).toBe('unknown');
    });
  });

  describe('calls are recorded (sanitised), including failures', () => {
    it('initialize: checkout URL back, and a call record without the email', async () => {
      paystack.initializeTransaction.mockResolvedValue({ authorization_url: 'https://checkout/x', access_code: 'AC', reference: 'R' });
      const { data, call } = await provider.initialize({ email: 'ada@example.com', amount: 1029562, reference: 'R', metadata: { paymentType: 'WALLET_TOPUP' } });
      expect(data).toEqual({ checkoutUrl: 'https://checkout/x', accessCode: 'AC', reference: 'R' });
      expect(call).toMatchObject({ action: 'initialize', request: { amount: 1029562, reference: 'R' }, response: { authorization_url: 'https://checkout/x' } });
      expect(JSON.stringify(call)).not.toContain('ada@example.com');
      expect(call.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('a failed refund throws ProviderCallError carrying the record (error + HTTP status)', async () => {
      paystack.refundTransaction.mockRejectedValue(
        Object.assign(new Error('Transaction has been fully reversed'), { response: { status: 400, data: { message: 'Transaction has been fully reversed' } } }),
      );
      const failure = await provider.refund({ reference: 'R', amount: 500, reason: 'test' }).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(ProviderCallError);
      expect((failure as ProviderCallError).call).toMatchObject({
        action: 'refund',
        error: 'Transaction has been fully reversed',
        httpStatus: 400,
        request: { reference: 'R', amount: 500 },
      });
    });
  });

  it('reads how the payer paid (channel) from the webhook and from verify', async () => {
    expect(provider.parseEvent({ event: 'charge.success', data: { reference: 'R', amount: 100, channel: 'bank_transfer' } })).toMatchObject({ channel: 'bank_transfer' });
    paystack.verifyTransaction.mockResolvedValueOnce({ reference: 'R', status: 'success', amount: 100, channel: 'card' });
    await expect(provider.verify('R')).resolves.toMatchObject({ data: { channel: 'card' } });
  });
});
