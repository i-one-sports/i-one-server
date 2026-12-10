// One-off backfill for clubs (teams that live on across tournaments; see
// libs/common/src/schemas/club.schema.ts). RUN BEFORE DEPLOYING.
//
//   npm run migrate:clubs
//
// Every tournament team entry (`teams` collection) without `club` gets its
// own new club: same name, logo, description, captain and players, the
// tournament's city, a new invite code. Entries are NOT merged: two entries
// with the same captain and name become two clubs (the captain can archive
// one). Safe to re-run: only entries still missing `club` are touched, and
// the club is created only if the entry is still missing it.
import 'dotenv/config';
import mongoose, { model, Types } from 'mongoose';
import { Club, ClubSchema, ClubStatus } from '@app/common/schemas/club.schema';
import { Team, TeamSchema } from '@app/common/schemas/team.schema';
import { Tournament, TournamentSchema } from '@app/common/schemas/tournament.schema';
import { newJoinCode } from '@app/common/utils/code.util';

const MONGO_URI = process.env.MONGODB_URI;
if (!MONGO_URI) {
  throw new Error('MONGODB_URI is not set in the environment');
}

const ClubModel = model<Club>('Club', ClubSchema);
const TeamModel = model<Team>('Team', TeamSchema);
const TournamentModel = model<Tournament>('Tournament', TournamentSchema);
const missingClub = { club: { $exists: false } };

async function migrate() {
  try {
    await mongoose.connect(MONGO_URI!);
    console.log('Connected to MongoDB');
    // createIndexes only adds missing ones (syncIndexes would also drop any
    // index not in the schema).
    await ClubModel.createIndexes(); // unique inviteCode before inserting
    await TeamModel.createIndexes(); // one active entry per club
    console.log(`Team entries without a club: ${await TeamModel.countDocuments(missingClub)}`);

    const cities = new Map<string, Tournament['city']>();
    let created = 0;
    const cursor = TeamModel.find(missingClub).lean<Team>().cursor();
    for await (const entry of cursor) {
      const key = entry.tournamentId.toString();
      if (!cities.has(key)) {
        const t = await TournamentModel.findById(entry.tournamentId).select('city').lean<Pick<Tournament, 'city'>>();
        if (!t?.city) {
          console.warn(`Skipped entry ${entry._id}: its tournament has no city`);
          continue;
        }
        cities.set(key, t.city);
      }

      const session = await mongoose.startSession();
      let made = false;
      try {
        await session.withTransaction(async () => {
          made = false; // the callback can be retried
          const clubId = new Types.ObjectId();
          const res = await TeamModel.updateOne({ _id: entry._id, ...missingClub }, { $set: { club: clubId } }, { session });
          if (res.modifiedCount !== 1) return; // done meanwhile
          // The captain is always one of the players.
          const players = entry.players.some((p) => p.equals(entry.captain)) ? entry.players : [entry.captain, ...entry.players];
          await ClubModel.create(
            [
              {
                _id: clubId,
                name: entry.name,
                logo: entry.logo ?? '',
                description: entry.description ?? '',
                city: cities.get(key),
                captain: entry.captain,
                players,
                inviteCode: newJoinCode(),
                status: ClubStatus.ACTIVE,
              },
            ],
            { session },
          );
          made = true;
        });
        if (made) created++;
      } finally {
        await session.endSession();
      }
    }
    console.log(`Clubs created: ${created}`);
    console.log(`Remaining entries without a club: ${await TeamModel.countDocuments(missingClub)}. Done.`);
  } catch (error) {
    console.error('Migration failed:', (error as Error).message);
    process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

migrate();
