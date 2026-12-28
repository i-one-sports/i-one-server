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
  let existingTeams: Array<{ players: Types.ObjectId[] }>;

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
        find: () => ({ select: () => ({ lean: async () => existingTeams }) }),
      })),
      insertMany: jest.fn().mockResolvedValue([]),
      findAndPopulate: jest.fn().mockResolvedValue([]),
      create: jest.fn(async (doc: unknown) => doc),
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
    it('makes teams only from checked-in players; the rest of the checked-in sit on the bench', async () => {
      const [a, b, c, d, e] = ids(5);
      sessionRepository.findOne.mockResolvedValue(session({ members: [captain, a, b, c, d, e, deputy], checkIns: checkIns([a, b, c, d, e]) }));

      const result = await service.createSet(sessionId, at(0));

      expect(insertedTeams()).toEqual([
        [a.toString(), c.toString()],
        [b.toString(), d.toString()],
      ]);
      expect(result.bench).toEqual([e.toString()]); // captain and deputy never checked in: not on the bench either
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

  describe('late check-ins: a full bench becomes the next team', () => {
    const [a, b, c, d, e, f] = ids(6);
    const playing = session({ members: [captain, a, b, c, d, e, f], checkIns: checkIns([a, b, c, d, e, f]) });

    it('winner-stays: the bench reaching a full team becomes Team 3', async () => {
      existingTeams = [{ players: [a, c] }, { players: [b, d] }];
      sessionRepository.findOne.mockResolvedValue(playing);
      const team = await service.addTeamFromBench(sessionId, at(10));
      expect(team).toMatchObject({ name: 'Team 3', players: [e.toString(), f.toString()] });
    });

    it('a bench short of a full team stays the bench', async () => {
      existingTeams = [{ players: [a, c] }, { players: [b, d] }];
      sessionRepository.findOne.mockResolvedValue({ ...playing, checkIns: checkIns([a, b, c, d, e]) });
      await expect(service.addTeamFromBench(sessionId, at(10))).resolves.toBeNull();
    });

    it('round-robin: late arrivals stay subs (the fixture list is fixed)', async () => {
      existingTeams = [{ players: [a, c] }, { players: [b, d] }];
      sessionRepository.findOne.mockResolvedValue({ ...playing, rotationFormat: ROTATION_FORMAT.ROUND_ROBIN });
      await expect(service.addTeamFromBench(sessionId, at(10))).resolves.toBeNull();
      expect(setRepository.create).not.toHaveBeenCalled();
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
