// Tournaments v2 cleanup. Run once, right after the v2 release is deployed
// and BEFORE anyone creates a tournament:
//
//   npm run cleanup:v1-tournaments -- --dry-run   # report only, writes nothing
//   npm run cleanup:v1-tournaments                # for real
//
// v1 tournaments were never used by the app (only test and App Review demo
// data). This script:
//
//  1. Refuses to run if any v1 tournament payment was PAID — that is real
//     money and needs a person to refund or reconcile it first.
//  2. Drops v1 indexes that break v2, above all the unique index on
//     tournaments.code: v2 tournaments have no code, so the second one would
//     fail as a duplicate null.
//  3. Deletes v1 tournaments (no `format` field), their teams and the v1
//     tournamentpayments rows.
//  4. Removes Location.tournamentFee (never written by any endpoint; the
//     owner's tournament price is now tournamentHirePerHour). Values found
//     are listed first and are not copied.
//
// Afterwards re-run `npm run seed:app-review-demo` so the demo has a v2
// tournament. Safe to re-run: everything it touches is gone after one run.
import 'dotenv/config';
import mongoose, { model, Schema } from 'mongoose';

const MIGRATION_ID = 'cleanup-v1-tournaments-2026-12';
const DRY_RUN = process.argv.includes('--dry-run');
const V1_INDEXES = ['code_1', 'location_1_status_1', 'organizer_1'];

const MigrationModel = model('Migration', new Schema({ _id: String, appliedAt: Date, summary: Object }, { versionKey: false }));

async function run() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is not set');
  await mongoose.connect(uri);
  const db = mongoose.connection.db!;
  console.log(`${DRY_RUN ? '[DRY RUN] ' : ''}Tournaments v1 cleanup`);

  const payments = db.collection('tournamentpayments');
  const paid = await payments.find({ status: 'PAID' }).project({ reference: 1, amount: 1, tournamentId: 1 }).toArray();
  if (paid.length) {
    console.error(`REFUSING: ${paid.length} v1 tournament payment(s) were PAID — refund/reconcile them first:`);
    for (const p of paid) console.error(`  ${p.reference}  ${p.amount} kobo  tournament ${p.tournamentId}`);
    process.exitCode = 1;
    return;
  }
  const paymentCount = await payments.countDocuments();

  const tournaments = db.collection('tournaments');
  const v1 = await tournaments.find({ format: { $exists: false } }).project({ _id: 1, name: 1 }).toArray();
  const v1Ids = v1.map((t) => t._id);
  const teamCount = v1Ids.length ? await db.collection('teams').countDocuments({ tournamentId: { $in: v1Ids } }) : 0;
  const existingIndexes = (await tournaments.indexes().catch(() => [])).map((i) => i.name ?? '');
  const toDrop = V1_INDEXES.filter((name) => existingIndexes.includes(name));

  const locations = db.collection('locations');
  const withFee = await locations
    .find({ tournamentFee: { $exists: true } })
    .project({ name: 1, tournamentFee: 1 })
    .toArray();

  console.log(`  v1 tournaments: ${v1.length}${v1.length ? ` (${v1.map((t) => t.name).join(', ')})` : ''}`);
  console.log(`  their teams: ${teamCount}`);
  console.log(`  v1 payment rows (none PAID): ${paymentCount}`);
  console.log(`  v1 indexes to drop: ${toDrop.join(', ') || 'none'}`);
  console.log(`  pitches with the old tournamentFee: ${withFee.length}`);
  for (const l of withFee) console.log(`    ${l.name}: ${l.tournamentFee} kobo (not copied — owners set tournamentHirePerHour)`);

  if (DRY_RUN) return;

  const marker = await MigrationModel.findById(MIGRATION_ID);
  if (marker) console.log(`  (already applied at ${marker.get('appliedAt')} — re-running is harmless)`);

  for (const name of toDrop) await tournaments.dropIndex(name);
  if (v1Ids.length) {
    await db.collection('teams').deleteMany({ tournamentId: { $in: v1Ids } });
    await tournaments.deleteMany({ _id: { $in: v1Ids } });
  }
  if (paymentCount) await payments.deleteMany({});
  if (withFee.length) await locations.updateMany({ tournamentFee: { $exists: true } }, { $unset: { tournamentFee: '' } });

  const summary = { tournaments: v1.length, teams: teamCount, payments: paymentCount, indexes: toDrop, pitches: withFee.length };
  await MigrationModel.updateOne({ _id: MIGRATION_ID }, { $set: { appliedAt: new Date(), summary } }, { upsert: true });
  console.log('Done.', JSON.stringify(summary));
}

run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
