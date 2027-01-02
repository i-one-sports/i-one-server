import { Injectable } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';
import { ApiCall } from '@app/common';
import { PaystackService } from '@app/common/providers/paystack.service';
import {
  InitializeRequest,
  PaymentProvider,
  ProviderCall,
  ProviderCallError,
  ProviderCharge,
  ProviderCheckout,
  ProviderEvent,
  ProviderRefund,
  RefundRequest,
} from './payment-provider.interface';
import { sanitize } from './sanitize';

type Json = Record<string, unknown>;

const asObject = (value: unknown): Json => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {});
const str = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

// Paystack behind the PaymentProvider interface. HTTP still goes through the
// existing PaystackService (same client, timeouts and error messages); this
// adds the call record and the normalised webhook shape.
@Injectable()
export class PaystackProvider implements PaymentProvider {
  readonly name = 'paystack';

  constructor(private readonly paystack: PaystackService) {}

  async initialize(req: InitializeRequest): Promise<ProviderCall<ProviderCheckout>> {
    return this.call('initialize', { amount: req.amount, reference: req.reference, metadata: req.metadata, email: req.email }, async () => {
      const data = asObject(await this.paystack.initializeTransaction(req.email, req.amount, req.reference, req.metadata));
      return {
        response: data,
        data: { checkoutUrl: str(data.authorization_url) ?? '', accessCode: str(data.access_code), reference: str(data.reference) ?? req.reference },
      };
    });
  }

  async verify(reference: string): Promise<ProviderCall<ProviderCharge>> {
    return this.call('verify', { reference }, async () => {
      const data = asObject(await this.paystack.verifyTransaction(reference));
      return {
        response: data,
        data: { reference: str(data.reference) ?? reference, status: str(data.status) ?? 'unknown', amount: num(data.amount) ?? 0, fees: num(data.fees), channel: str(data.channel) },
      };
    });
  }

  async refund(req: RefundRequest): Promise<ProviderCall<ProviderRefund>> {
    return this.call('refund', { reference: req.reference, amount: req.amount, reason: req.reason }, async () => {
      const data = asObject(await this.paystack.refundTransaction(req.reference, req.amount, req.reason));
      const id = data.id;
      return {
        response: data,
        data: { id: id === undefined ? undefined : String(id), status: str(data.status) ?? 'pending', amount: num(data.amount) },
      };
    });
  }

  // Paystack signs the raw body with HMAC-SHA512 of the secret key, in
  // x-paystack-signature. Compared in constant time.
  verifyWebhook(headers: Record<string, string | string[] | undefined>, rawBody: string): boolean {
    const header = headers['x-paystack-signature'];
    const signature = Array.isArray(header) ? header[0] : header;
    const secret = process.env.PAYSTACK_SECRET_KEY;
    if (!signature || !secret) return false;
    const expected = Buffer.from(createHmac('sha512', secret).update(rawBody).digest('hex'));
    const given = Buffer.from(signature);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  parseEvent(body: unknown): ProviderEvent {
    const root = asObject(body);
    const event = str(root.event) ?? 'unknown';
    const data = asObject(root.data);
    const kind: ProviderEvent['kind'] = event === 'charge.success'
      ? 'charge.success'
      : event === 'charge.failed'
        ? 'charge.failed'
        : event.startsWith('refund.')
          ? 'refund'
          : event.startsWith('transfer.')
            ? 'transfer'
            : 'other';
    // Refund events name the charge they refund, not a reference of their own.
    const reference = kind === 'refund'
      ? str(data.transaction_reference) ?? str(asObject(data.transaction).reference)
      : str(data.reference);
    return {
      provider: this.name,
      event,
      kind,
      reference,
      amount: num(data.amount),
      fees: num(data.fees),
      status: str(data.status),
      channel: str(data.channel),
      raw: sanitize(body),
    };
  }

  // Runs one API call and records it (sanitised request/response, timing,
  // error). A failure is rethrown as ProviderCallError carrying the record.
  private async call<T>(action: string, request: Json, run: () => Promise<{ response: Json; data: T }>): Promise<ProviderCall<T>> {
    const at = new Date();
    const started = Date.now();
    try {
      const { response, data } = await run();
      const call: ApiCall = { action, request: sanitize(request), response: sanitize(response), at, durationMs: Date.now() - started };
      return { data, call };
    } catch (error) {
      const err = error as { message?: string; response?: { status?: number; data?: unknown }; getStatus?: () => number };
      const httpStatus = err.response?.status ?? (typeof err.getStatus === 'function' ? err.getStatus() : undefined);
      const call: ApiCall = {
        action,
        request: sanitize(request),
        ...(err.response?.data !== undefined && { response: sanitize(err.response.data) }),
        error: err.message ?? 'Provider call failed',
        ...(httpStatus !== undefined && { httpStatus }),
        at,
        durationMs: Date.now() - started,
      };
      throw new ProviderCallError(call.error ?? 'Provider call failed', call);
    }
  }
}
