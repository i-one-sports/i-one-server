import { Types } from 'mongoose';
import { Transaction, TransactionSource, TransactionType, WalletBucket } from '@app/common';
import { Posting } from '../../services/wallet-posting.service';
import { RefundParts } from '../payment.types';

// The ledger side of refunding a confirmed payment, the same for every
// strategy: the payee gives back the entry (from held money if it was held),
// i-One gives back its commission. References derive from the payment's, so
// posting them again does nothing.
export function reversalPostings(payment: Transaction, parts: RefundParts, platformWalletId: Types.ObjectId): Posting[] {
  const meta = { payment: payment.reference, paymentType: String(payment.paymentType) };
  const postings: Posting[] = [];
  if (parts.entry > 0) {
    postings.push({
      walletId: payment.walletId,
      type: TransactionType.DEBIT,
      amount: parts.entry,
      source: TransactionSource.TOURNAMENT_REFUND,
      reference: `REFUND_${payment.reference}`,
      bucket: payment.holdKey ? WalletBucket.HELD : WalletBucket.BALANCE,
      holdKey: payment.holdKey,
      description: `Refund: ${payment.description ?? payment.reference}`,
      metadata: meta,
    });
  }
  if (parts.commission > 0) {
    postings.push({
      walletId: platformWalletId,
      type: TransactionType.DEBIT,
      amount: parts.commission,
      source: TransactionSource.COMMISSION_REVERSAL,
      reference: `COMMISSION_REVERSAL_${payment.reference}`,
      metadata: meta,
    });
  }
  return postings;
}
