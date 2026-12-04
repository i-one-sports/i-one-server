// Removes card tokens, signatures and customers' contact details from
// provider data already stored in production — the same cleaning every new
// webhook and provider call now gets (src/billing/payments/providers/sanitize.ts).
//
//   npm run sanitize:webhook-payloads -- --dry-run   # counts only, writes nothing
//   npm run sanitize:webhook-payloads                # for real
//
// Cleans:
//  1. webhookevents.payload — every webhook stored so far (Paystack's
//     charge.success carries the reusable authorization_code, email, phone).
//  2. transactions.metadata.paystackData — old wallet top-ups copied the raw
//     Paystack response there.
// Only the sensitive fields change (replaced by "[removed]"); amounts,
// references, statuses, fees, bank and card brand/last 4 stay. Safe to re-run:
// cleaned rows are marked and skipped.
import 'dotenv/config';
import mongoose from 'mongoose';
import { sanitize } from 'src/billing/payments/providers/sanitize';

const DRY_RUN = process.argv.includes('--dry-run');
const BATCH = 500;

type Row = { _id: mongoose.Types.ObjectId; [key: string]: unknown };

async function cleanCollection(
  db: mongoose.mongo.Db,
  collection: string,
  field: string,
  filter: Record<string, unknown>,
): Promise<{ checked: number; changed: number }> {
  const coll = db.collection<Row>(collection);
  const query = { ...filter, sanitizedAt: { $exists: false } };
  let checked = 0;
  let changed = 0;
  const cursor = coll.find(query).project({ [field.split('.')[0]]: 1 }).batchSize(BATCH);
  let ops: mongoose.mongo.AnyBulkWriteOperation<Row>[] = [];

  for await (const row of cursor) {
    checked++;
    const current = field.split('.').reduce<unknown>((value, key) => (value as Record<string, unknown> | undefined)?.[key], row);
    const cleaned = sanitize(current);
    const isChanged = JSON.stringify(cleaned) !== JSON.stringify(current);
    if (isChanged) changed++;
    if (!DRY_RUN) {
      ops.push({
        updateOne: {
          filter: { _id: row._id },
          update: { $set: { ...(isChanged && { [field]: cleaned }), sanitizedAt: new Date() } },
        },
      });
      if (ops.length >= BATCH) {
        await coll.bulkWrite(ops, { ordered: false });
        ops = [];
      }
    }
  }
  if (ops.length) await coll.bulkWrite(ops, { ordered: false });
  return { checked, changed };
}

async function run() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is not set');
  await mongoose.connect(uri);
  const db = mongoose.connection.db!;
  console.log(`${DRY_RUN ? '[DRY RUN] ' : ''}Sanitising stored provider data on ${new URL(uri.replace('mongodb+srv', 'http')).host}`);

  const webhooks = await cleanCollection(db, 'webhookevents', 'payload', {});
  console.log(`  webhook events: ${webhooks.checked} checked, ${webhooks.changed} contained card tokens / contact details`);

  const topUps = await cleanCollection(db, 'transactions', 'metadata.paystackData', { 'metadata.paystackData': { $exists: true } });
  console.log(`  transactions with a raw Paystack copy: ${topUps.checked} checked, ${topUps.changed} contained card tokens / contact details`);

  console.log(DRY_RUN ? 'Dry run — nothing written.' : 'Done.');
}

run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
