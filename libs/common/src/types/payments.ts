// Shared payment vocabulary (see src/billing/payments).

// What a payment is for. Each value has exactly one BillHandler; the
// app refuses to start if one is missing. Values are added as each flow moves
// onto the PaymentOrchestrator.
export enum PaymentType {
  WALLET_TOPUP = 'WALLET_TOPUP',
  // A share of a tournament team's entry fee (team pool), held for the organiser.
  TOURNAMENT_ENTRY = 'TOURNAMENT_ENTRY',
  // A 30-day pass for one monthly pitch; the owner is paid at once.
  MONTHLY_PASS = 'MONTHLY_PASS',
}

// How the money moves.
export enum PaymentMethod {
  // From the payer's i-One wallet balance.
  WALLET = 'WALLET',
  // Through the active payment provider (card / bank via Paystack today).
  PROVIDER = 'PROVIDER',
}

// What processing a provider webhook did — stored on the webhook record so a
// payment can be debugged from the database alone.
export enum WebhookOutcome {
  CREDITED = 'CREDITED', // money credited to a wallet
  REFUNDED = 'REFUNDED', // charge sent back to the payer (amount mismatch, closed wallet…)
  HANDLED = 'HANDLED', // processed by a flow not yet on the orchestrator (sessions, passes, transfers)
  IGNORED = 'IGNORED', // nothing to do (unknown event or reference) — see outcomeDetail
  FAILED = 'FAILED', // processing threw — see error; the provider will retry
  REJECTED = 'REJECTED', // bad signature; body kept (sanitised) for 30 days
}

// One call we made to a provider, stored on the Transaction it belongs to.
// request/response are sanitised (no card tokens, signatures or contact details).
export interface ApiCall {
  action: string; // 'initialize' | 'verify' | 'refund' | …
  request?: Record<string, unknown>;
  response?: Record<string, unknown>;
  error?: string;
  httpStatus?: number;
  at: Date;
  durationMs: number;
}
