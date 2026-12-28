// Fills Location.city for existing pitches from their address. Run once
// after the release that adds pitch cities:
//
//   npm run migrate:pitch-cities -- --dry-run   # report only, writes nothing
//   npm run migrate:pitch-cities                # for real
//
// Only pitches without a city are touched, and only when the address points
// to exactly one of our cities (src/locations/pitch-city.ts). The rest are
// listed so their owners can set it (PATCH /location/:locationId/city). A
// pitch without a city can still be picked for any tournament; it just isn't
// matched to one city until it has one. Safe to re-run.
import 'dotenv/config';
import mongoose, { model, Schema } from 'mongoose';
import { Location, LocationSchema } from '@app/common';
import { cityFromAddress } from 'src/locations/pitch-city';

const MIGRATION_ID = 'pitch-cities-2026-12';
const DRY_RUN = process.argv.includes('--dry-run');

const MigrationModel = model('Migration', new Schema({ _id: String, appliedAt: Date, summary: Object }, { versionKey: false }));
const LocationModel = model<Location>('Location', LocationSchema);

async function run() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI is not set');
  await mongoose.connect(uri);
  console.log(`${DRY_RUN ? '[DRY RUN] ' : ''}Pitch cities`);

  const pitches = await LocationModel.find({ $or: [{ city: { $exists: false } }, { city: null }] })
    .select('name address owner')
    .lean();

  const matched = pitches.map((p) => ({ ...p, city: cityFromAddress(p.address) }));
  const found = matched.filter((p) => p.city);
  const unknown = matched.filter((p) => !p.city);

  console.log(`  pitches without a city: ${pitches.length}`);
  console.log(`  matched from address: ${found.length}`);
  for (const p of found) console.log(`    ${p.name} → ${p.city}   (${p.address})`);
  console.log(`  owner must set: ${unknown.length}`);
  for (const p of unknown) console.log(`    ${p.name} (${p._id}, owner ${p.owner ?? 'none'}): "${p.address}"`);

  if (DRY_RUN) return;

  for (const p of found) {
    await LocationModel.updateOne({ _id: p._id, $or: [{ city: { $exists: false } }, { city: null }] }, { $set: { city: p.city } });
  }
  const summary = { checked: pitches.length, set: found.length, ownerMustSet: unknown.length };
  await MigrationModel.updateOne({ _id: MIGRATION_ID }, { $set: { appliedAt: new Date(), summary } }, { upsert: true });
  console.log('Done.', JSON.stringify(summary));
}

run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
