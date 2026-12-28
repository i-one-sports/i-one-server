import { maskAccountNumber } from '@app/common/utils/account-number';

// Removes secrets and personal details from anything a payment provider sent
// or received, before it is stored (Transaction.apiCalls, WebhookEvent.payload).
// What's left is enough to debug a payment from the database: references,
// amounts, fees, statuses, channel, bank, card brand and last 4 digits.
//
// Removed (replaced by REMOVED so you can see a field was there):
//   - authorization_code: a reusable token that can charge the card again
//   - signature, access tokens, secrets
//   - bin, exp_month/exp_year: card number prefix and expiry
//   - email, phone, names, ip address: the customer's contact details (we
//     already have the user's id on the record)
//
// Masked (kept as the last 4 digits, e.g. "******3411"):
//   - account_number / accountNumber: a payout bank account (transfer
//     recipients); Paystack holds the full number

export const REMOVED = '[removed]';

const SENSITIVE_KEYS = new Set(
  [
    'authorization_code',
    'signature',
    'secret',
    'secret_key',
    'token',
    'access_token',
    'authorization',
    'bin',
    'exp_month',
    'exp_year',
    'email',
    'phone',
    'first_name',
    'last_name',
    'customer_email',
    'ip_address',
    'password',
    'pin',
    'otp',
    'cvv',
  ].map((k) => k.toLowerCase()),
);

// `authorization` holds the card details object on Paystack charges: keep the
// harmless parts, drop the rest.
const SAFE_AUTHORIZATION_KEYS = new Set(['last4', 'brand', 'card_type', 'bank', 'channel', 'country_code', 'reusable']);

const ACCOUNT_NUMBER_KEYS = new Set(['account_number', 'accountnumber']);

export type Sanitised = Record<string, unknown>;

function clean(value: unknown, depth: number): unknown {
  if (depth > 12) return REMOVED; // pathological nesting
  if (Array.isArray(value)) return value.map((item) => clean(item, depth + 1));
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return value;

  const out: Sanitised = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const lower = key.toLowerCase();
    if (lower === 'authorization' && child && typeof child === 'object' && !Array.isArray(child)) {
      out[key] = Object.fromEntries(
        Object.entries(child as Record<string, unknown>).map(([k, v]) => [k, SAFE_AUTHORIZATION_KEYS.has(k.toLowerCase()) ? v : REMOVED]),
      );
    } else if (ACCOUNT_NUMBER_KEYS.has(lower) && (typeof child === 'string' || typeof child === 'number')) {
      out[key] = maskAccountNumber(String(child));
    } else if (SENSITIVE_KEYS.has(lower)) {
      out[key] = REMOVED;
    } else {
      out[key] = clean(child, depth + 1);
    }
  }
  return out;
}

export function sanitize(value: unknown): Sanitised {
  const cleaned = clean(value, 0);
  return cleaned && typeof cleaned === 'object' && !Array.isArray(cleaned) ? (cleaned as Sanitised) : { value: cleaned };
}
