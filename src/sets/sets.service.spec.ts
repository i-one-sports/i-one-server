import { Types } from 'mongoose';
import { CustomHttpException, ROTATION_FORMAT, SESSION_STATUS } from '@app/common';
import { SetsService, teamPlayers } from './sets.service';
import { SetRepository } from './sets.repository';
import { SessionRepository } from '../sessions/sessions.repository';

const MIN = 60_000;

describe('SetsService', () => {
  let service: SetsService;
  let setRepository: { findRaw: jest.Mock; insertMany: jest.Mock; findAndPopulate: jest.Mock; create: jest.Mock };
  let sessionRepository: { findOne: jest.Mock };
  let existingTeams: Array<{ _id?: Types.ObjectId; name?: string; players: Types.ObjectId[] }>;

  const kickOff = new Date('2026-12-30T17:00:00.000Z');
  const sessionId = new Types.ObjectId().toString();
  const ids = (n: number) => Array.from({ length: n }, () => new Types.ObjectId());
  const [captain, deputy, member, outsider] = ids(4);
  const checkIns = (players: Types.ObjectId[]) => players.map((userId) => ({ userId, at: kickOff, by: userId, method: 'SELF' }));

  // A 2-a-side session, up to 3 teams, kicking off at `kickOff`.
  const session = (extra: Record<string, unknown> = {}) => ({
    _id: sessionId,
    status: SESSION_STATUS.OPEN,
    captain,
    members: [captain, deputy, member],
    playersPerTeam: 2,
    setNumber: 3,
    startTime: kickOff,
    stopTime: new Date(kickOff.getTime() + 60 * MIN),
    checkIns: [],
    ...extra,
  });
  const at = (minutesFromKickOff: number) => new Date(kickOff.getTime() + minutesFromKickOff * MIN);
  const insertedTeams = () => (setRepository.insertMany.mock.calls[0]?.[0] ?? []).map((t: { players: string[] }) => t.players);

  beforeEach(() => {
    existingTeams = [];
    setRepository = {
      findRaw: jest.fn(() => ({
        countDocuments: jest.fn().mockImplementation(async () => existingTeams.length),
        find: () => ({ select: () => ({ lean: async () => existingTeams.map((t) => ({ ...t, players: [...t.players] })) }) }),
        // Just the late-arrival update: add a player to a team that isn't full.
        findOneAndUpdate: jest.fn(async (filter: Record<string, unknown>, update: { $addToSet: { players: Types.ObjectId } }) => {
          const team = existingTeams.find((t) => String(t._id) === String(filter._id));
          const full = Object.keys(filter).find((k) => /^players\.\d+$/.test(k));
          if (!team || (full && team.players.length > Number(full.split('.')[1]))) return null;
          team.players.push(update.$addToSet.players);
          return team;
        }),
      })),
      insertMany: jest.fn().mockResolvedValue([]),
      findAndPopulate: jest.fn().mockResolvedValue([]),
      create: jest.fn(async (doc: { name: string; players: Types.ObjectId[] }) => {
        const team = { _id: new Types.ObjectId(), ...doc };
        existingTeams.push(team);
        return team;
      }),
    };
    sessionRepository = { findOne: jest.fn() };
    service = new SetsService(setRepository as unknown as SetRepository, sessionRepository as unknown as SessionRepository);
  });

  describe('who plays', () => {
    it('only checked-in members, in check-in order', () => {
      const late = new Types.ObjectId();
      expect(teamPlayers({ members: [captain, deputy, member], checkIns: checkIns([member, captain, late]) } as never)).toEqual([
        member.toString(),
        captain.toString(),
      ]); // `late` left the session, so doesn't count
    });

    it('nobody checked in (an app without check-in): everyone who joined', () => {
      expect(teamPlayers({ members: [captain, deputy], checkIns: [] } as never)).toEqual([captain.toString(), deputy.toString()]);
    });
  });

  describe('createSet', () => {
    it('makes teams only from checked-in players; the last to arrive are a short team', async () => {
      const [a, b, c, d, e] = ids(5);
      sessionRepository.findOne.mockResolvedValue(session({ members: [captain, a, b, c, d, e, deputy], checkIns: checkIns([a, b, c, d, e]) }));

      const result = await service.createSet(sessionId, at(0));

      expect(insertedTeams()).toEqual([
        [a.toString(), c.toString()],
        [b.toString(), d.toString()],
        [e.toString()], // Team 3, short: it borrows players for its games
      ]); // captain and deputy never checked in: no team
      expect(result.bench).toEqual([]);
    });

    it('not before the lock (20 min before kick-off): TEAMS_NOT_YET', async () => {
      sessionRepository.findOne.mockResolvedValue(session({ checkIns: checkIns([captain, deputy, member]) }));
      await expect(service.createSet(sessionId, at(-21))).rejects.toMatchObject({
        status: 400,
        response: expect.objectContaining({ details: { code: 'TEAMS_NOT_YET' } }),
      });
    });

    it('fewer than two teams of checked-in players: NOT_ENOUGH_PLAYERS', async () => {
      sessionRepository.findOne.mockResolvedValue(session({ checkIns: checkIns([captain, deputy, member]) }));
      await expect(service.createSet(sessionId, at(0))).rejects.toMatchObject({
        response: expect.objectContaining({ details: { code: 'NOT_ENOUGH_PLAYERS' } }),
      });
      expect(setRepository.insertMany).not.toHaveBeenCalled();
    });

    it('two callers at once: the unique index refuses the second as "Set already created"', async () => {
      const [a] = ids(1);
      sessionRepository.findOne.mockResolvedValue(session({ members: [captain, deputy, member, a] }));
      setRepository.insertMany.mockRejectedValue(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));
      await expect(service.createSet(sessionId, at(0))).rejects.toThrow('Set already created');
    });
  });

  describe('makeTeamsIfDue (kick-off, a check-in, a payment)', () => {
    const four = () => {
      const [a] = ids(1);
      return session({ members: [captain, deputy, member, a], checkIns: checkIns([captain, deputy, member, a]) });
    };

    it('makes the teams once kick-off has come', async () => {
      sessionRepository.findOne.mockResolvedValue(four());
      await expect(service.makeTeamsIfDue(sessionId, at(0))).resolves.toMatchObject({ message: 'Sets created successfully' });
    });

    it.each([
      ['before kick-off', {}, -1],
      ['a paid session not fully paid', { paymentRequired: true, paymentStatus: 'PENDING' }, 0],
      ['after the end', {}, 61],
      ['a cancelled session', { status: SESSION_STATUS.CANCELLED }, 0],
    ])('does nothing %s', async (_label, extra, minutes) => {
      sessionRepository.findOne.mockResolvedValue({ ...four(), ...extra });
      await expect(service.makeTeamsIfDue(sessionId, at(minutes))).resolves.toBeNull();
      expect(setRepository.insertMany).not.toHaveBeenCalled();
    });

    it('waits while fewer than two teams have checked in', async () => {
      sessionRepository.findOne.mockResolvedValue(session({ checkIns: checkIns([captain]) }));
      await expect(service.makeTeamsIfDue(sessionId, at(5))).resolves.toBeNull();
    });

    it('a paid session paid in full gets its teams', async () => {
      sessionRepository.findOne.mockResolvedValue({ ...four(), paymentRequired: true, paymentStatus: 'COMPLETED' });
      await expect(service.makeTeamsIfDue(sessionId, at(3))).resolves.not.toBeNull();
    });
  });

  describe('late check-ins join the short team, then start a new one', () => {
    const [a, b, c, d, e, f, g] = ids(7);
    const team = (name: string, players: Types.ObjectId[]) => ({ _id: new Types.ObjectId(), name, players });
    const playing = (arrived: Types.ObjectId[], extra: Record<string, unknown> = {}) =>
      session({ members: [captain, a, b, c, d, e, f, g], checkIns: checkIns(arrived), ...extra });
    const names = () => existingTeams.map((t) => `${t.name}:${t.players.length}`);

    it('fills the short team first', async () => {
      existingTeams = [team('Team 1', [a, c]), team('Team 2', [b, d]), team('Team 3', [e])];
      sessionRepository.findOne.mockResolvedValue(playing([a, b, c, d, e, f]));
      await expect(service.placeLateArrivals(sessionId, at(10))).resolves.toEqual({ joined: 1, created: 0 });
      expect(names()).toEqual(['Team 1:2', 'Team 2:2', 'Team 3:2']);
    });

    it('winner-stays: once it is full, the next late arrival starts Team 4 at the back', async () => {
      existingTeams = [team('Team 1', [a, c]), team('Team 2', [b, d]), team('Team 3', [e])];
      sessionRepository.findOne.mockResolvedValue(playing([a, b, c, d, e, f, g]));
      await expect(service.placeLateArrivals(sessionId, at(10))).resolves.toEqual({ joined: 1, created: 1 });
      expect(names()).toEqual(['Team 1:2', 'Team 2:2', 'Team 3:2', 'Team 4:1']);
      expect(existingTeams[3].players.map(String)).toEqual([g.toString()]);
    });

    it('round-robin: fills the short team, but never adds a team (the fixtures are fixed)', async () => {
      existingTeams = [team('Team 1', [a, c]), team('Team 2', [b, d]), team('Team 3', [e])];
      sessionRepository.findOne.mockResolvedValue(playing([a, b, c, d, e, f, g], { rotationFormat: ROTATION_FORMAT.ROUND_ROBIN }));
      await expect(service.placeLateArrivals(sessionId, at(10))).resolves.toEqual({ joined: 1, created: 0 });
      expect(setRepository.create).not.toHaveBeenCalled();
    });

    it('teams sort by number, so Team 10 is last, not Team 9', async () => {
      existingTeams = [team('Team 10', [g]), team('Team 9', [a, b])];
      sessionRepository.findOne.mockResolvedValue(playing([a, b, g, f]));
      await service.placeLateArrivals(sessionId, at(10));
      expect(existingTeams[0].players.map(String)).toEqual([g.toString(), f.toString()]);
    });

    it('nothing to do: everyone checked in has a team, or no teams yet', async () => {
      existingTeams = [team('Team 1', [a, c]), team('Team 2', [b, d])];
      sessionRepository.findOne.mockResolvedValue(playing([a, b, c, d]));
      await expect(service.placeLateArrivals(sessionId, at(10))).resolves.toEqual({ joined: 0, created: 0 });
      existingTeams = [];
      await expect(service.placeLateArrivals(sessionId, at(10))).resolves.toEqual({ joined: 0, created: 0 });
    });
  });

  describe('createSetForMember ("Make teams")', () => {
    // Join order: captain, deputy 1, deputy 2, then `member` (not a deputy).
    const deputy2 = new Types.ObjectId();
    const four = () => session({ members: [captain, deputy, deputy2, member] });

    it('rejects someone not in the session', async () => {
      sessionRepository.findOne.mockResolvedValue(four());
      await expect(service.createSetForMember(sessionId, outsider.toString(), at(0))).rejects.toThrow(CustomHttpException);
    });

    it('before kick-off only the captain or a deputy can make teams', async () => {
      sessionRepository.findOne.mockResolvedValue(four());
      await expect(service.createSetForMember(sessionId, member.toString(), at(-10))).rejects.toMatchObject({ status: 403 });
      sessionRepository.findOne.mockResolvedValue(four());
      await expect(service.createSetForMember(sessionId, deputy.toString(), at(-10))).resolves.toMatchObject({
        message: 'Sets created successfully',
      });
    });

    it('from kick-off any member can (the retry button)', async () => {
      sessionRepository.findOne.mockResolvedValue(four());
      await expect(service.createSetForMember(sessionId, member.toString(), at(1))).resolves.toMatchObject({
        message: 'Sets created successfully',
      });
    });

    it('a paid session not fully paid gets no teams (402)', async () => {
      sessionRepository.findOne.mockResolvedValue({ ...four(), paymentRequired: true, paymentStatus: 'PENDING' });
      await expect(service.createSetForMember(sessionId, captain.toString(), at(0))).rejects.toMatchObject({
        status: 402,
        message: 'Teams are made once the session is fully paid',
      });
    });
  });
});
