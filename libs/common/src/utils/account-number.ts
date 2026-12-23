// A bank account number reduced to its last 4 digits: "0405543411" →
// "******3411". Once Paystack holds the account as a transfer recipient we
// only keep this (bank, name and last 4 are enough to show it), not the full
// number. Already-masked values come back unchanged.
const MASK = '******';

export function isMaskedAccountNumber(value: string): boolean {
  return value.startsWith('*');
}

export function maskAccountNumber(value: string): string {
  const trimmed = value.trim();
  if (isMaskedAccountNumber(trimmed)) return trimmed;
  return `${MASK}${trimmed.slice(-4)}`;
}
