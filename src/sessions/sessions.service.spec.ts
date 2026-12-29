import { TournamentRepository } from 'src/tournaments/tournaments.repository';
import { HttpStatus } from '@nestjs/common';
import { Types } from 'mongoose';
import {
  CustomHttpException,
  LOCATION_PRICING_OPTION,
  LOCATION_TIER,
  SESSION_PAYMENT_MODE,
  SESSION_STATUS,
  Session,
} from '@app/common';
import { SessionsService } from './sessions.service';
import { MonthlyPassService } from 'src/billing/services/monthly-pass.service';
import { SetsService } from 'src/sets/sets.service';
import { SESSION_WHEN } from './session-window';

import { PitchAvailabilityService } from 'src/locations/availability/pitch-availability.service';

// Pins only the clock; real timers keep running so awaited work still settles.
const pinClock = (now: Date) =>
  jest.useFakeTimers({
    now,
    doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'queueMicrotask', 'hrtime', 'performance'],
  });

describe('SessionsService', () => {
  afterEach(() => jest.useRealTimers());
  let availability: { changed: jest.Mock };
  let service: SessionsService;
  let sessionRepository: {
    find: jest.Mock;
    findOne: jest.Mock;
    findOneAndUpdate: jest.Mock;
    create: jest.Mock;
    updateMany: jest.Mock;
    delete: jest.Mock;
    findRaw: jest.Mock;
    findSlotClash: jest.Mock;
  };
  let tournamentRepository: { findSlotClash: jest.Mock };
  let tournamentClash: { _id: Types.ObjectId; name: string } | null;
  let locationRepository: { find: jest.Mock; findOne: jest.Mock; findRaw: jest.Mock };
  // Raw models behind findRaw(), used by bookSlot inside the transaction.
  let sessionModel: { findOne: jest.Mock; findOneAndUpdate: jest.Mock };
  let locationModel: { updateOne: jest.Mock };
  let connection: { transaction: jest.Mock };
  let slotClash: any;
  const tx = { id: 'tx' };
  let matchRepository: { findRaw: jest.Mock };
  let userRepository: {
    findOne: jest.Mock;
    findOneAndUpdate: jest.Mock;
    updateMany: jest.Mock;
  };
  let captainsService: { createCaptain: jest.Mock; isCaptain: jest.Mock };
  let sessionPaymentService: {
    initializeSessionPayments: jest.Mock;
    getSessionMemberPaymentMap: jest.Mock;
    handlePoolMemberLeave: jest.Mock;
    publishPoolUpdate: jest.Mock;
    publishSessionUpdate: jest.Mock;
    getUserSessionPayment: jest.Mock;
    refundPayment: jest.Mock;
  };
  let notificationService: { send: jest.Mock };
  let setsService: { createSet: jest.Mock; makeTeamsIfDue: jest.Mock; placeLateArrivals: jest.Mock };
  let monthlyPassService: { onActivated: jest.Mock; findCoveringPass: jest.Mock; passOffer: jest.Mock };

  const userId = new Types.ObjectId();
  const locationId = new Types.ObjectId();
  const sessionId = new Types.ObjectId();
  const ownerId = new Types.ObjectId();

  beforeEach(() => {
    sessionRepository = {
      find: jest.fn(),
      findOne: jest.fn(),
      findOneAndUpdate: jest.fn(),
      create: jest.fn(),
      updateMany: jest.fn(),
      delete: jest.fn(),
      findRaw: jest.fn(),
      findSlotClash: jest.fn(async () => slotClash),
    };
    slotClash = null;
    tournamentClash = null;
    tournamentRepository = { findSlotClash: jest.fn(async () => tournamentClash) };
    sessionModel = {
      findOne: jest.fn(() => ({ lean: () => Promise.resolve(slotClash) })),
      findOneAndUpdate: jest.fn().mockResolvedValue({ _id: sessionId }),
    };
    locationModel = { updateOne: jest.fn().mockResolvedValue({}) };
    connection = { transaction: jest.fn(async (fn: any) => fn(tx)) };
    locationRepository = { find: jest.fn(), findOne: jest.fn(), findRaw: jest.fn(() => locationModel) };
    matchRepository = { findRaw: jest.fn() };
    userRepository = {
      findOne: jest.fn(),
      findOneAndUpdate: jest.fn(),
      updateMany: jest.fn(),
    };
    captainsService = {
      createCaptain: jest.fn(),
      isCaptain: jest.fn(),
    };
    sessionPaymentService = {
      initializeSessionPayments: jest.fn(),
      getSessionMemberPaymentMap: jest.fn(),
      handlePoolMemberLeave: jest.fn().mockResolvedValue({ refunded: 0 }),
      publishPoolUpdate: jest.fn().mockResolvedValue(undefined),
      publishSessionUpdate: jest.fn().mockResolvedValue(undefined),
      getUserSessionPayment: jest.fn(),
      refundPayment: jest.fn(),
    };
    notificationService = { send: jest.fn().mockResolvedValue(undefined) };
    setsService = {
      createSet: jest.fn().mockResolvedValue([]),
      makeTeamsIfDue: jest.fn().mockResolvedValue(null),
      placeLateArrivals: jest.fn().mockResolvedValue({ joined: 0, created: 0 }),
    };
    monthlyPassService = {
      onActivated: jest.fn(),
      findCoveringPass: jest.fn().mockResolvedValue(null),
      passOffer: jest.fn().mockResolvedValue({
        locationId: locationId.toString(),
        salesPaused: false,
        price: { baseAmount: 2000000, commissionPercentage: 15, commissionAmount: 300000, processingFee: 10000, amount: 2310000 },
      }),
    };

    availability = { changed: jest.fn().mockResolvedValue(undefined) };
    service = new SessionsService(
      sessionRepository as any,
      locationRepository as any,
      matchRepository as any,
      userRepository as any,
      captainsService as any,
      sessionPaymentService as any,
      notificationService as any,
      { get: jest.fn(), set: jest.fn(), delete: jest.fn() } as any,
      connection as any,
      setsService as unknown as SetsService,
      monthlyPassService as unknown as MonthlyPassService,
      tournamentRepository as unknown as TournamentRepository,
      availability as unknown as PitchAvailabilityService,
    );
    sessionRepository.findRaw.mockReturnValue(sessionModel);
  });

  describe('startSession', () => {
    it('creates a session for an email-verified user', async () => {
      const session = { _id: sessionId, location: locationId, captain: userId };
      userRepository.findOne.mockResolvedValue({ _id: userId, emailVerified: true });
      locationRepository.findOne.mockResolvedValue({
        _id: locationId,
        owner: ownerId,
        name: 'Main Pitch',
      });
      sessionRepository.create.mockResolvedValue(session);
      userRepository.findOneAndUpdate.mockResolvedValue({ _id: userId });
      captainsService.createCaptain.mockResolvedValue({
        _id: new Types.ObjectId(),
      });

      await expect(
        service.startSession(userId.toString(), locationId.toString()),
      ).resolves.toBe(session);

      expect(sessionRepository.create).toHaveBeenCalledWith({
        location: locationId.toString(),
        captain: userId.toString(),
      });
      expect(captainsService.createCaptain).toHaveBeenCalledWith({
        userId: userId.toString(),
        sessionId: sessionId.toString(),
      });
      expect(notificationService.send).toHaveBeenCalledWith(
        'PUSH',
        expect.objectContaining({
          targetUserId: ownerId.toString(),
          type: 'SESSION_CREATED',
        }),
      );
      // The owner's email waits until the session has a date and time.
      expect(notificationService.send).not.toHaveBeenCalledWith('EMAIL', expect.anything());
    });

    it('blocks users whose email is not verified', async () => {
      userRepository.findOne.mockResolvedValue({ _id: userId, emailVerified: false });
      locationRepository.findOne.mockResolvedValue({ _id: locationId });

      await expect(
        service.startSession(userId.toString(), locationId.toString()),
      ).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

      expect(sessionRepository.create).not.toHaveBeenCalled();
    });
  });

  describe('createSession', () => {
    // Booked before the fixed May 2026 dates below, so they're in the future.
    beforeEach(() => pinClock(new Date('2026-04-01T00:00:00.000Z')));
    const startTime = new Date('2026-05-03T10:00:00.000Z');

    it.each([
      ['in the past', -60],
      ['19 minutes away (already locked)', 19],
    ])('refuses a start time %s with START_TOO_SOON', async (_label, minutes) => {
      sessionRepository.findOne.mockResolvedValue({ _id: sessionId, location: locationId });
      captainsService.isCaptain.mockResolvedValue(true);
      const soon = new Date(new Date('2026-04-01T00:00:00.000Z').getTime() + minutes * 60_000);
      await expect(
        service.createSession(
          { setNumber: 2, playersPerTeam: 5, timeDuration: 60, minsPerSet: 10, startTime: soon } as unknown as Parameters<SessionsService['createSession']>[0],
          userId.toString(),
          sessionId.toString(),
        ),
      ).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST, response: expect.objectContaining({ details: { code: 'START_TOO_SOON' } }) });
      expect(sessionRepository.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('configures a paid hourly session as a POOL whose target is the total price × hours', async () => {
      sessionRepository.findOne
        .mockResolvedValueOnce({ _id: sessionId, location: locationId })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      captainsService.isCaptain.mockResolvedValue(true);
      locationRepository.findOne.mockResolvedValue({
        _id: locationId,
        tier: LOCATION_TIER.PAID,
        pricingOption: LOCATION_PRICING_OPTION.HOURLY,
        pricePerHour: 2000000,
        openingHour: '00:00',
        closingHour: '23:59',
      });
      await service.createSession(
        {
          setNumber: 5,
          playersPerTeam: 2,
          timeDuration: 120,
          minsPerSet: 10,
          startTime,
          winningDecider: 'penalties' as any,
        },
        userId.toString(),
        sessionId.toString(),
      );

      expect(sessionModel.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: sessionId },
        expect.objectContaining({
          maxNumber: 10,
          paymentRequired: true,
          paymentMode: SESSION_PAYMENT_MODE.POOL,
          paymentTarget: 4000000,
          amountPaid: 0,
          amountReserved: 0,
          paymentStatus: 'NOT_INITIATED',
          allPaymentsCompleted: false,
        }),
        { session: tx, new: true, lean: true },
      );
    });

    it('rejects paid hourly bookings until the owner has set a total hourly price', async () => {
      sessionRepository.findOne
        .mockResolvedValueOnce({ _id: sessionId, location: locationId })
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);
      captainsService.isCaptain.mockResolvedValue(true);
      locationRepository.findOne.mockResolvedValue({
        _id: locationId,
        tier: LOCATION_TIER.PAID,
        pricingOption: LOCATION_PRICING_OPTION.HOURLY,
        paymentPerPersonHourly: 1500, // legacy field only
        openingHour: '00:00',
        closingHour: '23:59',
      });

      await expect(
        service.createSession(
          {
            setNumber: 5,
            playersPerTeam: 2,
            timeDuration: 60,
            minsPerSet: 10,
            startTime,
            winningDecider: 'penalties' as any,
          },
          userId.toString(),
          sessionId.toString(),
        ),
      ).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST });
      expect(sessionModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('rejects non-captains', async () => {
      sessionRepository.findOne.mockResolvedValue({
        _id: sessionId,
        location: locationId,
      });
      captainsService.isCaptain.mockResolvedValue(false);

      await expect(
        service.createSession(
          {
            setNumber: 5,
            playersPerTeam: 2,
            timeDuration: 60,
            minsPerSet: 10,
            startTime,
            winningDecider: 'penalties' as any,
          },
          userId.toString(),
          sessionId.toString(),
        ),
      ).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED });
    });

    describe('the most players (no fixed number of teams)', () => {
      const config = (extra: Partial<Parameters<SessionsService['createSession']>[0]>) =>
        ({ playersPerTeam: 4, timeDuration: 60, minsPerSet: 10, startTime, winningDecider: 'penalties', ...extra }) as Parameters<SessionsService['createSession']>[0];
      beforeEach(() => {
        sessionRepository.findOne.mockResolvedValueOnce({ _id: sessionId, location: locationId }).mockResolvedValue(null);
        captainsService.isCaptain.mockResolvedValue(true);
        locationRepository.findOne.mockResolvedValue({ _id: locationId, tier: LOCATION_TIER.FREE, openingHour: '00:00', closingHour: '23:59' });
      });

      it('takes up to maxPlayers (15 at 4-a-side), with no number of teams', async () => {
        await service.createSession(config({ maxPlayers: 15 }), userId.toString(), sessionId.toString());
        expect(sessionModel.findOneAndUpdate).toHaveBeenCalledWith(
          { _id: sessionId },
          expect.objectContaining({ maxNumber: 15, setNumber: 0, playersPerTeam: 4 }),
          expect.anything(),
        );
      });

      it('an older app sending setNumber still works: playersPerTeam × setNumber', async () => {
        await service.createSession(config({ setNumber: 5 }), userId.toString(), sessionId.toString());
        expect(sessionModel.findOneAndUpdate).toHaveBeenCalledWith(
          { _id: sessionId },
          expect.objectContaining({ maxNumber: 20, setNumber: 5 }),
          expect.anything(),
        );
      });

      it('neither given: MAX_PLAYERS_REQUIRED', async () => {
        await expect(service.createSession(config({}), userId.toString(), sessionId.toString())).rejects.toMatchObject({
          status: HttpStatus.BAD_REQUEST,
          response: expect.objectContaining({ details: { code: 'MAX_PLAYERS_REQUIRED' } }),
        });
        expect(sessionModel.findOneAndUpdate).not.toHaveBeenCalled();
      });

      it('fewer than 2 teams (7 at 4-a-side): MAX_PLAYERS_TOO_FEW', async () => {
        await expect(service.createSession(config({ maxPlayers: 7 }), userId.toString(), sessionId.toString())).rejects.toMatchObject({
          response: expect.objectContaining({ details: { code: 'MAX_PLAYERS_TOO_FEW', minPlayers: 8 } }),
        });
      });
    });

    it('rejects sessions outside location operating hours', async () => {
      sessionRepository.findOne.mockResolvedValueOnce({
        _id: sessionId,
        location: locationId,
      });
      captainsService.isCaptain.mockResolvedValue(true);
      locationRepository.findOne.mockResolvedValue({
        _id: locationId,
        tier: LOCATION_TIER.FREE,
        openingHour: '12:00',
        closingHour: '13:00',
      });

      await expect(
        service.createSession(
          {
            setNumber: 5,
            playersPerTeam: 2,
            timeDuration: 60,
            minsPerSet: 10,
            startTime,
            winningDecider: 'penalties' as any,
          },
          userId.toString(),
          sessionId.toString(),
        ),
      ).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST });
    });
  });

  describe('joinSession', () => {
    const now = new Date('2026-12-01T10:00:00.000Z');
    const kickOff = new Date('2026-12-01T17:00:00.000Z');
    beforeEach(() => pinClock(now));

    it('refuses a join once the session has locked, 20 min before kick-off (SESSION_LOCKED)', async () => {
      sessionRepository.findOne.mockResolvedValue({
        _id: sessionId,
        members: [new Types.ObjectId()],
        maxNumber: 4,
        isFull: false,
        startTime: new Date(now.getTime() + 19 * 60 * 1000), // kick-off in 19 min
      });
      await expect(service.joinSession(userId.toString(), sessionId.toString())).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
        response: expect.objectContaining({ details: { code: 'SESSION_LOCKED' } }),
      });
      expect(sessionRepository.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('adds a user, updates currentSession, and leaves payment untouched while not full', async () => {
      const existingMember = new Types.ObjectId();
      sessionRepository.findOne.mockResolvedValue({
        _id: sessionId,
        members: [existingMember],
        maxNumber: 4,
        isFull: false, startTime: kickOff,
      });
      sessionRepository.findOneAndUpdate.mockResolvedValue({
        _id: sessionId,
        members: [existingMember, userId],
        maxNumber: 4,
        isFull: false, startTime: kickOff,
      });

      await expect(
        service.joinSession(userId.toString(), sessionId.toString()),
      ).resolves.toMatchObject({ message: 'User successfully joined session' });

      // Joins only if there's still room — checked inside the update.
      expect(sessionRepository.findOneAndUpdate).toHaveBeenCalledTimes(1);
      expect(sessionRepository.findOneAndUpdate).toHaveBeenCalledWith(
        {
          _id: sessionId.toString(),
          // still open and not locked yet (20 min before kick-off), in the same write
          status: { $nin: [SESSION_STATUS.CANCELLED, SESSION_STATUS.REFUNDED, SESSION_STATUS.COMPLETED] },
          finished: { $ne: true },
          startTime: { $gt: new Date(now.getTime() + 20 * 60 * 1000) },
          isFull: { $ne: true },
          members: { $ne: userId.toString() },
          // room = members + other players' unexpired buy-to-join holds < maxNumber
          $expr: expect.objectContaining({ $lt: expect.any(Array) }),
        },
        { $push: { members: userId.toString() }, $pull: { passHolds: { userId } } },
      );
      expect(
        sessionPaymentService.initializeSessionPayments,
      ).not.toHaveBeenCalled();
      expect(sessionPaymentService.publishSessionUpdate).toHaveBeenCalledWith(sessionId.toString(), 'joined');
    });

    it('a racing joiner who lost the last spot gets "Session is full"', async () => {
      sessionRepository.findOne
        .mockResolvedValueOnce({ _id: sessionId, members: [new Types.ObjectId()], maxNumber: 2, isFull: false, startTime: kickOff })
        .mockResolvedValueOnce({ _id: sessionId, members: [new Types.ObjectId(), new Types.ObjectId()], maxNumber: 2, isFull: true, startTime: kickOff });
      sessionRepository.findOneAndUpdate.mockResolvedValue(null);

      await expect(service.joinSession(userId.toString(), sessionId.toString())).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
      });
      expect(setsService.createSet).not.toHaveBeenCalled();
    });

    it('rejects duplicate session members', async () => {
      sessionRepository.findOne.mockResolvedValue({
        _id: sessionId,
        members: [userId],
        maxNumber: 4,
        isFull: false, startTime: kickOff,
      });

      await expect(
        service.joinSession(userId.toString(), sessionId.toString()),
      ).rejects.toMatchObject({ status: HttpStatus.CONFLICT });
    });

    it('initializes payments when a paid session becomes full', async () => {
      const existingMember = new Types.ObjectId();
      sessionRepository.findOne.mockResolvedValue({
        _id: sessionId,
        location: locationId,
        members: [existingMember],
        maxNumber: 2,
        isFull: false, startTime: kickOff,
      });
      const full = {
        _id: sessionId,
        location: locationId,
        members: [existingMember, userId],
        maxNumber: 2,
        isFull: true, startTime: kickOff,
        paymentRequired: true,
        paymentMode: SESSION_PAYMENT_MODE.PER_PERSON,
        paymentAmount: 5000,
      };
      sessionRepository.findOneAndUpdate
        .mockResolvedValueOnce({ ...full, isFull: false, startTime: kickOff }) // joined, taking the last spot
        .mockResolvedValueOnce(full) // this join flips isFull
        .mockResolvedValueOnce({ _id: sessionId });
      locationRepository.findOne.mockResolvedValue({
        _id: locationId,
        owner: ownerId,
        tier: LOCATION_TIER.PAID,
        pricingOption: LOCATION_PRICING_OPTION.MONTHLY,
      });
      await service.joinSession(userId.toString(), sessionId.toString());

      expect(
        sessionPaymentService.initializeSessionPayments,
      ).toHaveBeenCalledWith(
        sessionId,
        locationId,
        ownerId,
        expect.arrayContaining([existingMember, userId]),
        5000,
        expect.any(Date),
        undefined, // the session's own pricing snapshot (none on this legacy session)
      );
      // Paid: teams wait for the last payment (SessionPaymentService).
      expect(setsService.createSet).not.toHaveBeenCalled();
    });

    it('a free session that fills makes no teams yet: they come at kick-off from who checks in', async () => {
      const existingMember = new Types.ObjectId();
      sessionRepository.findOne.mockResolvedValue({
        _id: sessionId, location: locationId, members: [existingMember], maxNumber: 2, isFull: false, startTime: kickOff,
      });
      sessionRepository.findOneAndUpdate
        .mockResolvedValueOnce({ _id: sessionId, members: [existingMember, userId], maxNumber: 2, isFull: false, startTime: kickOff, paymentRequired: false })
        .mockResolvedValueOnce({ _id: sessionId, members: [existingMember, userId], maxNumber: 2, isFull: true, startTime: kickOff, paymentRequired: false });

      await service.joinSession(userId.toString(), sessionId.toString());

      expect(setsService.createSet).not.toHaveBeenCalled();
      expect(sessionPaymentService.initializeSessionPayments).not.toHaveBeenCalled();
    });

    it('a free session that is not full yet makes no teams', async () => {
      sessionRepository.findOne.mockResolvedValue({
        _id: sessionId, members: [new Types.ObjectId()], maxNumber: 4, isFull: false, startTime: kickOff,
      });
      sessionRepository.findOneAndUpdate.mockResolvedValue({
        _id: sessionId, members: [new Types.ObjectId(), userId], maxNumber: 4, isFull: false, startTime: kickOff, paymentRequired: false,
      });

      await service.joinSession(userId.toString(), sessionId.toString());

      expect(setsService.createSet).not.toHaveBeenCalled();
    });

    const refusal = (promise: Promise<unknown>) =>
      promise.then(
        () => null,
        (e: CustomHttpException) => ({ status: e.getStatus(), message: e.message }),
      );

    it('no joining after kick-off, even with spots left', async () => {
      sessionRepository.findOne.mockResolvedValue({
        _id: sessionId, members: [new Types.ObjectId()], maxNumber: 4, isFull: false, status: SESSION_STATUS.OPEN,
        startTime: now, stopTime: new Date('2026-12-01T11:00:00.000Z'),
      });

      await expect(refusal(service.joinSession(userId.toString(), sessionId.toString()))).resolves.toEqual({
        status: HttpStatus.BAD_REQUEST, message: 'Session has already started',
      });
      expect(sessionRepository.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it.each([SESSION_STATUS.CANCELLED, SESSION_STATUS.REFUNDED, SESSION_STATUS.COMPLETED])(
      'no joining a %s session, even before its start time',
      async (status) => {
        sessionRepository.findOne.mockResolvedValue({
          _id: sessionId, members: [new Types.ObjectId()], maxNumber: 4, isFull: false, status, startTime: kickOff,
        });

        await expect(refusal(service.joinSession(userId.toString(), sessionId.toString()))).resolves.toEqual({
          status: HttpStatus.BAD_REQUEST, message: 'Session is no longer open',
        });
        expect(sessionRepository.findOneAndUpdate).not.toHaveBeenCalled();
      },
    );

    it('no joining a session that has no start time yet', async () => {
      sessionRepository.findOne.mockResolvedValue({ _id: sessionId, members: [new Types.ObjectId()], maxNumber: 4, isFull: false });

      await expect(refusal(service.joinSession(userId.toString(), sessionId.toString()))).resolves.toEqual({
        status: HttpStatus.BAD_REQUEST, message: 'Session has not been configured yet',
      });
    });

    it('cancelled between the read and the write: told it is no longer open, not that it is full', async () => {
      const open = { _id: sessionId, members: [new Types.ObjectId()], maxNumber: 4, isFull: false, status: SESSION_STATUS.OPEN, startTime: kickOff };
      sessionRepository.findOne
        .mockResolvedValueOnce(open)
        .mockResolvedValueOnce({ ...open, status: SESSION_STATUS.CANCELLED });
      sessionRepository.findOneAndUpdate.mockResolvedValue(null);

      await expect(refusal(service.joinSession(userId.toString(), sessionId.toString()))).resolves.toEqual({
        status: HttpStatus.BAD_REQUEST, message: 'Session is no longer open',
      });
      expect(userRepository.findOneAndUpdate).not.toHaveBeenCalled();
    });
  });

  describe('session lists (?when=)', () => {
    const now = new Date('2026-12-12T18:00:00.000Z');
    const open = { status: { $nin: [SESSION_STATUS.CANCELLED, SESSION_STATUS.REFUNDED, SESSION_STATUS.COMPLETED] }, finished: { $ne: true } };
    let find: jest.Mock;
    let countDocuments: jest.Mock;
    let rows: Record<string, unknown>[];

    beforeEach(() => {
      pinClock(now);
      rows = [];
      const chain: Record<string, jest.Mock> = {};
      for (const step of ['populate', 'skip', 'limit', 'sort']) chain[step] = jest.fn(() => chain);
      chain.lean = jest.fn(() => Promise.resolve(rows));
      find = jest.fn(() => chain);
      countDocuments = jest.fn().mockResolvedValue(0);
      sessionRepository.findRaw.mockReturnValue({ find, countDocuments });
    });

    it('GET /sessions/all defaults to upcoming: no ended, cancelled or live sessions', async () => {
      await service.viewAllSessions(1, 6);
      expect(find).toHaveBeenCalledWith({ ...open, startTime: { $gt: now } });
      expect(countDocuments).toHaveBeenCalledWith({ ...open, startTime: { $gt: now } });
    });

    it('GET /sessions/all?when=live', async () => {
      await service.viewAllSessions(1, 6, SESSION_WHEN.LIVE);
      expect(find).toHaveBeenCalledWith({ ...open, startTime: { $lte: now }, stopTime: { $gt: now } });
    });

    it('each session carries its phase by the server clock', async () => {
      rows = [
        { _id: 'a', status: SESSION_STATUS.OPEN, startTime: new Date('2026-12-12T19:00:00Z'), stopTime: new Date('2026-12-12T20:00:00Z') },
        { _id: 'b', status: SESSION_STATUS.OPEN, startTime: new Date('2026-12-12T17:30:00Z'), stopTime: new Date('2026-12-12T18:30:00Z') },
        { _id: 'c', status: SESSION_STATUS.CANCELLED, startTime: new Date('2026-12-12T19:00:00Z'), stopTime: new Date('2026-12-12T20:00:00Z') },
      ];
      const result = await service.viewAllSessions(1, 6, SESSION_WHEN.ALL);
      expect(result.sessions.map((s) => s.phase)).toEqual(['upcoming', 'live', 'ended']);
    });

    it('GET /sessions/by-location keeps the day range and adds the window', async () => {
      await service.getSessionsByLocationAndDate(locationId.toString(), '2026-12-12');
      expect(find).toHaveBeenCalledWith({
        $and: [
          { location: locationId, startTime: { $gte: new Date('2026-12-11T23:00:00.000Z'), $lte: new Date('2026-12-12T22:59:59.999Z') } },
          { ...open, startTime: { $gt: now } },
        ],
      });
    });

    it('GET /sessions/nearby-sessions only looks at sessions in the window', async () => {
      locationRepository.find.mockResolvedValue([{ _id: locationId }]);
      sessionRepository.find.mockResolvedValue([]);

      await expect(service.findNearbySessionMatches(3.4, 6.5)).resolves.toEqual([]);
      expect(sessionRepository.find).toHaveBeenCalledWith({ location: { $in: [locationId] }, ...open, startTime: { $gt: now } });
    });

    it('nearby matches carry their session phase', async () => {
      locationRepository.find.mockResolvedValue([{ _id: locationId }]);
      sessionRepository.find.mockResolvedValue([{ _id: sessionId }]);
      const session = { _id: sessionId, status: SESSION_STATUS.OPEN, startTime: new Date('2026-12-12T17:00:00Z'), stopTime: new Date('2026-12-12T19:00:00Z') };
      matchRepository.findRaw.mockReturnValue({ aggregate: jest.fn().mockResolvedValue([{ _id: 'm1', session }]) });

      const [match] = await service.findNearbySessionMatches(3.4, 6.5, SESSION_WHEN.LIVE);
      expect(match.session).toMatchObject({ _id: sessionId, phase: 'live' });
    });
  });

  describe('onSessionFull', () => {
    it('a session whose pitch went free needs no payment; its teams still wait for kick-off', async () => {
      locationRepository.findOne.mockResolvedValue({ _id: locationId, owner: ownerId, tier: LOCATION_TIER.FREE });
      sessionRepository.findOneAndUpdate.mockResolvedValue({ _id: sessionId });

      await service.onSessionFull({
        _id: sessionId,
        location: locationId,
        members: [userId],
        paymentRequired: true,
        paymentMode: SESSION_PAYMENT_MODE.POOL,
        paymentTarget: 2000000,
      } as unknown as Session);

      expect(sessionRepository.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: sessionId },
        { paymentRequired: false, paymentStatus: 'COMPLETED', allPaymentsCompleted: true },
      );
      expect(setsService.createSet).not.toHaveBeenCalled();
    });
  });

  describe('pooled sessions', () => {
    const poolSession = (overrides: any = {}) => ({
      _id: sessionId,
      location: locationId,
      members: [userId],
      paymentRequired: true,
      paymentMode: SESSION_PAYMENT_MODE.POOL,
      paymentTarget: 2000000,
      paymentStatus: 'NOT_INITIATED',
      ...overrides,
    });

    it('opens the pot when the session fills, without pre-creating per-player bills', async () => {
      locationRepository.findOne.mockResolvedValue({
        _id: locationId,
        owner: ownerId,
        tier: LOCATION_TIER.PAID,
        pricingOption: LOCATION_PRICING_OPTION.HOURLY,
      });
      sessionRepository.findOneAndUpdate.mockResolvedValue({ _id: sessionId });

      await service.onSessionFull(poolSession() as any);

      expect(sessionRepository.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: sessionId, paymentStatus: 'NOT_INITIATED' },
        expect.objectContaining({ paymentStatus: 'PENDING', allPaymentsCompleted: false }),
      );
      expect(sessionPaymentService.initializeSessionPayments).not.toHaveBeenCalled();
      expect(sessionPaymentService.publishPoolUpdate).toHaveBeenCalledWith(sessionId.toString(), 'pool_opened');
    });

    it('does not reopen a pot that is already open or funded when the session fills again', async () => {
      locationRepository.findOne.mockResolvedValue({
        _id: locationId,
        owner: ownerId,
        tier: LOCATION_TIER.PAID,
        pricingOption: LOCATION_PRICING_OPTION.HOURLY,
      });
      sessionRepository.findOneAndUpdate.mockResolvedValue(null); // filter on NOT_INITIATED didn't match

      await service.onSessionFull(poolSession({ paymentStatus: 'COMPLETED' }) as any);

      expect(sessionPaymentService.publishPoolUpdate).not.toHaveBeenCalled();
    });

    it('routes a pool member leaving through handlePoolMemberLeave, then broadcasts', async () => {
      sessionRepository.findOne.mockResolvedValue(poolSession({ paymentStatus: 'PENDING' }));
      userRepository.findOne.mockResolvedValue({ _id: userId });
      sessionRepository.findOneAndUpdate.mockResolvedValue({ _id: sessionId });

      await service.leaveSession(userId.toString(), sessionId.toString());

      expect(sessionPaymentService.handlePoolMemberLeave).toHaveBeenCalledWith(
        sessionId.toString(),
        userId.toString(),
      );
      expect(sessionPaymentService.getUserSessionPayment).not.toHaveBeenCalled();
      expect(sessionPaymentService.publishPoolUpdate).toHaveBeenCalledWith(sessionId.toString(), 'member_left');
    });

    it('broadcasts a leave from a free session on the session stream', async () => {
      sessionRepository.findOne.mockResolvedValue({ _id: sessionId, members: [userId], paymentRequired: false });
      userRepository.findOne.mockResolvedValue({ _id: userId });
      sessionRepository.findOneAndUpdate.mockResolvedValue({ _id: sessionId });

      await service.leaveSession(userId.toString(), sessionId.toString());

      expect(sessionPaymentService.publishPoolUpdate).not.toHaveBeenCalled();
      expect(sessionPaymentService.publishSessionUpdate).toHaveBeenCalledWith(sessionId.toString(), 'member_left');
    });

    it('blocks the leave when a needed refund could not be requested', async () => {
      sessionRepository.findOne.mockResolvedValue(poolSession({ paymentStatus: 'PENDING' }));
      userRepository.findOne.mockResolvedValue({ _id: userId });
      sessionPaymentService.handlePoolMemberLeave.mockRejectedValue(new Error('Paystack down'));

      await expect(
        service.leaveSession(userId.toString(), sessionId.toString()),
      ).rejects.toMatchObject({ status: HttpStatus.INTERNAL_SERVER_ERROR });
      expect(sessionRepository.findOneAndUpdate).not.toHaveBeenCalled();
    });
  });

  describe('recheduleSession', () => {
    // Booked before the fixed May 2026 dates below, so they're in the future.
    beforeEach(() => pinClock(new Date('2026-04-01T00:00:00.000Z')));
    const startTime = new Date('2026-05-03T10:00:00.000Z');
    const location = {
      _id: locationId,
      owner: ownerId,
      tier: LOCATION_TIER.PAID,
      pricingOption: LOCATION_PRICING_OPTION.HOURLY,
      pricePerHour: 2000000,
      openingHour: '00:00',
      closingHour: '23:59',
    };

    it('refuses to change the pot total once payment has started', async () => {
      sessionRepository.findOne.mockResolvedValueOnce({
        _id: sessionId,
        location: locationId,
        captain: userId,
        paymentMode: SESSION_PAYMENT_MODE.POOL,
        paymentTarget: 2000000,
        paymentStatus: 'PENDING',
        amountPaid: 1000000,
      });
      locationRepository.findOne.mockResolvedValue(location);

      await expect(
        service.recheduleSession(sessionId.toString(), startTime, 120, userId.toString()),
      ).rejects.toMatchObject({ status: HttpStatus.CONFLICT });
      expect(sessionModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('refuses to flip a legacy per-person session with open bills into a pool', async () => {
      sessionRepository.findOne.mockResolvedValueOnce({
        _id: sessionId,
        location: locationId,
        captain: userId,
        paymentAmount: 150000, // no paymentMode — pre-pooling session
        paymentStatus: 'PENDING',
      });
      locationRepository.findOne.mockResolvedValue(location);

      await expect(
        service.recheduleSession(sessionId.toString(), startTime, 60, userId.toString()),
      ).rejects.toMatchObject({ status: HttpStatus.CONFLICT });
    });

    it('keeps payment terms untouched when rescheduling a started pool to the same duration', async () => {
      sessionRepository.findOne
        .mockResolvedValueOnce({
          _id: sessionId,
          location: locationId,
          captain: userId,
          paymentRequired: true,
          paymentMode: SESSION_PAYMENT_MODE.POOL,
          paymentTarget: 2000000,
          paymentAmount: 0,
          paymentStatus: 'PENDING',
          amountPaid: 1000000,
        })
        .mockResolvedValue(null);
      locationRepository.findOne.mockResolvedValue(location);

      await service.recheduleSession(sessionId.toString(), startTime, 60, userId.toString());

      const [, update] = sessionModel.findOneAndUpdate.mock.calls[0];
      expect(update).not.toHaveProperty('paymentStatus');
      expect(update).not.toHaveProperty('paymentTarget');
    });

    it('tells the pitch owner the old and new time, and who moved it', async () => {
      const before = {
        _id: sessionId,
        location: locationId,
        captain: userId,
        startTime: new Date('2026-05-02T17:00:00.000Z'), // 6 PM Lagos
        stopTime: new Date('2026-05-02T18:00:00.000Z'),
        timeDuration: 60,
        playersPerTeam: 5,
        setNumber: 2,
        maxNumber: 10,
        paymentStatus: 'NOT_INITIATED',
      };
      sessionRepository.findOne.mockResolvedValueOnce(before).mockResolvedValue(null);
      locationRepository.findOne.mockResolvedValue({ ...location, name: 'Camp nou' });
      sessionModel.findOneAndUpdate.mockResolvedValue({
        ...before,
        startTime,
        stopTime: new Date('2026-05-03T11:00:00.000Z'),
        paymentRequired: true,
        paymentMode: SESSION_PAYMENT_MODE.POOL,
        paymentTarget: 2000000,
      });
      userRepository.findOne.mockImplementation(async ({ _id }: { _id: Types.ObjectId | string }) =>
        String(_id) === ownerId.toString()
          ? { _id: ownerId, email: 'owner@pitch.ng', firstName: 'Grey' }
          : { _id: userId, nickname: 'chidi' },
      );

      await service.recheduleSession(sessionId.toString(), startTime, 60, userId.toString());
      await new Promise((resolve) => setImmediate(resolve)); // fire-and-forget

      expect(notificationService.send).toHaveBeenCalledWith(
        'PUSH',
        expect.objectContaining({
          type: 'SESSION_RESCHEDULED',
          targetUserId: ownerId.toString(),
          body: 'A session at Camp nou moved to Sunday 3 May 2026, 11:00 AM – 12:00 PM',
        }),
      );
      expect(notificationService.send).toHaveBeenCalledWith('EMAIL', {
        type: 'SESSION_RESCHEDULED',
        to: 'owner@pitch.ng',
        variables: expect.objectContaining({
          previousDate: 'Saturday 2 May 2026',
          previousTime: '6:00 PM – 7:00 PM',
          date: 'Sunday 3 May 2026',
          time: '11:00 AM – 12:00 PM',
          rescheduledBy: 'chidi',
          format: '5-a-side · up to 10 players',
          payment: '₦20,000 for the pitch, split between the players',
        }),
      });
    });

    it('says "you" when the owner moved it themselves', async () => {
      const before = {
        _id: sessionId, location: locationId, captain: userId, playersPerTeam: 5, setNumber: 2,
        startTime: new Date('2026-05-02T17:00:00.000Z'), stopTime: new Date('2026-05-02T18:00:00.000Z'),
      };
      sessionRepository.findOne.mockResolvedValueOnce(before).mockResolvedValue(null);
      locationRepository.findOne.mockResolvedValue(location);
      sessionModel.findOneAndUpdate.mockResolvedValue({ ...before, startTime, stopTime: new Date('2026-05-03T11:00:00.000Z') });
      userRepository.findOne.mockImplementation(async ({ _id }: { _id: Types.ObjectId | string }) =>
        String(_id) === ownerId.toString() ? { _id: ownerId, email: 'owner@pitch.ng' } : { _id: userId, nickname: 'chidi' },
      );

      await service.recheduleSession(sessionId.toString(), startTime, 60, ownerId.toString());
      await new Promise((resolve) => setImmediate(resolve));

      expect(notificationService.send).toHaveBeenCalledWith(
        'EMAIL',
        expect.objectContaining({ variables: expect.objectContaining({ rescheduledBy: 'you', captainName: 'chidi' }) }),
      );
    });
  });

  describe('slot booking', () => {
    // Booked before the fixed May 2026 dates below, so they're in the future.
    beforeEach(() => pinClock(new Date('2026-04-01T00:00:00.000Z')));
    const startTime = new Date('2026-05-03T10:00:00.000Z');
    const freeLocation = {
      _id: locationId,
      owner: ownerId,
      name: 'Lekki Pitch',
      tier: LOCATION_TIER.FREE,
      openingHour: '00:00',
      closingHour: '23:59',
    };
    const config = {
      setNumber: 2,
      playersPerTeam: 2,
      timeDuration: 60,
      minsPerSet: 10,
      startTime,
      winningDecider: 'penalties' as any,
    };
    const configure = () => service.createSession(config, userId.toString(), sessionId.toString());

    beforeEach(() => {
      sessionRepository.findOne.mockResolvedValue({ _id: sessionId, location: locationId });
      captainsService.isCaptain.mockResolvedValue(true);
      locationRepository.findOne.mockResolvedValue(freeLocation);
      (notificationService as any).send = jest.fn().mockResolvedValue(undefined);
    });

    it('emails the pitch owner the date, time and details once the session is configured', async () => {
      userRepository.findOne.mockImplementation(async ({ _id }: { _id: Types.ObjectId | string }) =>
        String(_id) === ownerId.toString()
          ? { _id: ownerId, email: 'owner@pitch.ng', firstName: 'Grey' }
          : { _id: userId, nickname: 'chidi' },
      );

      await configure();
      await new Promise((resolve) => setImmediate(resolve)); // the email is fire-and-forget

      expect(notificationService.send).toHaveBeenCalledWith('EMAIL', {
        type: 'SESSION_CREATED',
        to: 'owner@pitch.ng',
        variables: {
          firstName: 'Grey',
          locationName: 'Lekki Pitch',
          captainName: 'chidi',
          date: 'Sunday 3 May 2026',
          time: '11:00 AM – 12:00 PM', // 10:00 UTC is 11:00 in Lagos
          duration: '1 hour',
          format: '2-a-side · up to 4 players',
          rules: 'Winner stays on · draws: penalties',
          payment: 'Free',
        },
      });
    });

    it('bumps the pitch, checks for clashes, and saves — in that order, all in one transaction', async () => {
      await configure();
      expect(availability.changed).toHaveBeenCalledWith([locationId]); // the pitch calendar, after the commit

      expect(connection.transaction).toHaveBeenCalledTimes(1);
      expect(locationModel.updateOne).toHaveBeenCalledWith(
        { _id: locationId },
        { $inc: { bookingVersion: 1 } },
        { session: tx },
      );
      expect(sessionRepository.findSlotClash).toHaveBeenCalledWith(
        locationId,
        startTime,
        new Date('2026-05-03T11:00:00.000Z'),
        tx,
        sessionId,
      );
      expect(tournamentRepository.findSlotClash).toHaveBeenCalledWith(
        locationId,
        startTime,
        new Date('2026-05-03T11:00:00.000Z'),
        tx,
      );
      expect(sessionModel.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: sessionId },
        expect.objectContaining({ startTime, stopTime: new Date('2026-05-03T11:00:00.000Z') }),
        { session: tx, new: true, lean: true },
      );

      const order = (m: jest.Mock) => m.mock.invocationCallOrder[0];
      expect(order(locationModel.updateOne)).toBeLessThan(order(sessionRepository.findSlotClash));
      expect(order(sessionRepository.findSlotClash)).toBeLessThan(order(tournamentRepository.findSlotClash));
      expect(order(tournamentRepository.findSlotClash)).toBeLessThan(order(sessionModel.findOneAndUpdate));
    });

    it('rejects a clash at the same pitch with 409 and saves nothing', async () => {
      slotClash = { _id: new Types.ObjectId() };

      await expect(configure()).rejects.toMatchObject({ status: HttpStatus.CONFLICT });
      expect(sessionModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('rejects a slot held by a tournament with 409 and saves nothing', async () => {
      tournamentClash = { _id: new Types.ObjectId(), name: 'Lekki Super Cup' };

      await expect(configure()).rejects.toMatchObject({ status: HttpStatus.CONFLICT });
      expect(sessionModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('only notifies the owner after the booking has committed', async () => {
      let committed = false;
      connection.transaction.mockImplementation(async (fn: any) => {
        const result = await fn(tx);
        committed = true;
        return result;
      });
      const committedWhenSent: boolean[] = [];
      (notificationService as any).send = jest.fn(async () => {
        committedWhenSent.push(committed);
      });

      await configure();
      await new Promise(process.nextTick);

      expect(committedWhenSent).toEqual([true]);
    });

    it('books reschedules through the same transaction', async () => {
      sessionRepository.findOne.mockResolvedValue({ _id: sessionId, location: locationId, captain: userId });

      await service.recheduleSession(sessionId.toString(), startTime, 60, userId.toString());

      expect(connection.transaction).toHaveBeenCalledTimes(1);
      expect(locationModel.updateOne).toHaveBeenCalledWith(
        { _id: locationId },
        { $inc: { bookingVersion: 1 } },
        { session: tx },
      );
      expect(sessionModel.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: sessionId },
        expect.objectContaining({ startTime, timeDuration: 60 }),
        { session: tx, new: true, lean: true },
      );
    });
  });

  describe('opening hours (Lagos time)', () => {
    // Booked before the fixed May 2026 dates below, so they're in the future.
    beforeEach(() => pinClock(new Date('2026-04-01T00:00:00.000Z')));
    // Times below are Lagos wall-clock; Lagos is UTC+1.
    const lagos = (isoLocal: string) => new Date(`${isoLocal}+01:00`);
    const book = (location: any, startLocal: string, minutes: number) => {
      sessionRepository.findOne.mockResolvedValue({ _id: sessionId, location: locationId });
      captainsService.isCaptain.mockResolvedValue(true);
      locationRepository.findOne.mockResolvedValue({ _id: locationId, owner: ownerId, tier: LOCATION_TIER.FREE, ...location });
      (notificationService as any).send = jest.fn().mockResolvedValue(undefined);
      return service.createSession(
        {
          setNumber: 2,
          playersPerTeam: 2,
          timeDuration: minutes,
          minsPerSet: 10,
          startTime: lagos(startLocal),
          winningDecider: 'penalties' as any,
        },
        userId.toString(),
        sessionId.toString(),
      );
    };
    const allowed = async (location: any, start: string, minutes: number) =>
      expect(book(location, start, minutes)).resolves.toBeDefined();
    const rejected = async (location: any, start: string, minutes: number) =>
      expect(book(location, start, minutes)).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST });

    const daytime = { openingHour: '08:00', closingHour: '22:00' };
    const overnight = { openingHour: '23:00', closingHour: '05:00' };
    const allDay = { openingHour: '00:00', closingHour: '00:00' };

    it('checks a daytime pitch against Lagos time, not server time', async () => {
      await allowed(daytime, '2026-05-03T08:00:00', 60); // opens 08:00 Lagos (07:00 UTC)
      await allowed(daytime, '2026-05-03T21:00:00', 60); // ends exactly at closing
      await rejected(daytime, '2026-05-03T07:30:00', 60); // before opening
      await rejected(daytime, '2026-05-03T21:30:00', 60); // runs past closing
    });

    it('allows overnight pitches, including games that cross midnight', async () => {
      await allowed(overnight, '2026-05-03T23:00:00', 60);
      await allowed(overnight, '2026-05-03T23:30:00', 90); // 23:30–01:00
      await allowed(overnight, '2026-05-04T02:00:00', 120); // 02:00–04:00, previous night's window
      await allowed(overnight, '2026-05-04T04:00:00', 60); // ends exactly at 05:00
      await rejected(overnight, '2026-05-04T04:30:00', 60); // runs past 05:00
      await rejected(overnight, '2026-05-04T12:00:00', 60); // closed during the day
      await rejected(overnight, '2026-05-03T22:30:00', 60); // starts before opening
    });

    it('treats the same opening and closing time as open 24 hours', async () => {
      await allowed(allDay, '2026-05-03T03:00:00', 60);
      await allowed(allDay, '2026-05-03T23:30:00', 120); // across midnight
    });
  });

  describe('getSessionsByLocationAndDate', () => {
    it('returns the Lagos calendar day (23:00 UTC the day before → 22:59:59.999 UTC)', async () => {
      const chain: any = { populate: () => chain, sort: () => chain, lean: () => Promise.resolve([]) };
      const find = jest.fn(() => chain);
      sessionRepository.findRaw.mockReturnValue({ find });

      await service.getSessionsByLocationAndDate(locationId.toString(), '2026-05-04', SESSION_WHEN.ALL);

      expect(find).toHaveBeenCalledWith({
        $and: [
          {
            location: locationId,
            startTime: {
              $gte: new Date('2026-05-03T23:00:00.000Z'),
              $lte: new Date('2026-05-04T22:59:59.999Z'),
            },
          },
          {},
        ],
      });
    });
  });

  describe('monthly pitches: passes instead of a session bill', () => {
    const startTime = new Date('2026-12-10T17:00:00.000Z');
    const passId = new Types.ObjectId();
    const monthlyPitch = {
      _id: locationId, owner: ownerId, tier: LOCATION_TIER.PAID, pricingOption: LOCATION_PRICING_OPTION.MONTHLY,
      paymentPerPersonMonthly: 2000000, openingHour: '00:00', closingHour: '23:59',
    };
    const passSession = (overrides: Record<string, unknown> = {}) => ({
      _id: sessionId, location: locationId, members: [new Types.ObjectId()], maxNumber: 4, isFull: false,
      startTime, requiresPass: true, paymentRequired: false, passHolders: [], ...overrides,
    });
    const detailsOf = async (promise: Promise<unknown>) =>
      promise.then(
        () => null,
        (e: { getStatus: () => number; getResponse: () => { details?: { code?: string; pass?: { price?: unknown } } } }) => ({
          status: e.getStatus(),
          ...e.getResponse().details,
        }),
      );
    const configure = () =>
      service.createSession(
        { setNumber: 2, playersPerTeam: 5, timeDuration: 60, minsPerSet: 10, startTime, winningDecider: 'penalties' as never },
        userId.toString(),
        sessionId.toString(),
      );

    beforeEach(() => {
      pinClock(new Date('2026-12-01T00:00:00.000Z')); // before the sessions' start
      captainsService.isCaptain.mockResolvedValue(true);
      locationRepository.findOne.mockResolvedValue(monthlyPitch);
    });

    it('configuring needs the captain to hold a pass covering the start time (402 PASS_REQUIRED + price)', async () => {
      sessionRepository.findOne.mockResolvedValue({ _id: sessionId, location: locationId });
      const result = await detailsOf(configure());
      expect(result).toMatchObject({ status: HttpStatus.PAYMENT_REQUIRED, code: 'PASS_REQUIRED', pass: { price: { amount: 2310000 } } });
      expect(monthlyPassService.findCoveringPass).toHaveBeenCalledWith(userId, locationId, startTime);
      expect(sessionModel.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('configured with a pass: no bill, requiresPass, the captain recorded as a pass holder', async () => {
      sessionRepository.findOne
        .mockResolvedValueOnce({ _id: sessionId, location: locationId })
        .mockResolvedValue(null);
      monthlyPassService.findCoveringPass.mockResolvedValue({ _id: passId });

      await configure();

      expect(sessionModel.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: sessionId },
        expect.objectContaining({
          paymentRequired: false,
          paymentAmount: 0,
          paymentStatus: 'COMPLETED',
          requiresPass: true,
          pricingOption: LOCATION_PRICING_OPTION.MONTHLY,
          passHolders: [{ userId, passId }],
        }),
        expect.anything(),
      );
    });

    it('joining without a pass covering the session: 402 PASS_REQUIRED with the offer, nobody added', async () => {
      sessionRepository.findOne.mockResolvedValue(passSession());
      const result = await detailsOf(service.joinSession(userId.toString(), sessionId.toString()));
      expect(result).toMatchObject({ status: HttpStatus.PAYMENT_REQUIRED, code: 'PASS_REQUIRED', sessionId: sessionId.toString() });
      expect(sessionRepository.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('joining with a pass records it on the session', async () => {
      sessionRepository.findOne.mockResolvedValue(passSession());
      monthlyPassService.findCoveringPass.mockResolvedValue({ _id: passId });
      sessionRepository.findOneAndUpdate.mockResolvedValue(passSession({ members: [new Types.ObjectId(), userId] }));

      await service.joinSession(userId.toString(), sessionId.toString());

      expect(monthlyPassService.findCoveringPass).toHaveBeenCalledWith(userId, locationId, startTime);
      expect(sessionRepository.findOneAndUpdate.mock.calls[0][1]).toEqual({
        $push: { members: userId.toString(), passHolders: { userId, passId } },
        $pull: { passHolds: { userId } },
      });
    });

    it('a pass session that fills sends no bills; its teams wait for kick-off', async () => {
      sessionRepository.findOne.mockResolvedValue(passSession({ maxNumber: 2 }));
      monthlyPassService.findCoveringPass.mockResolvedValue({ _id: passId });
      const full = passSession({ maxNumber: 2, members: [new Types.ObjectId(), userId] });
      sessionRepository.findOneAndUpdate.mockResolvedValueOnce(full).mockResolvedValueOnce({ ...full, isFull: true });

      await service.joinSession(userId.toString(), sessionId.toString());

      expect(setsService.createSet).not.toHaveBeenCalled();
      expect(sessionPaymentService.initializeSessionPayments).not.toHaveBeenCalled();
    });

    it('leaving never refunds the pass; the player just stops being a pass holder', async () => {
      sessionRepository.findOne.mockResolvedValue(passSession({ members: [userId], passHolders: [{ userId, passId }] }));
      userRepository.findOne.mockResolvedValue({ _id: userId });
      sessionRepository.findOneAndUpdate.mockResolvedValue({ _id: sessionId });

      await service.leaveSession(userId.toString(), sessionId.toString());

      expect(sessionPaymentService.refundPayment).not.toHaveBeenCalled();
      expect(sessionRepository.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: sessionId.toString() },
        expect.objectContaining({ $pull: expect.objectContaining({ passHolders: { userId } }) }),
      );
    });

    it('buy-to-join: once the pass is paid, the player is added to the held session', async () => {
      service.onModuleInit();
      const handler = monthlyPassService.onActivated.mock.calls[0][0] as (pass: unknown) => Promise<void>;
      sessionRepository.findOne.mockResolvedValue(passSession());
      monthlyPassService.findCoveringPass.mockResolvedValue({ _id: passId });
      sessionRepository.findOneAndUpdate.mockResolvedValue(passSession({ members: [new Types.ObjectId(), userId] }));

      await handler({ _id: passId, userId, holdSessionId: sessionId });
      expect(sessionPaymentService.publishSessionUpdate).toHaveBeenCalledWith(sessionId.toString(), 'joined');
    });

    it('buy-to-join: if the session filled up meanwhile, the player keeps the pass and nothing throws', async () => {
      service.onModuleInit();
      const handler = monthlyPassService.onActivated.mock.calls[0][0] as (pass: unknown) => Promise<void>;
      sessionRepository.findOne.mockResolvedValue(passSession({ isFull: true }));
      await expect(handler({ _id: passId, userId, holdSessionId: sessionId })).resolves.toBeUndefined();
    });
  });

  describe('check-in ("I\'m here")', () => {
    const kickOff = new Date('2026-12-30T17:00:00.000Z');
    const pitch: [number, number] = [3.4746, 6.4389];
    const near: [number, number] = [3.4746, 6.4398]; // ~100 m north
    const far: [number, number] = [3.4746, 6.4479]; // ~1 km north
    const [deputy, member] = [new Types.ObjectId(), new Types.ObjectId()];
    const repo = () => sessionRepository as unknown as Record<string, jest.Mock>;
    const open = () => ({
      _id: sessionId,
      location: locationId,
      captain: userId,
      members: [userId, deputy, new Types.ObjectId(), member],
      status: SESSION_STATUS.OPEN,
      startTime: kickOff,
      stopTime: new Date(kickOff.getTime() + 60 * 60_000),
      checkIns: [],
    });

    beforeEach(() => {
      pinClock(new Date(kickOff.getTime() - 10 * 60_000)); // 10 min before kick-off
      sessionRepository.findOne.mockResolvedValue(open());
      locationRepository.findOne.mockResolvedValue({ _id: locationId, owner: ownerId, location: { type: 'Point', coordinates: pitch } });
      repo().findOneAndUpdate = jest.fn().mockResolvedValue({ ...open(), checkIns: [{ userId: member }] });
    });

    it('a member at the pitch checks in once; open screens are told; teams are tried', async () => {
      await expect(service.checkIn(sessionId.toString(), member.toString(), near)).resolves.toMatchObject({ message: 'Checked in' });

      expect(repo().findOneAndUpdate).toHaveBeenCalledWith(
        { _id: sessionId, members: member, 'checkIns.userId': { $ne: member } },
        { $push: { checkIns: expect.objectContaining({ userId: member, by: member, method: 'SELF' }) } },
      );
      expect(sessionPaymentService.publishSessionUpdate).toHaveBeenCalledWith(sessionId.toString(), 'checked_in');
      expect(setsService.makeTeamsIfDue).toHaveBeenCalledWith(sessionId.toString(), expect.any(Date));
    });

    it('more than 300 m from the pitch: TOO_FAR, nothing saved', async () => {
      await expect(service.checkIn(sessionId.toString(), member.toString(), far)).rejects.toMatchObject({
        status: HttpStatus.BAD_REQUEST,
        response: expect.objectContaining({ details: expect.objectContaining({ code: 'TOO_FAR', radiusMeters: 300 }) }),
      });
      expect(repo().findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('more than 30 min before kick-off: CHECK_IN_NOT_OPEN', async () => {
      pinClock(new Date(kickOff.getTime() - 31 * 60_000));
      await expect(service.checkIn(sessionId.toString(), member.toString(), near)).rejects.toMatchObject({
        response: expect.objectContaining({ details: { code: 'CHECK_IN_NOT_OPEN' } }),
      });
    });

    it('checking in twice is harmless', async () => {
      repo().findOneAndUpdate.mockResolvedValue(null); // already there
      await expect(service.checkIn(sessionId.toString(), member.toString(), near)).resolves.toMatchObject({ message: 'Already checked in' });
      expect(sessionPaymentService.publishSessionUpdate).not.toHaveBeenCalled();
    });

    it('a deputy can tick a player in by hand; a plain member cannot', async () => {
      await expect(service.checkInFor(sessionId.toString(), deputy.toString(), member.toString())).resolves.toMatchObject({ message: 'Checked in' });
      expect(repo().findOneAndUpdate).toHaveBeenCalledWith(
        expect.anything(),
        { $push: { checkIns: expect.objectContaining({ userId: member, by: deputy, method: 'CAPTAIN' }) } },
      );
      await expect(service.checkInFor(sessionId.toString(), member.toString(), deputy.toString())).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
    });

    it('a late check-in once teams exist joins the short team, or starts a new one; screens are told', async () => {
      setsService.placeLateArrivals.mockResolvedValue({ joined: 0, created: 1 });
      await service.checkIn(sessionId.toString(), member.toString(), near);
      expect(setsService.placeLateArrivals).toHaveBeenCalledWith(sessionId.toString(), expect.any(Date));
      expect(sessionPaymentService.publishSessionUpdate).toHaveBeenCalledWith(sessionId.toString(), 'team_added');

      setsService.placeLateArrivals.mockResolvedValue({ joined: 1, created: 0 });
      await service.checkIn(sessionId.toString(), member.toString(), near);
      expect(sessionPaymentService.publishSessionUpdate).toHaveBeenCalledWith(sessionId.toString(), 'teams_changed');
    });
  });

  describe('ending, cancelling and "my current session"', () => {
    const repo = () => sessionRepository as unknown as Record<string, jest.Mock>;
    const openSession = () => ({ _id: sessionId, location: locationId, captain: userId, members: [userId], status: 'OPEN' });

    beforeEach(() => {
      repo().cancelIfOpen = jest.fn();
      repo().markEndedIfOpen = jest.fn();
      repo().findCurrentForUser = jest.fn();
      (sessionPaymentService as unknown as Record<string, jest.Mock>).refundAllForSession = jest
        .fn()
        .mockResolvedValue({ allInitiated: true, totalPaid: 0, results: [] });
      locationRepository.findOne.mockResolvedValue({ _id: locationId, owner: ownerId });
    });

    it('Cancel: cancels only while open, refunds, clears pointers to THIS session only, tells the stream', async () => {
      sessionRepository.findOne.mockResolvedValue(openSession());
      repo().cancelIfOpen.mockResolvedValue({ ...openSession(), status: 'CANCELLED' });

      await expect(service.cancelSession(sessionId.toString(), userId.toString())).resolves.toMatchObject({ message: 'Session cancelled' });

      expect(repo().cancelIfOpen).toHaveBeenCalledWith(sessionId, null, {});
      expect((sessionPaymentService as unknown as Record<string, jest.Mock>).refundAllForSession).toHaveBeenCalledWith(sessionId.toString());
      expect(userRepository.updateMany).toHaveBeenCalledWith({ currentSession: { $in: [sessionId] } }, { $set: { currentSession: null } });
      expect(sessionPaymentService.publishSessionUpdate).toHaveBeenCalledWith(sessionId.toString(), 'cancelled');
      expect(availability.changed).toHaveBeenCalledWith([locationId]); // the slot is free on the calendar
    });

    it('Cancel racing another close: "already cancelled", and no refund is attempted', async () => {
      sessionRepository.findOne.mockResolvedValue(openSession());
      repo().cancelIfOpen.mockResolvedValue(null);
      await expect(service.cancelSession(sessionId.toString(), userId.toString())).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST });
      expect((sessionPaymentService as unknown as Record<string, jest.Mock>).refundAllForSession).not.toHaveBeenCalled();
      expect(availability.changed).not.toHaveBeenCalled();
    });

    it('End: marks it over only if still open and clears pointers to it', async () => {
      sessionRepository.findOne.mockResolvedValue(openSession());
      repo().markEndedIfOpen.mockResolvedValue({ ...openSession(), status: 'COMPLETED' });

      await service.endSession(sessionId.toString(), userId.toString());

      expect(repo().markEndedIfOpen).toHaveBeenCalledWith(sessionId);
      expect(userRepository.updateMany).toHaveBeenCalledWith({ currentSession: { $in: [sessionId] } }, { $set: { currentSession: null } });
    });

    it('End by someone who is neither captain nor owner is refused', async () => {
      sessionRepository.findOne.mockResolvedValue({ ...openSession(), captain: new Types.ObjectId() });
      await expect(service.endSession(sessionId.toString(), new Types.ObjectId().toString())).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
      expect(repo().markEndedIfOpen).not.toHaveBeenCalled();
    });

    describe('deputies (the first two to join after the captain)', () => {
      const deputy1 = new Types.ObjectId();
      const deputy2 = new Types.ObjectId();
      const fourth = new Types.ObjectId();
      const withDeputies = () => ({ ...openSession(), members: [userId, deputy1, deputy2, fourth] });

      it.each([
        ['deputy 1', deputy1],
        ['deputy 2', deputy2],
      ])('%s can end the session', async (_label, deputy) => {
        sessionRepository.findOne.mockResolvedValue(withDeputies());
        repo().markEndedIfOpen.mockResolvedValue({ ...withDeputies(), status: 'COMPLETED' });
        await service.endSession(sessionId.toString(), deputy.toString());
        expect(repo().markEndedIfOpen).toHaveBeenCalledWith(sessionId);
      });

      it('the 4th player to join is not a deputy and cannot end it', async () => {
        sessionRepository.findOne.mockResolvedValue(withDeputies());
        await expect(service.endSession(sessionId.toString(), fourth.toString())).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
      });

      it('a deputy cannot cancel the session (captain or owner only)', async () => {
        sessionRepository.findOne.mockResolvedValue(withDeputies());
        await expect(service.cancelSession(sessionId.toString(), deputy1.toString())).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
        expect(repo().cancelIfOpen).not.toHaveBeenCalled();
      });

      it('a deputy cannot delete the session (captain or owner only)', async () => {
        sessionRepository.findOne.mockResolvedValue(withDeputies());
        await expect(service.deleteSession(sessionId.toString(), deputy1.toString())).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
      });
    });

    it('my current session comes from the sessions themselves, not the stored pointer', async () => {
      repo().findCurrentForUser.mockResolvedValue(null);
      await expect(service.getMyCurrentSession(userId.toString())).resolves.toBeNull();
      expect(repo().findCurrentForUser).toHaveBeenCalledWith(userId, expect.any(Date));
      expect(userRepository.findOne).not.toHaveBeenCalled();
    });
  });
});

