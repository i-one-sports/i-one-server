import { Types } from 'mongoose';
import { LOCATION_TIER, PLAYER_POSITION } from '@app/common';
import { lagosDateKey, lagosMidnight } from '@app/common/utils/lagos-time';
import { authCookie, createE2eTestApp, E2eTestApp } from './helpers/e2e-app';

// Teams that live on across tournaments (`Club`, under /teams) over real
// HTTP on the test Mongo replica set: create, invite, join, leave, hand
// over, reset the code, archive; old apps' in-tournament register/join keep
// a club in sync; account deletion and captaincy.
jest.setTimeout(240_000);

const DAY = 24 * 60 * 60 * 1000;
const dateIn = (days: number) => lagosDateKey(new Date(Date.now() + days * DAY));
const at = (date: string, hhmm: string) => {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  return new Date(lagosMidnight(y, m, d).getTime() + (h * 60 + mi) * 60_000).toISOString();
};

type Player = { id: string; cookie: string[] };

describe('teams that live on (e2e)', () => {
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

  // An OPEN, free tournament for 2 teams of up to 3 (2 a side).
  const openTournament = async (organiser: Player) => {
    const owner = await register('Owner', true);
    const loc = await ctx.agent.post('/i-one/location/register').set('Cookie', owner.cookie).send({
      openingHour: '06:00', closingHour: '23:00', name: `Turf ${phoneSeq}`, address: 'Turf Road', tier: LOCATION_TIER.FREE,
      pitchPhoto: 'https://example.test/p.jpg', location: { type: 'Point', coordinates: [3.6 + Math.random() / 10, 6.45] },
    }).expect(201);
    await ctx.connection.collection('locations').updateOne({ _id: new Types.ObjectId(loc.body._id) }, { $set: { status: 'active', city: 'Lagos' } });
    const date = dateIn(10 + Math.floor(Math.random() * 40));
    const created = (await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie).send({
      name: 'Lekki Cup', city: 'Lagos', format: 'KNOCKOUT', teamCount: 2, squadSize: 3, playersPerSide: 2, matchLengthMin: 30, changeoverMin: 10,
      days: [{ date, startTime: '14:00', mustFinishBy: '17:00' }], pitchIds: [loc.body._id],
      entry: { mode: 'FREE', amount: 0, closesAt: at(date, '09:00') },
      prize: { type: 'OTHER', description: 'Trophy' },
    }).expect(201)).body;
    const submitted = (await ctx.agent.post(`/i-one/tournaments/${created._id}/submit`).set('Cookie', organiser.cookie).expect(201)).body;
    await ctx.agent.post(`/i-one/pitch-owner/tournament-bookings/${submitted.pitches[0].bookingId}/approve`).set('Cookie', owner.cookie).expect(201);
    return created._id as string;
  };

  const create = (p: Player, body: object) => ctx.agent.post('/i-one/teams').set('Cookie', p.cookie).send(body);
  const get = (p: Player, id: string) => ctx.agent.get(`/i-one/teams/${id}`).set('Cookie', p.cookie);
  const join = (p: Player, code: string) => ctx.agent.post('/i-one/teams/join').set('Cookie', p.cookie).send({ code });
  const clubDoc = (id: string) => ctx.connection.collection('clubs').findOne({ _id: new Types.ObjectId(id) });

  it('create → invite preview → join by code → edit, leave, remove, hand over, reset code, archive', async () => {
    const [ada, bola, chi, dayo] = await Promise.all(['Ada', 'Bola', 'Chi', 'Dayo'].map((n) => register(n)));

    await create(ada, { name: 'Lekki Lions', city: 'Atlantis' }).expect(400);
    const team = (await create(ada, { name: ' Lekki Lions ', city: 'Lagos', colour: '#1E88E5' }).expect(201)).body;
    expect(team).toMatchObject({ name: 'Lekki Lions', city: 'Lagos', colour: '#1E88E5', isCaptain: true, isPlayer: true, playerCount: 1, maxPlayers: 30, tournaments: [] });
    expect(team.inviteCode).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
    const code: string = team.inviteCode;

    // The link's preview: signed out, no people; signed in, the captain too.
    const guest = (await ctx.agent.get(`/i-one/teams/invite/${code}`).expect(200)).body;
    expect(guest).toEqual({ _id: team._id, name: 'Lekki Lions', logo: '', colour: '#1E88E5', city: 'Lagos', playerCount: 1, full: false });
    const signedIn = (await ctx.agent.get(`/i-one/teams/invite/${code.toLowerCase()}`).set('Cookie', bola.cookie).expect(200)).body;
    expect(signedIn).toMatchObject({ captain: { firstName: 'Ada' }, alreadyIn: false });

    // Not a player yet: sees the team but not its code.
    expect((await get(bola, team._id).expect(200)).body.inviteCode).toBeUndefined();

    await join(bola, code.toLowerCase()).expect(201);
    await join(bola, code).expect(201); // again: no-op
    const joined = (await join(chi, code).expect(201)).body;
    expect(joined).toMatchObject({ isPlayer: true, isCaptain: false, playerCount: 3, inviteCode: code });
    expect(joined.players.map((p: { firstName: string; isCaptain: boolean }) => [p.firstName, p.isCaptain])).toEqual([['Ada', true], ['Bola', false], ['Chi', false]]);
    expect((await ctx.agent.get('/i-one/teams/mine').set('Cookie', chi.cookie).expect(200)).body.map((t: { _id: string }) => t._id)).toEqual([team._id]);

    // Captain-only edits.
    expect((await ctx.agent.patch(`/i-one/teams/${team._id}`).set('Cookie', bola.cookie).send({ name: 'Bola FC' }).expect(403)).body.details.code).toBe('CAPTAIN_ONLY');
    expect((await ctx.agent.patch(`/i-one/teams/${team._id}`).set('Cookie', ada.cookie).send({ description: 'Sunday ballers' }).expect(200)).body.description).toBe('Sunday ballers');

    // Leaving and removing.
    expect((await ctx.agent.delete(`/i-one/teams/${team._id}/players/${ada.id}`).set('Cookie', ada.cookie).expect(400)).body.details.code).toBe('CAPTAIN_CANNOT_LEAVE');
    expect((await ctx.agent.delete(`/i-one/teams/${team._id}/players/${chi.id}`).set('Cookie', bola.cookie).expect(403)).body.details.code).toBe('CAPTAIN_ONLY');
    await ctx.agent.delete(`/i-one/teams/${team._id}/players/${chi.id}`).set('Cookie', chi.cookie).expect(200);
    await join(chi, code).expect(201);
    await ctx.agent.delete(`/i-one/teams/${team._id}/players/${chi.id}`).set('Cookie', ada.cookie).expect(200);
    expect((await clubDoc(team._id))?.players).toHaveLength(2);

    // Handing over: only to a player.
    expect((await ctx.agent.post(`/i-one/teams/${team._id}/captain`).set('Cookie', ada.cookie).send({ userId: dayo.id }).expect(400)).body.details.code).toBe('NOT_A_PLAYER');
    const handed = (await ctx.agent.post(`/i-one/teams/${team._id}/captain`).set('Cookie', ada.cookie).send({ userId: bola.id }).expect(201)).body;
    expect(handed).toMatchObject({ captainId: bola.id, isCaptain: false });
    await ctx.agent.post(`/i-one/teams/${team._id}/invite/reset`).set('Cookie', ada.cookie).expect(403);

    // A new code: the old link stops working.
    const { inviteCode } = (await ctx.agent.post(`/i-one/teams/${team._id}/invite/reset`).set('Cookie', bola.cookie).expect(201)).body;
    expect(inviteCode).not.toBe(code);
    await join(dayo, code).expect(404);
    await join(dayo, inviteCode).expect(201);

    // Full at 30.
    const filler = Array.from({ length: 27 }, () => new Types.ObjectId());
    await ctx.connection.collection('clubs').updateOne({ _id: new Types.ObjectId(team._id) }, { $push: { players: { $each: filler } } } as object);
    expect((await join(chi, inviteCode).expect(409)).body.details.code).toBe('TEAM_FULL');
    expect((await ctx.agent.get(`/i-one/teams/invite/${inviteCode}`).expect(200)).body.full).toBe(true);

    await ctx.agent.delete(`/i-one/teams/${team._id}`).set('Cookie', ada.cookie).expect(403);
    await ctx.agent.delete(`/i-one/teams/${team._id}`).set('Cookie', bola.cookie).expect(200);
    await get(bola, team._id).expect(404);
    await ctx.agent.get(`/i-one/teams/invite/${inviteCode}`).expect(404);
  });

  it('old apps: registering in a tournament makes a club, joining by the entry code joins it; hand over moves the entry; archive waits for withdrawal', async () => {
    const [emeka, ada, bola] = await Promise.all(['Emeka', 'Ada', 'Bola'].map((n) => register(n)));
    const t = await openTournament(emeka);

    const entry = (await ctx.agent.post(`/i-one/tournaments/${t}/teams`).set('Cookie', ada.cookie).send({ name: 'Ajah United' }).expect(201)).body;
    const entryDoc = await ctx.connection.collection('teams').findOne({ _id: new Types.ObjectId(entry._id) });
    expect(entryDoc?.club).toBeInstanceOf(Types.ObjectId);
    const clubId = entryDoc!.club.toString();
    expect(await clubDoc(clubId)).toMatchObject({ name: 'Ajah United', city: 'Lagos', status: 'ACTIVE', captain: new Types.ObjectId(ada.id) });

    await ctx.agent.post(`/i-one/tournaments/${t}/teams/join`).set('Cookie', bola.cookie).send({ code: entry.code }).expect(201);
    expect((await clubDoc(clubId))?.players.map(String)).toEqual([ada.id, bola.id]);

    const view = (await get(ada, clubId).expect(200)).body;
    expect(view.tournaments).toEqual([{ tournamentId: t, name: 'Lekki Cup', status: 'OPEN', entryId: entry._id, entryStatus: 'READY' }]);

    expect((await ctx.agent.delete(`/i-one/teams/${clubId}`).set('Cookie', ada.cookie).expect(409)).body.details.code).toBe('TEAM_IN_TOURNAMENT');

    // The captaincy moves with the entry: Bola can now withdraw it.
    await ctx.agent.post(`/i-one/teams/${clubId}/captain`).set('Cookie', ada.cookie).send({ userId: bola.id }).expect(201);
    expect((await ctx.connection.collection('teams').findOne({ _id: new Types.ObjectId(entry._id) }))?.captain.toString()).toBe(bola.id);
    await ctx.agent.delete(`/i-one/tournaments/${t}/teams/${entry._id}`).set('Cookie', ada.cookie).expect(403);
    await ctx.agent.delete(`/i-one/tournaments/${t}/teams/${entry._id}`).set('Cookie', bola.cookie).expect(200);

    expect((await get(bola, clubId).expect(200)).body.tournaments).toEqual([]);
    await ctx.agent.delete(`/i-one/teams/${clubId}`).set('Cookie', bola.cookie).expect(200);
  });

  it('account deletion: a captain with players must hand over; a player leaves their teams; a lone captain archives', async () => {
    const [ada, bola, chi] = await Promise.all(['Ada', 'Bola', 'Chi'].map((n) => register(n)));
    const shared = (await create(ada, { name: 'Yaba Stars', city: 'Lagos' }).expect(201)).body;
    const solo = (await create(chi, { name: 'Chi Solo', city: 'Abuja' }).expect(201)).body;
    await join(bola, shared.inviteCode).expect(201);
    await join(chi, shared.inviteCode).expect(201);

    const refused = (await ctx.agent.delete('/i-one/user/account').set('Cookie', ada.cookie).expect(400)).body;
    expect(refused.details.code).toBe('CAPTAIN_OF_TEAM');

    await ctx.agent.delete('/i-one/user/account').set('Cookie', chi.cookie).expect(200);
    expect((await clubDoc(shared._id))?.players.map(String)).toEqual([ada.id, bola.id]);
    expect((await clubDoc(solo._id))?.status).toBe('ARCHIVED');
  });
});
