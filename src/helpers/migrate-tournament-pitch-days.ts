// One-off backfill for per-pitch tournament days (see
// libs/common/src/schemas/tournament.schema.ts, TournamentPitch.days).
// RUN BEFORE DEPLOYING — clash checks, the availability calendar and fixture
// scheduling now read each booking's own days, so a booking without them
// would hold nothing.
//
//   npm run migrate:tournament-pitch-days
//
// Every booking that has no days gets a copy of its tournament's days, each
// with the booking's status (and decision time / reason). That is exactly
// what a booking meant before, so existing tournaments behave as they did.
// Safe to re-run: only bookings still missing days are touched.
import 'dotenv/config';
import mongoose, { model } from 'mongoose';
import { Tournament, TournamentSchema } from '@app/common/schemas/tournament.schema';
import { legacyBookingDays } from 'src/tournaments/schedule/pitch-days';

const MONGO_URI = process.env.MONGODB_URI;
if (!MONGO_URI) {
  throw new Error('MONGODB_URI is not set in the environment');
}

const TournamentModel = model<Tournament>('Tournament', TournamentSchema);
const missingDays = { pitches: { $elemMatch: { $or: [{ days: { $exists: false } }, { days: { $size: 0 } }] } } };

async function migrate() {
  try {
    await mongoose.connect(MONGO_URI!);
    console.log('Connected to MongoDB');
    const before = await TournamentModel.countDocuments(missingDays);
    console.log(`Tournaments with bookings missing days: ${before}`);

    let updated = 0;
    const cursor = TournamentModel.find(missingDays).select('days pitches').lean<Tournament>().cursor();
    for await (const t of cursor) {
      const pitches = t.pitches.map((p) => (p.days?.length ? p : { ...p, days: legacyBookingDays(t.days, p) }));
      // Only if still missing, so a booking changed meanwhile isn't overwritten.
      const res = await TournamentModel.updateOne({ _id: t._id, ...missingDays }, { $set: { pitches } });
      updated += res.modifiedCount;
    }
    console.log(`Tournaments updated: ${updated}`);
    console.log(`Remaining with bookings missing days: ${await TournamentModel.countDocuments(missingDays)}. Done.`);
  } catch (error) {
    console.error('Migration failed:', (error as Error).message);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

migrate();
