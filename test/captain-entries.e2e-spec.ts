import { createHmac } from 'crypto';
import { Types } from 'mongoose';
import { LOCATION_TIER, PLAYER_POSITION } from '@app/common';
import { lagosDateKey, lagosMidnight } from '@app/common/utils/lagos-time';
import { authCookie, createE2eTestApp, E2eTestApp } from './helpers/e2e-app';

// A team's captain enters it in a tournament with a squad of its players;
// players ask their captain; squads change until entries close. Real HTTP on
// the test Mongo replica set, signed Paystack webhooks (Paystack mocked).
//
// Money: entry ₦50,000 per team, paid from Ada's wallet: ₦57,500 with i-One's
// 15% commission.
jest.setTimeout(240_000);

const DAY = 24 * 60 * 60 * 1000;
const dateIn = (days: number) => lagosDateKey(new Date(Date.now() + days * DAY));
const at = (date: string, hhmm: string) => {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  return new Date(lagosMidnight(y, m, d).getTime() + (h * 60 + mi) * 60_000).toISOString();
};

const FEE = 5_000_000; // ₦50,000
const FEE_FROM_WALLET = 5_750_000; // + 15%

type Player = { id: string; cookie: string[] };

describe('captain entries and asking the captain (e2e)', () => {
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

  const webhook = (payload: object) => {
    const raw = JSON.stringify(payload);
    const signature = createHmac('sha512', process.env.PAYSTACK_SECRET_KEY ?? '').update(raw).digest('hex');
    return ctx.agent.post('/i-one/webhooks/paystack').set('x-paystack-signature', signature).set('Content-Type', 'application/json').send(raw);
  };
  const topUp = async (p: Player, amount: number) => {
    const res = (await ctx.agent.post('/i-one/wallet/fund').set('Cookie', p.cookie).send({ amount }).expect(201)).body;
    await webhook({
      event: 'charge.success',
      data: { reference: res.reference, amount: res.quote.total, fees: 3_000, status: 'success', channel: 'card', authorization: { last4: '4081', brand: 'visa' }, customer: { email: 'x@example.com' } },
    }).expect((r) => expect([200, 201]).toContain(r.status));
  };

  // OPEN: 2 teams of up to 3 (2 a side), ₦50,000 per team.
  const openTournament = async (organiser: Player) => {
    const owner = await register('Owner', true);
    const loc = await ctx.agent.post('/i-one/location/register').set('Cookie', owner.cookie).send({
      openingHour: '06:00', closingHour: '23:00', name: `Turf ${phoneSeq}`, address: 'Turf Road', tier: LOCATION_TIER.FREE,
      pitchPhoto: 'https://example.test/p.jpg', location: { type: 'Point', coordinates: [3.6 + Math.random() / 10, 6.45] },
    }).expect(201);
    await ctx.connection.collection('locations').updateOne({ _id: new Types.ObjectId(loc.body._id) }, { $set: { status: 'active', city: 'Lagos' } });
    const date = dateIn(10 + Math.floor(Math.random() * 40));
    const created = (await ctx.agent.post('/i-one/tournaments').set('Cookie', organiser.cookie).send({
      name: 'Island Christmas Cup', city: 'Lagos', format: 'KNOCKOUT', teamCount: 2, squadSize: 3, playersPerSide: 2, matchLengthMin: 30, changeoverMin: 10,
      days: [{ date, startTime: '14:00', mustFinishBy: '17:00' }], pitchIds: [loc.body._id],
      entry: { mode: 'PER_TEAM', amount: FEE, closesAt: at(date, '09:00') },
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

  it('players ask → the captain enters with a picked squad → squad edits → pays → READY; one team per player per tournament', async () => {
    const [emeka, ada, bola, chi, dayo, ese, femi] = await Promise.all(['Emeka', 'Ada', 'Bola', 'Chi', 'Dayo', 'Ese', 'Femi'].map((n) => register(n)));
    const t = await openTournament(emeka);
    const lions = await club(ada, 'Lekki Lions', [bola, chi, dayo]);
    const tigers = await club(ese, 'Ajah Tigers', [chi, femi]);

    // Asking the captain.
    expect((await ask(t, ada, lions).expect(400)).body.details.code).toBe('CAPTAIN_CAN_ENTER');
    expect((await ask(t, ese, lions).expect(403)).body.details.code).toBe('NOT_A_PLAYER');
    const first = (await ask(t, bola, lions, 'We go win this one').expect(201)).body;
    const second = (await ask(t, chi, lions).expect(201)).body;
    expect(second._id).toBe(first._id);
    expect(second).toMatchObject({ tournamentName: 'Island Christmas Cup', teamId: lions, teamName: 'Lekki Lions', note: 'We go win this one', status: 'OPEN' });
    expect(second.askedBy.map((a: { _id: string }) => a._id).sort()).toEqual([bola.id, chi.id].sort());
    expect(await outbox('TOURNAMENT_ENTRY_REQUEST', ada)).toHaveLength(1); // one per hour, however many ask

    expect((await ctx.agent.get(`/i-one/teams/${lions}/entry-requests`).set('Cookie', bola.cookie).expect(403)).body.details.code).toBe('CAPTAIN_ONLY');
    const open = (await ctx.agent.get(`/i-one/teams/${lions}/entry-requests`).set('Cookie', ada.cookie).expect(200)).body;
    expect(open.map((r: { _id: string }) => r._id)).toEqual([first._id]);

    // Only the captain enters, with a squad of the team's players.
    expect((await enter(t, bola, lions, [bola, chi]).expect(403)).body.details.code).toBe('CAPTAIN_ONLY');
    expect((await enter(t, ada, lions, [bola, chi]).expect(400)).body.details.code).toBe('CAPTAIN_NOT_IN_SQUAD');
    expect((await enter(t, ada, lions, [ada, ese]).expect(400)).body.details.code).toBe('NOT_A_PLAYER');
    expect((await enter(t, ada, lions, [ada]).expect(400)).body.details.code).toBe('SQUAD_TOO_SMALL'); // 2 a side
    const entry = (await enter(t, ada, lions, [ada, chi]).expect(201)).body;
    expect(entry).toMatchObject({ name: 'Lekki Lions', teamId: lions, status: 'FORMING', players: 2, isCaptain: true, left: FEE });
    expect((await enter(t, ada, lions, [ada, bola]).expect(409)).body.details.code).toBe('TEAM_ALREADY_ENTERED');

    // Entering closed the request.
    expect((await ctx.agent.get(`/i-one/teams/${lions}/entry-requests`).set('Cookie', ada.cookie).expect(200)).body).toEqual([]);
    expect((await ask(t, dayo, lions).expect(409)).body.details.code).toBe('TEAM_ALREADY_ENTERED');

    // Chi is in the Lions' squad: the Tigers can't pick them.
    const clash = (await enter(t, ese, tigers, [ese, chi]).expect(409)).body;
    expect(clash.details).toEqual({ code: 'PLAYER_IN_OTHER_ENTRY', players: [chi.id] });
    expect(clash.message).toMatch(/^chi_.* is already in another team in this tournament$/);
    await enter(t, ese, tigers, [ese, femi]).expect(201);

    // Squad edits (captain only, team players only, never over squadSize, captain stays).
    expect((await squad(t, bola, entry._id, { add: [bola] }).expect(403)).body.details.code).toBe('CAPTAIN_ONLY');
    expect((await squad(t, ada, entry._id, { add: [ese] }).expect(400)).body.details.code).toBe('NOT_A_PLAYER');
    expect((await squad(t, ada, entry._id, { remove: [ada] }).expect(400)).body.details.code).toBe('CAPTAIN_CANNOT_LEAVE');
    expect((await squad(t, ada, entry._id, { add: [bola] }).expect(200)).body.players).toBe(3);
    expect((await squad(t, ada, entry._id, { add: [dayo] }).expect(200)).body.players).toBe(4); // no fixed squad size (squadSize 3 is ignored)
    expect((await squad(t, ada, entry._id, { remove: [chi] }).expect(200)).body.squad.map((p: { _id: string }) => p._id).sort())
      .toEqual([ada.id, bola.id, dayo.id].sort());

    // The fee, paid in full from Ada's wallet → READY.
    await topUp(ada, FEE_FROM_WALLET);
    await ctx.agent.post(`/i-one/tournaments/${t}/entries/${entry._id}/pay`).set('Cookie', ada.cookie).send({ method: 'WALLET', amount: FEE }).expect(201);
    const paid = (await ctx.agent.get(`/i-one/tournaments/${t}/entries/mine`).set('Cookie', ada.cookie).expect(200)).body;
    expect(paid).toMatchObject({ status: 'READY', left: 0, pool: { target: FEE, paid: FEE } });

    // Short again → FORMING; back to 2 → READY (the pool stays paid).
    expect((await squad(t, ada, entry._id, { remove: [bola, dayo] }).expect(200)).body).toMatchObject({ status: 'FORMING', players: 1 });
    expect((await squad(t, ada, entry._id, { add: [bola] }).expect(200)).body).toMatchObject({ status: 'READY', players: 2 });

    // The snapshot links each entry to its team.
    const snapshot = (await ctx.agent.get(`/i-one/tournaments/${t}`).expect(200)).body;
    expect(snapshot.teams.map((x: { teamId: string }) => x.teamId).sort()).toEqual([lions, tigers].sort());
    const guestList = (await ctx.agent.get(`/i-one/tournaments/${t}/entries`).expect(200)).body;
    expect(guestList).toHaveLength(2);
  });

  it('the captain says "not this time": the players who asked are told; answering twice is refused', async () => {
    const [emeka, ese, femi] = await Promise.all(['Emeka', 'Ese', 'Femi'].map((n) => register(n)));
    const t = await openTournament(emeka);
    const tigers = await club(ese, 'Ajah Tigers', [femi]);

    const request = (await ask(t, femi, tigers).expect(201)).body;
    await ctx.agent.post(`/i-one/tournaments/${t}/entry-requests/${request._id}/decline`).set('Cookie', femi.cookie).expect(403);
    const declined = (await ctx.agent.post(`/i-one/tournaments/${t}/entry-requests/${request._id}/decline`).set('Cookie', ese.cookie).expect(201)).body;
    expect(declined.status).toBe('DECLINED');
    expect(await outbox('TOURNAMENT_ENTRY_REQUEST_DECLINED', femi)).toHaveLength(1);
    expect((await ctx.agent.post(`/i-one/tournaments/${t}/entry-requests/${request._id}/decline`).set('Cookie', ese.cookie).expect(409)).body.details.code).toBe('REQUEST_CLOSED');

    // Asking again opens a new request.
    expect((await ask(t, femi, tigers).expect(201)).body._id).not.toBe(request._id);
  });
});
