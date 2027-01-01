import { Types } from 'mongoose';
import { LOCATION_TIER, PLAYER_POSITION } from '@app/common';
import { lagosDateKey, lagosMidnight } from '@app/common/utils/lagos-time';
import { authCookie, createE2eTestApp, E2eTestApp } from './helpers/e2e-app';

// Squads that grow: no fixed squad size (a team's 30 players at most), at
// least playersPerSide to enter, and the captain changes the squad until the
// last match. After entries close the squad never drops below
// playersPerSide and the entry's status never changes. Free tournament: no
// money moves.
jest.setTimeout(240_000);

const DAY = 24 * 60 * 60 * 1000;
const dateIn = (days: number) => lagosDateKey(new Date(Date.now() + days * DAY));
const at = (date: string, hhmm: string) => {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  return new Date(lagosMidnight(y, m, d).getTime() + (h * 60 + mi) * 60_000).toISOString();
};

type Player = { id: string; cookie: string[] };

describe('squads that grow (e2e)', () => {
  let ctx: E2eTestApp;
  let phoneSeq = Math.floor(Math.random() * 80_000_000);

  beforeAll(async () => {
    ctx = await createE2eTestApp();
  });
  afterAll(async () => {
    await ctx?.close();
  });

  const register = async (name: string, isOwner = false): Promise<Player> => {
    const suffix = new Types.ObjectId().toString();
    const body = {
      firstName: name, lastName: 'Test', nickname: `${name.toLowerCase()}_${suffix.slice(-6)}`,
      email: `${name.toLowerCase()}_${suffix}@example.com`, password: 'Password123!',
      phoneNumber: `080${String(10_000_000 + phoneSeq++)}`, address: '1 Test Street', position: PLAYER_POSITION.MIDFIELDER,
      location: { type: 'Point', coordinates: [3.3792, 6.5244] }, height: 180, dateOfBirth: '1995-01-01T00:00:00.000Z', isOwner,
    };
    const reg = await ctx.agent.post('/i-one/user/register').send(body);
    if (reg.status !== 201) throw new Error(`register ${name}: ${reg.status} ${JSON.stringify(reg.body)}`);
    const user = reg.body;
    await ctx.connection.collection('users').updateOne(
      { _id: new Types.ObjectId(user._id) },
      { $set: { emailVerified: true, isOwner, ...(isOwner && { ownerOnboardingStatus: 'APPROVED' }) } },
    );
    if (isOwner) {
      await ctx.connection.collection('verifications').insertOne({
        userId: new Types.ObjectId(user._id), status: 'APPROVED', idType: 'NIN', idNumber: '1', address: 'x',
        frontUrl: 'x', backUrl: 'x', locationPictures: [], createdAt: new Date(), updatedAt: new Date(),
      });
    }
    const login = await ctx.agent.post('/i-one/auth/user/login').send({ email: body.email, password: body.password }).expect(201);
    return { id: user._id as string, cookie: authCookie(login) };
  };

  // OPEN, free: 2 teams, 2 a side, no squad size.
  const openTournament = async (organiser: Player) => {
    const owner = await register('Owner', true);
    const loc = await ctx.agent.post('/i-one/location/register').set('Cookie', owner.cookie).send({
      openingHour: '06:00', closingHour: '23:00', name: `Turf ${phoneSeq}`, address: 'Turf Road', tier: LOCATION_TIER.FREE,
      pitchPhoto: 'https://example.test/p.jpg', location: { type: 'Point', coordinates: [3.6 + Math.random() / 10, 6.45] },
    }).expect(201);
    await ctx.connection.collection('locations').updateOne({ _id: new Types.ObjectId(loc.body._id) }, { $set: { status: 'active', city: 'Lagos' } });
    const date = dateIn(10 + Math.floor(Math.random() * 40));
    const created = (await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie).send({
      name: 'Island Christmas Cup', city: 'Lagos', format: 'KNOCKOUT', teamCount: 2, playersPerSide: 2, matchLengthMin: 30, changeoverMin: 10,
      days: [{ date, startTime: '14:00', mustFinishBy: '17:00' }], pitchIds: [loc.body._id],
      entry: { mode: 'FREE', amount: 0, closesAt: at(date, '09:00') },
      prize: { type: 'OTHER', description: 'Trophy' },
    }).expect(201)).body;
    const submitted = (await ctx.agent.post(`/i-one/tournaments/${created._id}/submit`).set('Cookie', organiser.cookie).expect(201)).body;
    await ctx.agent.post(`/i-one/pitch-owner/tournament-bookings/${submitted.pitches[0].bookingId}/approve`).set('Cookie', owner.cookie).expect(201);
    return created._id as string;
  };

  const club = async (captain: Player, name: string, players: Player[]) => {
    const created = (await ctx.agent.post('/i-one/teams').set('Cookie', captain.cookie).send({ name, city: 'Lagos' }).expect(201)).body;
    for (const p of players) await ctx.agent.post('/i-one/teams/join').set('Cookie', p.cookie).send({ code: created.inviteCode }).expect(201);
    return created._id as string;
  };
  const enter = (t: string, p: Player, teamId: string, players: Player[]) =>
    ctx.agent.post(`/i-one/tournaments/${t}/entries`).set('Cookie', p.cookie).send({ teamId, playerIds: players.map((x) => x.id) });
  const ask = (t: string, p: Player, teamId: string, note?: string) =>
    ctx.agent.post(`/i-one/tournaments/${t}/entry-requests`).set('Cookie', p.cookie).send({ teamId, note });
  const squad = (t: string, p: Player, entryId: string, body: { add?: Player[]; remove?: Player[] }) =>
    ctx.agent.patch(`/i-one/tournaments/${t}/entries/${entryId}/squad`).set('Cookie', p.cookie).send({
      add: body.add?.map((x) => x.id), remove: body.remove?.map((x) => x.id),
    });
  const outbox = (type: string, to: Player) => ctx.connection.collection('notificationoutbox').find({ type, targetUserId: new Types.ObjectId(to.id) }).toArray();

  it('enter with at least playersPerSide; after entries close: add new team members (notified), never below the minimum, status fixed; over when completed', async () => {
    const [emeka, ada, bola, chi, dayo, ese, femi] = await Promise.all(['Emeka', 'Ada', 'Bola', 'Chi', 'Dayo', 'Ese', 'Femi'].map((n) => register(n)));
    const t = await openTournament(emeka);
    expect((await ctx.agent.get(`/i-one/tournaments/${t}`).expect(200)).body.squadSize).toBeNull();
    const lions = await club(ada, 'Lekki Lions', [bola, chi]);
    const tigers = await club(ese, 'Ajah Tigers', [femi]);

    expect((await enter(t, ada, lions, [ada]).expect(400)).body.details.code).toBe('SQUAD_TOO_SMALL');
    const entry = (await enter(t, ada, lions, [ada, chi]).expect(201)).body;
    expect(entry).toMatchObject({ status: 'READY', players: 2, maxPlayers: 30 });
    await enter(t, ese, tigers, [ese, femi]).expect(201);
    await ctx.agent.post(`/i-one/tournaments/${t}/close-entries`).set('Cookie', emeka.cookie).expect(201);
    expect((await ctx.connection.collection('tournaments').findOne({ _id: new Types.ObjectId(t) }))?.status).toBe('TEAMS_LOCKED');

    // A new player joins the team after entries closed: the captain is asked (once).
    const code = (await ctx.connection.collection('clubs').findOne({ _id: new Types.ObjectId(lions) }))!.inviteCode;
    await ctx.agent.post('/i-one/teams/join').set('Cookie', dayo.cookie).send({ code }).expect(201);
    const asked = await ctx.connection.collection('notificationoutbox').find({ targetUserId: new Types.ObjectId(ada.id), dedupeKey: `squad-suggest:${entry._id}:${dayo.id}` }).toArray();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ type: 'TOURNAMENT_ENTRY_UPDATE', body: 'Add them to your Island Christmas Cup squad?' });
    expect(asked[0].title).toMatch(/^dayo_.* joined Lekki Lions$/);

    // The captain adds them (and Bola): they're told; the status doesn't move.
    const grown = (await squad(t, ada, entry._id, { add: [dayo, bola] }).expect(200)).body;
    expect(grown).toMatchObject({ status: 'READY', players: 4 });
    expect(await outbox('TOURNAMENT_ENTRY_UPDATE', dayo)).toEqual([expect.objectContaining({ title: "You're in the Lekki Lions squad" })]);

    // Never below 2 once entries have closed, all-or-nothing per request.
    expect((await squad(t, ada, entry._id, { remove: [bola, dayo, chi] }).expect(400)).body.details.code).toBe('SQUAD_TOO_SMALL');
    expect((await squad(t, ada, entry._id, { remove: [bola, dayo] }).expect(200)).body).toMatchObject({ status: 'READY', players: 2 });
    expect((await ctx.agent.delete(`/i-one/tournaments/${t}/entries/${entry._id}/players/${chi.id}`).set('Cookie', chi.cookie).expect(400)).body.details.code)
      .toBe('SQUAD_TOO_SMALL');

    // While LIVE too; then over.
    await ctx.connection.collection('tournaments').updateOne({ _id: new Types.ObjectId(t) }, { $set: { status: 'LIVE' } });
    expect((await squad(t, ada, entry._id, { add: [bola] }).expect(200)).body.players).toBe(3);
    // Fix #9: leaving the team leaves its squad too, where the rules allow.
    const bolaLeft = (await ctx.agent.delete(`/i-one/teams/${lions}/players/${bola.id}`).set('Cookie', bola.cookie).expect(200)).body;
    expect(bolaLeft).toEqual({ removed: true, leftSquads: [{ tournamentId: t, name: 'Island Christmas Cup', entryId: entry._id }], stillInSquads: [] });
    // Chi too, but the squad is down to the 2 on the pitch: Chi stays in it.
    const chiLeft = (await ctx.agent.delete(`/i-one/teams/${lions}/players/${chi.id}`).set('Cookie', ada.cookie).expect(200)).body;
    expect(chiLeft).toMatchObject({ leftSquads: [], stillInSquads: [{ entryId: entry._id, reason: 'SQUAD_TOO_SMALL' }] });
    const squadNow = await ctx.connection.collection('teams').findOne({ _id: new Types.ObjectId(entry._id) });
    expect(squadNow?.players.map(String).sort()).toEqual([ada.id, chi.id].sort());
    await ctx.connection.collection('tournaments').updateOne({ _id: new Types.ObjectId(t) }, { $set: { status: 'COMPLETED' } });
    expect((await squad(t, ada, entry._id, { add: [bola] }).expect(400)).body.details.code).toBe('TOURNAMENT_OVER');
  });

  it('a squad holds at most a team\'s 30 players', async () => {
    const [emeka, ada, bola, chi] = await Promise.all(['Emeka', 'Ada', 'Bola', 'Chi'].map((n) => register(n)));
    const t = await openTournament(emeka);
    const lions = await club(ada, 'Lekki Lions', [bola, chi]);
    const entry = (await enter(t, ada, lions, [ada, bola]).expect(201)).body;
    const filler = Array.from({ length: 28 }, () => new Types.ObjectId());
    await ctx.connection.collection('teams').updateOne({ _id: new Types.ObjectId(entry._id) }, { $push: { players: { $each: filler } } } as object);
    expect((await squad(t, ada, entry._id, { add: [chi] }).expect(409)).body.details.code).toBe('TEAM_FULL');
  });
});
