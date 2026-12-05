import { Types } from 'mongoose';
import { PaymentMethod, PaymentType, Transaction, TransactionSource } from '@app/common';
import { ClientSession } from 'mongoose';

// Controller → PaymentOrchestrator (picks) → BillPaymentStrategy (pays the
// bill, writes the transaction + ledger) → PaymentProvider (provider strategy
// only: Paystack today, swappable).

// A request to pay. `type` is fixed by the endpoint (never the client);
// `method` is the payer's choice (wallet or provider).
export interface PaymentIntent {
  type: PaymentType;
  method: PaymentMethod;
  payer: { userId: Types.ObjectId; email: string };
  amount: number; // kobo — what the purpose costs before fees (e.g. the top-up amount)
  context?: Record<string, string>; // ids the handler needs (tournamentId, entryId…)
}

// What is being paid and where the money goes, built by the BillHandler.
// Every strategy pays a Bill the same way. Example (top-up of ₦10,000):
// base 1000000, commission 0, processingFee 29562, total 1029562, payee =
// the payer's own wallet.
export interface Bill {
  type: PaymentType;
  payerId: Types.ObjectId;
  base: number; // kobo credited to the payee
  commission: number; // kobo to i-One
  processingFee: number; // kobo covering the provider's fee (0 when paid from a wallet)
  total: number; // kobo the payer is charged
  payeeWalletId: Types.ObjectId;
  source: TransactionSource; // ledger source of the payee's credit
  description: string;
  metadata?: Record<string, string>;
  // Credit the payee's HELD money under this key instead of their balance
  // (e.g. `tournament:<id>`: the organiser can't spend or withdraw it until
  // teams are confirmed).
  hold?: { key: string };
  // The payment's reference, when the handler had to fix it first (e.g. the
  // pass row it created carries it). Otherwise the orchestrator makes one.
  reference?: string;
}

// How much of a confirmed payment goes back. `entry` comes out of the payee's
// wallet (held money if it was held), `commission` out of i-One's; the payer
// gets entry + commission (the processing fee is never refunded).
export interface RefundParts {
  entry: number;
  commission: number;
}

export type PaymentOutcome =
  | { status: 'PENDING'; reference: string; checkoutUrl: string; accessCode?: string; quote: QuoteView }
  | { status: 'PAID'; reference: string; quote: QuoteView };

// The bill's amounts as shown to the app (no internal ids).
export interface QuoteView {
  amount: number;
  commission: number;
  processingFee: number;
  total: number;
}

export const toQuoteView = (bill: Bill): QuoteView => ({
  amount: bill.base,
  commission: bill.commission,
  processingFee: bill.processingFee,
  total: bill.total,
});

// HOW a bill is paid. Every way of paying implements the same methods and
// creates the same records: the payment's Transaction and its ledger entries
// (payee credit, i-One's commission and fees). One per PaymentMethod.
export interface BillPaymentStrategy {
  readonly method: PaymentMethod;
  // Starts paying the bill. The wallet strategy pays at once (PAID); the
  // provider strategy opens a checkout (PENDING) and finishes in confirm().
  pay(bill: Bill, payer: PaymentIntent['payer'], reference: string): Promise<PaymentOutcome>;
  // The money arrived (amount already checked): completes the payment's
  // transaction and writes the ledger entries. Safe to run twice
  // (redelivered webhooks): every entry's reference derives from the payment's.
  // Returns the ledger rows it created or completed.
  confirm(payment: Transaction, received: { fees?: number; channel?: string }): Promise<Types.ObjectId[]>;
  // Sends `amount` (omitted = all) of a payment back the way it came. Money
  // only — no ledger (for charges that were never credited, and top-ups).
  refund(payment: Transaction, amount: number | undefined, reason: string): Promise<void>;
  // Undoes a confirmed payment: takes `parts` back from the payee and i-One
  // in the ledger, then gives the payer entry + commission back the way they
  // paid. Each step is idempotent; the orchestrator tracks progress on the
  // payment (Transaction.refund) and retries what's left.
  reverseLedger(payment: Transaction, parts: RefundParts, tx?: ClientSession): Promise<void>;
  sendBack(payment: Transaction, total: number, reason: string): Promise<void>;
}

// WHAT a bill is for. One per PaymentType. Builds the bill and does the
// feature's own work once it's paid — never the ledger (the strategy does).
export interface BillHandler {
  readonly type: PaymentType;
  readonly allowedMethods: PaymentMethod[];
  // Same key = same open checkout (double taps, retries, second devices).
  idempotencyKey(intent: PaymentIntent): string;
  assertCanPay(intent: PaymentIntent): Promise<void>;
  bill(intent: PaymentIntent): Promise<Bill>;
  // A confirmed payment that must NOT be accepted any more (e.g. the wallet
  // was closed): the reason, or null to accept. The orchestrator refunds it.
  refuseReason(payment: Transaction): Promise<string | null>;
  // After the strategy confirmed it: the feature's own work (mark an entry
  // paid, activate a pass…). Safe to run twice.
  onPaid(payment: Transaction): Promise<void>;
  // Gives back whatever bill() set aside (e.g. a pool reservation) when the
  // bill will never be paid: paying it failed to start, or the checkout
  // expired unpaid. Gets the bill's base and metadata (also on the payment).
  releaseBill?(bill: { base: number; metadata?: Record<string, unknown> }): Promise<void>;
  // How long an unpaid provider checkout stays open before the payment jobs
  // expire it (asking the provider first) and call releaseBill. Absent = never
  // expired (a late payment is still accepted, e.g. a top-up).
  readonly checkoutTtlMs?: number;
  // A charge was refused (refuseReason, amount mismatch, no longer pending)
  // and is being sent back in full: record it on the feature's own row.
  onRefused?(payment: Transaction, reason: string): Promise<void>;
  // The provider moved a refund on (refund.processed / failed / needs-attention).
  onRefundEvent?(payment: Transaction, event: string): Promise<void>;
}

// Injection tokens: each handler/strategy registers itself under its key.
export const BILL_HANDLERS = Symbol('BILL_HANDLERS');
export const BILL_PAYMENT_STRATEGIES = Symbol('BILL_PAYMENT_STRATEGIES');
