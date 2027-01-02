import { ApiCall } from '@app/common';

// Every payment provider implements this. Nothing outside a provider class
// talks to a provider's API; the interface names no provider — each
// implementation carries its own `name` (e.g. PaystackProvider.name = 'paystack').
export interface PaymentProvider {
  readonly name: string;

  initialize(req: InitializeRequest): Promise<ProviderCall<ProviderCheckout>>;
  verify(reference: string): Promise<ProviderCall<ProviderCharge>>;
  // `amount` omitted = refund the whole charge.
  refund(req: RefundRequest): Promise<ProviderCall<ProviderRefund>>;

  // Webhooks: is this delivery really from the provider, and what does it say?
  verifyWebhook(headers: Record<string, string | string[] | undefined>, rawBody: string): boolean;
  parseEvent(body: unknown): ProviderEvent;
}

export interface InitializeRequest {
  email: string;
  amount: number; // kobo, what the payer is charged
  reference: string; // ours; the provider echoes it back on every event
  metadata: Record<string, string>;
}

export interface RefundRequest {
  reference: string;
  amount?: number; // kobo
  reason: string;
}

// The result of one provider call plus the record of it (sanitised), which
// the caller stores on the Transaction (apiCalls).
export interface ProviderCall<T> {
  data: T;
  call: ApiCall;
}

export interface ProviderCheckout {
  checkoutUrl: string;
  accessCode?: string;
  reference: string;
}

export interface ProviderCharge {
  reference: string;
  status: 'success' | 'failed' | 'abandoned' | 'pending' | string;
  amount: number; // kobo charged
  fees?: number; // kobo the provider kept
  channel?: string; // how the payer paid inside the provider: 'card', 'bank_transfer', 'ussd'…
}

export interface ProviderRefund {
  id?: string;
  status: string;
  amount?: number;
}

// One normalised shape for every webhook, whatever the provider.
export interface ProviderEvent {
  provider: string;
  event: string; // the provider's own name, e.g. 'charge.success'
  kind: 'charge.success' | 'charge.failed' | 'refund' | 'transfer' | 'other';
  reference?: string; // the charge / transfer reference this is about
  amount?: number;
  fees?: number;
  status?: string;
  channel?: string; // how the payer paid inside the provider: 'card', 'bank_transfer', 'ussd'…
  raw: Record<string, unknown>; // sanitised body, as stored on the webhook record
}

// A provider call failed; carries the call record so it can still be stored.
export class ProviderCallError extends Error {
  constructor(
    message: string,
    readonly call: ApiCall,
  ) {
    super(message);
    this.name = 'ProviderCallError';
  }
}
