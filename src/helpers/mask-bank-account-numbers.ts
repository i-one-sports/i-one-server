// Reduces payout bank account numbers already stored to their last 4 digits
// ("******3411") wherever Paystack already holds the full number — the same
// thing every new bank account, activation and stored provider payload now
// gets (libs/common/src/utils/account-number.ts).
//
//   npm run mask:bank-account-numbers              # dry run: counts only, writes nothing
//   npm run mask:bank-account-numbers -- --apply   # for real
//
// Masks:
//  1. bankaccounts.accountNumber — accounts that have a Paystack recipient.
//     PENDING accounts (owners awaiting KYC approval) keep the full number:
//     their recipient is only created on approval and needs it.
//  2. transactions.metadata.accountNumber — withdrawals copied it there. Only
//     this metadata field changes: amounts, types, statuses and references
//     are untouched, so no balance moves.
//  3. webhookevents.payload and transactions.apiCalls — any account_number
//     in a stored Paystack payload (transfer events carry the recipient's).
// Safe to re-run: masked values are skipped.
import 'dotenv/config';
import mongoose from 'mongoose';
import { maskAccountNumber } from '@app/common/utils/account-number';
import { sanitize } from 'src/billing/payments/providers/sanitize';

const APPLY = process.argv.includes('--apply');
const UNMASKED = /^[^*]/;
const UNMASKED_IN_JSON = /"account_?number":"?[0-9]/i;

type Row = { _id: mongoose.Types.ObjectId; [key: string]: unknown };

async function maskBankAccounts(db: mongoose.mongo.Db) {
  const coll = db.collection<Row>('bankaccounts');
  const rows = await coll
    .find({ paystackRecipientCode: { $nin: [null, ''] }, accountNumber: UNMASKED })
    .project<{ _id: mongoose.Types.ObjectId; accountNumber: string; status: string }>({ accountNumber: 1, status: 1 })
    .toArray();
  for (const row of rows) {
    if (APPLY) await coll.updateOne({ _id: row._id, accountNumber: row.accountNumber }, { $set: { accountNumber: maskAccountNumber(row.accountNumber) } });
  }
  const pendingKept = await coll.countDocuments({ status: 'PENDING', paystackRecipientCode: { $in: [null, ''] } });
  return { masked: rows.length, byStatus: count(rows.map((r) => r.status)), pendingKept };
}

async function maskWithdrawalMetadata(db: mongoose.mongo.Db) {
  const coll = db.collection<Row>('transactions');
  const rows = await coll
    .find({ 'metadata.accountNumber': UNMASKED })
    .project<{ _id: mongoose.Types.ObjectId; metadata: { accountNumber: string } }>({ 'metadata.accountNumber': 1 })
    .toArray();
  for (const row of rows) {
    const current = row.metadata.accountNumber;
    // Only metadata.accountNumber is set; the filter on its current value
    // makes a concurrent change a no-op rather than an overwrite.
    if (APPLY) await coll.updateOne({ _id: row._id, 'metadata.accountNumber': current }, { $set: { 'metadata.accountNumber': maskAccountNumber(current) } });
  }
  return { masked: rows.length };
}

async function maskStoredPayloads(db: mongoose.mongo.Db, collection: string, field: string) {
  const coll = db.collection<Row>(collection);
  let masked = 0;
  for await (const row of coll.find({ [field]: { $exists: true } }).project({ [field]: 1 })) {
    const current = row[field];
    if (!UNMASKED_IN_JSON.test(JSON.stringify(current))) continue;
    masked++;
    if (APPLY) await coll.updateOne({ _id: row._id }, { $set: { [field]: Array.isArray(current) ? current.map((c) => sanitize(c)) : sanitize(current) } });
  }
  return { masked };
}

function count(values: string[]): Record<string, number> {
  return values.reduce<Record<string, number>>((acc, v) => ({ ...acc, [v]: (acc[v] ?? 0) + 1 }), {});
}

async function main() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is not set in the environment');
  await mongoose.connect(uri);
  const db = mongoose.connection.db;
  if (!db) throw new Error('No database connection');
  console.log(APPLY ? 'APPLYING' : 'DRY RUN (nothing written; pass --apply to write)');
  console.log('bankaccounts:', await maskBankAccounts(db));
  console.log('transactions.metadata:', await maskWithdrawalMetadata(db));
  console.log('webhookevents.payload:', await maskStoredPayloads(db, 'webhookevents', 'payload'));
  console.log('transactions.apiCalls:', await maskStoredPayloads(db, 'transactions', 'apiCalls'));
  await mongoose.disconnect();
}

main().catch(async (err: unknown) => {
  console.error(err);
  await mongoose.disconnect();
  process.exit(1);
});


