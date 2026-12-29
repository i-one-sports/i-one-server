import { HttpStatus, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { roomForExpr, SessionRepository } from '../sessions/sessions.repository';
import { MonthlyPassService } from 'src/billing/services/monthly-pass.service';
import type { MonthlyPassRow } from 'src/billing/repositories/monthly-pass.repository';
import { LocationRepository } from '../locations/locations.repository';
import { MatchRepository } from '../matches/matches.repository';
import { UserRepository } from '../users/users.repository';
import {
  CustomHttpException,
  LOCATION_PRICING_OPTION,
  LOCATION_TIER,
  ROTATION_FORMAT,
  Location,
  SESSION_PAYMENT_MODE,
  lagosDateKey,
  lagosMidnight,
  lagosParts,
  PUBLIC_USER_FIELDS,
  SESSION_CANCEL_REASON,
  SESSION_STATUS,
  Session,
  SessionI,
  User,
} from '@app/common';
import { ClientSession, Connection, UpdateQuery, Types } from 'mongoose';
import { InjectConnection } from '@nestjs/mongoose';
import { createSessionRequest } from './dto/sessions.dto';
import { CaptainsService } from 'src/captains/captains.service';
import { CreateCaptainDto } from 'src/captains/dto/captains.dto';
import { SessionPaymentService } from 'src/billing/services/session-payment.service';
import { PaymentStatus } from '@app/common/schemas/session-payment.schema';
import { NotificationService } from 'src/notifications/notification.service';
import { NOTIFICATION_CHANNEL, NOTIFICATION_TYPE } from 'src/notifications/notification.types';
import { CacheService } from 'src/cache/cache.service';
import { checkedInMembers, SetsService } from 'src/sets/sets.service';
import { SessionEmailInput, sessionEmailDetails, sessionWhen } from './session-email-details';
import {
  CHECK_IN_RADIUS_M,
  checkInOpen,
  distanceMeters,
  isLocked,
  LOCK_BEFORE_KICKOFF_MS,
  lockTime,
  PhaseFields,
  SESSION_WHEN,
  sessionPhase,
  sessionWhenFilter,
  withPhase,
} from './session-window';
import { isSessionDeputy, sessionDeputies } from './session-roles';
import { OpeningHours, withinOpeningHours } from 'src/locations/opening-hours';
import { TournamentRepository } from 'src/tournaments/tournaments.repository';

import { PitchAvailabilityService } from 'src/locations/availability/pitch-availability.service';

const CLOSED_STATUSES: string[] = [SESSION_STATUS.CANCELLED, SESSION_STATUS.REFUNDED, SESSION_STATUS.COMPLETED];

// The most players a session takes (Session Testing, Fix 1): the captain's
// `maxPlayers`, or playersPerTeam × setNumber from an older app. It must fit at
// least 2 teams, the fewest that can play.
export function sessionCap(playersPerTeam: number, maxPlayers?: number, setNumber?: number): number {
  const cap = maxPlayers ?? (setNumber ? playersPerTeam * setNumber : 0);
  if (!(cap > 0)) {
    throw new CustomHttpException('Set the most players allowed', HttpStatus.BAD_REQUEST, { code: 'MAX_PLAYERS_REQUIRED' });
  }
  if (cap < 2 * playersPerTeam) {
    throw new CustomHttpException(`At least ${2 * playersPerTeam} players are needed for 2 teams`, HttpStatus.BAD_REQUEST, {
      code: 'MAX_PLAYERS_TOO_FEW',
      minPlayers: 2 * playersPerTeam,
    });
  }
  return cap;
}

// A match from the nearby-sessions aggregation, with its session joined in.
type NearbyMatch = Record<string, unknown> & { session?: PhaseFields & Record<string, unknown> };

// What every session response adds: its phase, whether joining has closed
// (`locked`, 20 min before kick-off, at `lockAt`), the captain's deputies,
// and who has checked in (in check-in order).
function withSessionState<T extends PhaseFields & { captain?: unknown; members?: unknown[]; checkIns?: Array<{ userId: unknown }> }>(
  session: T,
  now: Date,
) {
  return {
    ...withPhase(session, now),
    locked: isLocked(session, now),
    lockAt: session.startTime ? lockTime(session.startTime) : null,
    deputies: sessionDeputies(session as Parameters<typeof sessionDeputies>[0]),
    checkedIn: (session.checkIns ?? []).map((c) => idString(c.userId)),
  };
}

// A user id that may be populated ({ _id, … }) or a bare ObjectId/string.
function idString(ref: unknown): string {
  if (ref && typeof ref === 'object' && '_id' in ref) return String((ref as { _id: unknown })._id);
  return String(ref);
}

@Injectable()
export class SessionsService implements OnModuleInit {
  private readonly logger = new Logger(SessionsService.name);

  // See withinOpeningHours (shared with tournament pitch bookings).
  // Joining closes 20 min before kick-off, so a session starting sooner
  // (or in the past) could never be joined: refuse it up front.
  private assertStartsAfterLock(startTime: Date, now = new Date()) {
    if (Number.isNaN(startTime.getTime()) || isLocked({ startTime }, now)) {
      throw new CustomHttpException(
        'A session must start at least 20 minutes from now',
        HttpStatus.BAD_REQUEST,
        { code: 'START_TOO_SOON' },
      );
    }
  }

  private validateSessionWithinOperatingHours(location: OpeningHours | null, startTime: Date, stopTime: Date) {
    if (withinOpeningHours(location, startTime, stopTime)) {
      return;
    }

    throw new CustomHttpException(
      'Session time is outside location opening and closing hours',
      HttpStatus.BAD_REQUEST,
    );
  }

  // Books a time slot at a pitch: "is the slot free?" + "save the time" as
  // one all-or-nothing step. Without this, two captains booking 17:00–18:00
  // at the same moment would both pass the overlap check and both save.
  //
  // Every booking at a pitch first bumps that pitch's Location.bookingVersion
  // inside the transaction, so concurrent bookings write the same document
  // and MongoDB lets only one commit. connection.transaction() retries the
  // loser from the start; its overlap check then sees the winner → 409.
  // Bookings at different pitches touch different documents and don't wait
  // on each other. Requires a replica set (Atlas is one).
  //
  // Keep side effects (notifications etc.) out of here — a retried
  // transaction would repeat them. Do them after this returns.
  private async bookSlot(
    session: Session,
    startTime: Date,
    stopTime: Date,
    update: UpdateQuery<Session>,
  ) {
    try {
      const booked = await this.connection.transaction(async (tx) => {
        await this.locationRepository
          .findRaw()
          .updateOne({ _id: session.location }, { $inc: { bookingVersion: 1 } }, { session: tx });

        await this.assertSlotAvailable(session.location, session._id, startTime, stopTime, tx);

        return this.sessionRepository
          .findRaw()
          .findOneAndUpdate({ _id: session._id }, update, { session: tx, new: true, lean: true });
      });
      // The pitch's calendar changed (a new slot, or a reschedule's old and
      // new slots): after the commit, outside the retried transaction.
      await this.availability.changed([session.location]);
      return booked;
    } catch (error: any) {
      if (/replica set|Transaction numbers/i.test(error?.message ?? '')) {
        this.logger.error(
          'Booking needs MongoDB transactions, which require a replica set. ' +
            'Atlas works; a local standalone mongod must be started with --replSet.',
        );
      }
      throw error;
    }
  }

  // A pitch can only host one booking at a time: another session, or a
  // tournament holding the pitch on that day (requested or approved). Ignores
  // the session being (re)configured itself. Runs inside bookSlot's
  // transaction.
  private async assertSlotAvailable(
    locationId: Types.ObjectId | string,
    sessionId: Types.ObjectId | string,
    startTime: Date,
    stopTime: Date,
    tx: ClientSession,
  ) {
    const location = new Types.ObjectId(locationId.toString());
    const session = await this.sessionRepository.findSlotClash(
      location,
      startTime,
      stopTime,
      tx,
      new Types.ObjectId(sessionId.toString()),
    );
    if (session) {
      throw new CustomHttpException('This time overlaps with another session at this pitch', HttpStatus.CONFLICT);
    }

    const tournament = await this.tournamentRepository.findSlotClash(location, startTime, stopTime, tx);
    if (tournament) {
      throw new CustomHttpException(
        `This pitch is booked for a tournament (${tournament.name}) at that time`,
        HttpStatus.CONFLICT,
      );
    }
  }

  // Hourly pitches are POOL: the owner's pricePerHour × hours is the total the
  // whole session pays, split however members choose. Monthly pitches have
  // no session bill at all: every member needs a monthly pass covering the
  // session (requiresPass).
  private buildPaymentConfig(location: any, timeDurationMins: number) {
    if (location?.tier !== LOCATION_TIER.PAID) {
      return {
        paymentRequired: false,
        paymentAmount: 0,
        paymentMode: SESSION_PAYMENT_MODE.POOL,
        paymentTarget: 0,
        requiresPass: false,
      };
    }

    if (location.pricingOption === LOCATION_PRICING_OPTION.HOURLY) {
      if (!location.pricePerHour || location.pricePerHour <= 0) {
        throw new CustomHttpException(
          'This pitch has no total hourly price set yet — the owner must set pricePerHour before paid bookings',
          HttpStatus.BAD_REQUEST,
        );
      }

      if (!Number.isFinite(timeDurationMins) || timeDurationMins <= 0) {
        throw new CustomHttpException(
          'timeDuration must be a positive number of minutes',
          HttpStatus.BAD_REQUEST,
        );
      }

      if (timeDurationMins % 60 !== 0) {
        throw new CustomHttpException(
          'Hourly pricing requires timeDuration in full-hour blocks (60, 120, 180...)',
          HttpStatus.BAD_REQUEST,
        );
      }

      const hourUnits = Math.max(1, Math.ceil(timeDurationMins / 60));
      return {
        paymentRequired: true,
        paymentAmount: 0,
        paymentMode: SESSION_PAYMENT_MODE.POOL,
        paymentTarget: location.pricePerHour * hourUnits,
        requiresPass: false,
      };
    }

    if (location.pricingOption === LOCATION_PRICING_OPTION.MONTHLY) {
      if (!location.paymentPerPersonMonthly || location.paymentPerPersonMonthly <= 0) {
        throw new CustomHttpException(
          'Monthly pricing is selected but paymentPerPersonMonthly is missing',
          HttpStatus.BAD_REQUEST,
        );
      }

      return {
        paymentRequired: false,
        paymentAmount: 0,
        paymentMode: SESSION_PAYMENT_MODE.PER_PERSON,
        paymentTarget: 0,
        requiresPass: true,
      };
    }

    throw new CustomHttpException(
      'Location pricing option is missing for paid tier',
      HttpStatus.BAD_REQUEST,
    );
  }

  constructor(
    private readonly sessionRepository: SessionRepository,
    private readonly locationRepository: LocationRepository,
    private readonly matchRepository: MatchRepository,
    private readonly userRepository: UserRepository,
    private readonly CaptainService: CaptainsService,
    private readonly sessionPaymentService: SessionPaymentService,
    private readonly notificationService: NotificationService,
    private readonly cacheService: CacheService,
    @InjectConnection() private readonly connection: Connection,
    private readonly setsService: SetsService,
    private readonly monthlyPassService: MonthlyPassService,
    private readonly tournamentRepository: TournamentRepository,
    private readonly availability: PitchAvailabilityService,
  ) {}

  onModuleInit() {
    // Buy-to-join: once the pass is paid, add the player to the session
    // whose spot was held for them.
    this.monthlyPassService.onActivated((pass) => this.completeHeldJoin(pass));
  }

  // 402 for a player without a pass covering the session, with what the app
  // needs to offer one (price, or that the pitch isn't selling right now).
  private async passRequired(locationId: Types.ObjectId | string, sessionId: string) {
    const offer = await this.monthlyPassService.passOffer(new Types.ObjectId(locationId.toString()));
    return new CustomHttpException(
      offer.price
        ? 'You need a monthly pass for this pitch to join'
        : "You need a monthly pass to play here, but this pitch isn't selling passes right now",
      HttpStatus.PAYMENT_REQUIRED,
      { code: 'PASS_REQUIRED', sessionId, pass: offer },
    );
  }

  // Why a player can't join this session right now, apart from it being
  // full: only sessions that are still open and haven't kicked off take
  // joins. null when it can be joined.
  private whyNotJoinable(session: PhaseFields, now: Date): CustomHttpException | null {
    switch (sessionPhase(session, now)) {
      case 'upcoming':
        // Joining closes 20 minutes before kick-off: the price is split and
        // teams are made from whoever is in by then.
        return isLocked(session, now)
          ? new CustomHttpException('Joining closed 20 minutes before kick-off', HttpStatus.BAD_REQUEST, { code: 'SESSION_LOCKED' })
          : null;
      case null:
        return new CustomHttpException('Session has not been configured yet', HttpStatus.BAD_REQUEST);
      case 'live':
        return new CustomHttpException('Session has already started', HttpStatus.BAD_REQUEST);
      case 'ended':
        return new CustomHttpException('Session is no longer open', HttpStatus.BAD_REQUEST);
    }
  }

  private async completeHeldJoin(pass: MonthlyPassRow): Promise<void> {
    if (!pass.holdSessionId) return;
    const sessionId = pass.holdSessionId.toString();
    try {
      await this.joinSession(pass.userId.toString(), sessionId);
      this.logger.log(`Buy-to-join: ${pass.userId} joined ${sessionId} with pass ${pass._id}`);
    } catch (error: unknown) {
      // Paid and kept (MP-6): the pass is for the pitch, not this session.
      this.logger.warn(
        `Buy-to-join: ${pass.userId} has pass ${pass._id} but couldn't be added to ${sessionId}: ` +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  }

  async findNearbySessionMatches(lng: number, lat: number, when: SESSION_WHEN = SESSION_WHEN.UPCOMING) {
    try {
      const now = new Date();
      const nearbyLocations = await this.locationRepository.find({
        location: {
          $near: {
            $geometry: {
              type: 'Point',
              coordinates: [lng, lat],
            },
            // $maxDistance: 20000000, // ~20,000km - covers entire Earth
          },
        },
      });

      if (!nearbyLocations.length) {
        return [];
      }

      const locationIds = nearbyLocations.map((loc) => loc._id);

      const locatedSessions = await this.sessionRepository.find({
        location: { $in: locationIds },
        ...sessionWhenFilter(when, now),
      });

      if (!locatedSessions.length) {
        return [];
      }

      const sessionIds = locatedSessions.map((s) => s._id);

      // 3️⃣ Get matches in those sessions (with teamOne + teamTwo populated)
      const matches = await this.matchRepository.findRaw().aggregate<NearbyMatch>([
        {
          $match: {
            session: { $in: sessionIds },
          },
        },
        {
          $lookup: {
            from: 'sets',
            localField: 'teamOne',
            foreignField: '_id',
            as: 'teamOne',
          },
        },
        { $unwind: { path: '$teamOne', preserveNullAndEmptyArrays: true } },

        {
          $lookup: {
            from: 'sets',
            localField: 'teamTwo',
            foreignField: '_id',
            as: 'teamTwo',
          },
        },
        { $unwind: { path: '$teamTwo', preserveNullAndEmptyArrays: true } },

        // Attach session details directly to each match
        {
          $lookup: {
            from: 'sessions',
            localField: 'session',
            foreignField: '_id',
            as: 'session',
          },
        },
        { $unwind: { path: '$session', preserveNullAndEmptyArrays: true } },

        // Attach location details to the session
        {
          $lookup: {
            from: 'locations',
            localField: 'session.location',
            foreignField: '_id',
            as: 'session.location',
          },
        },
        {
          $unwind: {
            path: '$session.location',
            preserveNullAndEmptyArrays: true,
          },
        },
      ]);

      return matches.map((match) =>
        match.session ? { ...match, session: { ...match.session, phase: sessionPhase(match.session, now) } } : match,
      );
    } catch (error: any) {
      console.error('Error Finding sessions:', error);
      throw new CustomHttpException(
        'Error Finding sessions: ' + (error?.message || error),
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  async startSession(userId: string, locationId: string) {
    const [user, location] = await Promise.all([
      this.userRepository.findOne({ _id: userId }),
      this.locationRepository.findOne({ _id: locationId }),
    ]);

    if (!location)
      throw new CustomHttpException('Location not found', HttpStatus.NOT_FOUND);
    if (!user)
      throw new CustomHttpException('User not found', HttpStatus.NOT_FOUND);

    if (!user.emailVerified) {
      throw new CustomHttpException(
        'Please verify your email before starting a session.',
        HttpStatus.FORBIDDEN,
      );
    }

    const session = await this.sessionRepository.create({
      location: locationId,
      captain: userId,
    });

    await Promise.all([
      this.userRepository.findOneAndUpdate({ _id: userId }, { currentSession: session._id }),
      this.CaptainService.createCaptain({ userId, sessionId: session._id.toString() }),
    ]);

    if (location.owner) {
      this.notificationService
        .send(NOTIFICATION_CHANNEL.PUSH, {
          type: NOTIFICATION_TYPE.SESSION_CREATED,
          targetUserId: location.owner.toString(),
          title: 'New Session Created',
          body: `A session has been created at ${location.name}`,
          payload: { sessionId: session._id.toString(), locationId },
        })
        .catch((err) => this.logger.error('Failed to send SESSION_CREATED push', err));
      // The owner's email waits for createSession: only then does the
      // session have a date, time and format worth telling them about.
    }

    return session;
  }

  // Emails the pitch owner a session's details (booked / rescheduled).
  // Fire-and-forget: a mail failure must never fail the booking.
  private emailOwnerAboutSession(
    type: NOTIFICATION_TYPE.SESSION_CREATED | NOTIFICATION_TYPE.SESSION_RESCHEDULED,
    location: Location,
    captainId: string,
    details: SessionEmailInput,
    extra: (owner: User, captainName: string) => Record<string, string> = () => ({}),
  ): void {
    Promise.all([
      this.userRepository.findOne({ _id: location.owner }),
      this.userRepository.findOne({ _id: captainId }),
    ])
      .then(([owner, captain]) => {
        if (!owner?.email) return;
        const captainName =
          captain?.nickname || [captain?.firstName, captain?.lastName].filter(Boolean).join(' ') || '';
        return this.notificationService.send(NOTIFICATION_CHANNEL.EMAIL, {
          type,
          to: owner.email,
          variables: {
            firstName: owner.firstName ?? 'there',
            locationName: location.name,
            captainName,
            ...sessionEmailDetails(details),
            ...extra(owner, captainName),
          },
        });
      })
      .catch((err: unknown) =>
        this.logger.error(`Failed to send ${type} email: ${err instanceof Error ? err.message : String(err)}`),
      );
  }

  async createSession(
    {
      maxPlayers,
      setNumber,
      playersPerTeam,
      timeDuration,
      minsPerSet,
      startTime,
      winningDecider,
      rotationFormat,
    }: createSessionRequest,
    userId: string,
    sessionId: string,
  ) {

    if (sessionId === "" || sessionId === null || sessionId === undefined){
      throw new CustomHttpException(
        'Id is missing in route,  ',
        HttpStatus.BAD_REQUEST
      )
    }
    const session = await this.sessionRepository.findOne({ _id: sessionId });
    if (session === null) {
      throw new CustomHttpException(
        'Session does not exist',
        HttpStatus.NOT_FOUND,
      );
    }

    const isCaptain = await this.CaptainService.isCaptain(userId, sessionId);
    if (!isCaptain) {
      throw new CustomHttpException(
        'You are not a captain',
        HttpStatus.UNAUTHORIZED,
      );
    }

    this.assertStartsAfterLock(new Date(startTime));
    const maxNumber = sessionCap(playersPerTeam, maxPlayers, setNumber);

    const addedStopTime = new Date(
      new Date(startTime).getTime() + timeDuration * 60000,
    );

    const location = await this.locationRepository.findOne({ _id: session.location });
    if (!location) {
      throw new CustomHttpException('Location not found', HttpStatus.NOT_FOUND);
    }

    this.validateSessionWithinOperatingHours(location, new Date(startTime), addedStopTime);
    const paymentConfig = this.buildPaymentConfig(location, timeDuration);

    // At a monthly pitch the captain plays too, so they need a pass as well.
    const captainPass = paymentConfig.requiresPass
      ? await this.monthlyPassService.findCoveringPass(new Types.ObjectId(userId), location._id, new Date(startTime))
      : null;
    if (paymentConfig.requiresPass && !captainPass) {
      throw await this.passRequired(location._id, sessionId);
    }

    const newSession = await this.bookSlot(
      session,
      new Date(startTime),
      addedStopTime,
      {
        setNumber: setNumber ?? 0,
        playersPerTeam,
        minsPerSet,
        timeDuration,
        startTime,
        stopTime: addedStopTime,
        winningDecider,
        rotationFormat: rotationFormat ?? ROTATION_FORMAT.WINNER_STAYS,
        maxNumber,
        members: [userId],
        isFull: maxNumber <= 1,
        paymentRequired: paymentConfig.paymentRequired,
        paymentAmount: paymentConfig.paymentAmount,
        paymentMode: paymentConfig.paymentMode,
        paymentTarget: paymentConfig.paymentTarget,
        amountPaid: 0,
        amountReserved: 0,
        paymentStatus: paymentConfig.paymentRequired ? 'NOT_INITIATED' : 'COMPLETED',
        allPaymentsCompleted: !paymentConfig.paymentRequired,
        requiresPass: paymentConfig.requiresPass,
        ...(location.tier === LOCATION_TIER.PAID && location.pricingOption && { pricingOption: location.pricingOption }),
        passHolders: captainPass ? [{ userId: new Types.ObjectId(userId), passId: captainPass._id }] : [],
        passHolds: [],
      },
    );

    if (location.owner) {
      this.notificationService
        .send(NOTIFICATION_CHANNEL.PUSH, {
          type: NOTIFICATION_TYPE.SESSION_CONFIGURED,
          targetUserId: location.owner.toString(),
          title: 'Session Configured',
          body: `A session at ${location.name} has been configured and is ready`,
          payload: { sessionId, locationId: session.location.toString() },
        })
        .catch((err) => this.logger.error('Failed to send SESSION_CONFIGURED push', err));

      this.emailOwnerAboutSession(NOTIFICATION_TYPE.SESSION_CREATED, location, userId, {
        startTime: new Date(startTime),
        stopTime: addedStopTime,
        timeDuration,
        playersPerTeam,
        maxNumber,
        rotationFormat: rotationFormat ?? ROTATION_FORMAT.WINNER_STAYS,
        winningDecider,
        paymentRequired: paymentConfig.paymentRequired,
        paymentMode: paymentConfig.paymentMode,
        paymentAmount: paymentConfig.paymentAmount,
        paymentTarget: paymentConfig.paymentTarget,
        pricingOption: location.pricingOption,
      });
    }

    return newSession;
  }

  // `location` can be passed in when the caller already fetched it (e.g.
  // recheduleSession, which needs it for other checks too) to avoid a
  // redundant lookup; otherwise it's fetched here.
  // `allowDeputies`: the game-day jobs (broadcast, end) the captain's two
  // deputies share. Delete, cancel and reschedule stay captain-or-owner.
  private async verifyCaptainOrOwner(
    session: Session,
    userId: string,
    actionLabel: string,
    location?: Location | null,
    { allowDeputies = false }: { allowDeputies?: boolean } = {},
  ): Promise<void> {
    const isCaptain = session.captain?.toString() === userId;
    if (isCaptain || (allowDeputies && isSessionDeputy(session, userId))) return;
    const loc = location !== undefined ? location : await this.locationRepository.findOne({ _id: session.location });
    const isOwner = loc?.owner?.toString() === userId;
    if (!isOwner) {
      throw new CustomHttpException(
        allowDeputies
          ? `Only the captain, their deputies or the location owner can ${actionLabel} this session`
          : `Only the captain or location owner can ${actionLabel} this session`,
        HttpStatus.FORBIDDEN,
      );
    }
  }

  async notifySessionMembers(
    sessionId: string,
    userId: string,
    title: string,
    body: string,
  ): Promise<{ message: string }> {
    const session = await this.sessionRepository.findOne({ _id: sessionId });
    if (!session) throw new CustomHttpException('Session not found', HttpStatus.NOT_FOUND);

    await this.verifyCaptainOrOwner(session, userId, 'send a broadcast for', undefined, { allowDeputies: true });

    const cooldownKey = `broadcast-cooldown:${sessionId}`;
    if (await this.cacheService.get(cooldownKey)) {
      throw new CustomHttpException(
        'A broadcast was already sent for this session recently — please wait a few minutes before sending another',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const memberIds = session.members.map((m) => m.toString());
    await Promise.all(
      memberIds.map((targetUserId) =>
        this.notificationService
          .send(NOTIFICATION_CHANNEL.PUSH, {
            type: NOTIFICATION_TYPE.SESSION_BROADCAST,
            targetUserId,
            title,
            body,
            payload: { sessionId },
          })
          .catch((err) => this.logger.error(`Failed to send broadcast to ${targetUserId}`, err)),
      ),
    );

    await this.cacheService.set(cooldownKey, '1', 300); // 5 min TTL

    return { message: 'Broadcast sent to all session members' };
  }

  // ---- Check-in ("I'm here", Session Testing Fix 2) ----
  // Only checked-in players get a team. A player checks in themselves at the
  // pitch (within 300 m, from 30 min before kick-off until the end); the
  // captain or a deputy can tick or untick anyone in the session.

  async checkIn(sessionId: string, userId: string, coordinates: [number, number], now = new Date()) {
    const session = await this.openSessionForCheckIn(sessionId, now);
    if (!(session.members ?? []).map(String).includes(userId)) {
      throw new CustomHttpException('You are not a member of this session', HttpStatus.FORBIDDEN);
    }
    const location: Location | null = await this.locationRepository.findOne({ _id: session.location });
    const pitch = location?.location?.coordinates as [number, number] | undefined;
    // A pitch saved without a position ([0, 0]) can't be checked: allow it.
    if (pitch && (pitch[0] !== 0 || pitch[1] !== 0)) {
      const distance = Math.round(distanceMeters(coordinates, pitch));
      if (distance > CHECK_IN_RADIUS_M) {
        throw new CustomHttpException(`You need to be at the pitch to check in (you're ${distance} m away)`, HttpStatus.BAD_REQUEST, {
          code: 'TOO_FAR',
          distanceMeters: distance,
          radiusMeters: CHECK_IN_RADIUS_M,
        });
      }
    }
    return this.recordCheckIn(session, userId, userId, 'SELF', now);
  }

  async checkInFor(sessionId: string, leaderId: string, userId: string, now = new Date()) {
    const session = await this.openSessionForCheckIn(sessionId, now);
    await this.verifyCaptainOrOwner(session, leaderId, 'check players in for', undefined, { allowDeputies: true });
    if (!(session.members ?? []).map(String).includes(userId)) {
      throw new CustomHttpException('That player is not in this session', HttpStatus.BAD_REQUEST);
    }
    return this.recordCheckIn(session, userId, leaderId, 'CAPTAIN', now);
  }

  // Takes a check-in back. A player already in a team stays there (moving
  // players between teams is a separate action); they just stop counting
  // for teams not yet made and for the bench.
  async undoCheckIn(sessionId: string, leaderId: string, userId: string) {
    const session: Session | null = await this.sessionRepository.findOne({ _id: sessionId });
    if (!session) throw new CustomHttpException('Session not found', HttpStatus.NOT_FOUND);
    await this.verifyCaptainOrOwner(session, leaderId, 'check players in for', undefined, { allowDeputies: true });
    const updated: Session | null = await this.sessionRepository.findOneAndUpdate(
      { _id: session._id },
      { $pull: { checkIns: { userId: new Types.ObjectId(userId) } } },
    );
    await this.sessionPaymentService.publishSessionUpdate(sessionId, 'checked_in');
    return { message: 'Check-in removed', checkedIn: checkedInMembers(updated ?? session) };
  }

  private async openSessionForCheckIn(sessionId: string, now: Date): Promise<Session> {
    const session: Session | null = await this.sessionRepository.findOne({ _id: sessionId });
    if (!session) throw new CustomHttpException('Session not found', HttpStatus.NOT_FOUND);
    if (CLOSED_STATUSES.includes(session.status) || session.finished) {
      throw new CustomHttpException('Session is no longer open', HttpStatus.BAD_REQUEST);
    }
    if (!checkInOpen(session, now)) {
      throw new CustomHttpException('Check-in opens 30 minutes before kick-off', HttpStatus.BAD_REQUEST, { code: 'CHECK_IN_NOT_OPEN' });
    }
    return session;
  }

  // Adds the check-in once (a repeat is a no-op), tells open screens, then
  // makes the teams if it's time, or — when teams exist — turns a full
  // bench into the next team.
  private async recordCheckIn(session: Session, userId: string, by: string, method: 'SELF' | 'CAPTAIN', now: Date) {
    const sessionId = session._id.toString();
    const user = new Types.ObjectId(userId);
    const added: Session | null = await this.sessionRepository.findOneAndUpdate(
      { _id: session._id, members: user, 'checkIns.userId': { $ne: user } },
      { $push: { checkIns: { userId: user, at: now, by: new Types.ObjectId(by), method } } },
    );
    if (added) {
      await this.sessionPaymentService.publishSessionUpdate(sessionId, 'checked_in');
      const madeTeams = await this.makeTeamsIfDue(sessionId, now);
      if (!madeTeams) {
        try {
          const placed = await this.setsService.placeLateArrivals(sessionId, now);
          if (placed.created > 0) await this.sessionPaymentService.publishSessionUpdate(sessionId, 'team_added');
          else if (placed.joined > 0) await this.sessionPaymentService.publishSessionUpdate(sessionId, 'teams_changed');
        } catch (error: unknown) {
          this.logger.error(`Placing late arrivals for session ${sessionId} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    const fresh: Session | null = await this.sessionRepository.findOne({ _id: session._id });
    return {
      message: added ? 'Checked in' : 'Already checked in',
      checkedIn: checkedInMembers(fresh ?? session),
    };
  }

  async endSession(sessionId: string, userId: string) {
    const session: Session = await this.sessionRepository.findOne({
      _id: sessionId,
    });
    if (!session)
      throw new CustomHttpException('Session not found', HttpStatus.NOT_FOUND);

    await this.verifyCaptainOrOwner(session, userId, 'end', undefined, { allowDeputies: true });
    await this.markEnded(new Types.ObjectId(session._id.toString()));

    return { message: 'Session ended successfully', session };
  }

  // What the End button does — also used by the lifecycle job's close-out.
  // Only acts on a session that isn't closed yet. Returns false if it was.
  async markEnded(sessionId: Types.ObjectId): Promise<boolean> {
    const ended = await this.sessionRepository.markEndedIfOpen(sessionId);
    if (!ended) return false;
    await this.clearCurrentSessionPointers([sessionId]);
    return true;
  }

  // Cancels a still-open session and refunds every payment on it. Shared by
  // the Cancel button (after its permission checks) and the lifecycle job's
  // auto-cancel. `extra` narrows the conditional update (e.g. "still not
  // paid"), so a payment completing in the same instant wins. Returns null
  // if the session was already closed or no longer matched.
  async cancelAndRefund(
    sessionId: Types.ObjectId,
    reason: SESSION_CANCEL_REASON | null,
    extra: Record<string, unknown> = {},
  ) {
    const cancelled = await this.sessionRepository.cancelIfOpen(sessionId, reason, extra);
    if (!cancelled) return null;
    await this.availability.changed([cancelled.location]); // the slot is free again

    const id = sessionId.toString();
    const refunds = await this.sessionPaymentService.refundAllForSession(id);
    await this.clearCurrentSessionPointers([sessionId]);
    await this.sessionPaymentService.publishSessionUpdate(id, 'cancelled');

    if (!refunds.allInitiated) {
      const failedCount = refunds.results.filter((r) => !r.success).length;
      this.logger.error(
        `Session ${id} cancelled but ${failedCount}/${refunds.totalPaid} refund requests were rejected by Paystack — needs manual follow-up`,
      );
    }
    return { session: cancelled, refunds };
  }

  // user.currentSession is kept for the app's profile, but never trusted for
  // decisions (see findCurrentForUser). Clear any that point at these.
  async clearCurrentSessionPointers(sessionIds: Types.ObjectId[]): Promise<void> {
    if (sessionIds.length === 0) return;
    await this.userRepository.updateMany(
      { currentSession: { $in: sessionIds } },
      { $set: { currentSession: null } },
    );
  }

  async joinSession(userId: string, sessionId: string) {
    const session = await this.sessionRepository.findOne({ _id: sessionId });
    if (!session)
      throw new CustomHttpException('Session not found', HttpStatus.NOT_FOUND);

    if (!session.maxNumber || session.maxNumber <= 0) {
      throw new CustomHttpException(
        'Session has not been configured yet',
        HttpStatus.BAD_REQUEST,
      );
    }

    const exists = session.members.some((id) => id.equals(userId));

    if (exists)
      throw new CustomHttpException(
        'User already in this session',
        HttpStatus.CONFLICT,
      );

    const notJoinable = this.whyNotJoinable(session, new Date());
    if (notJoinable) throw notJoinable;

    if (session.isFull) {
      throw new CustomHttpException('Session is full', HttpStatus.BAD_REQUEST);
    }

    // At a monthly pitch the player needs a pass covering the session's start
    // (MP-5). The pass used is recorded on the session now and never
    // recomputed, so a later expiry or pricing change can't un-cover them.
    const userObjectId = new Types.ObjectId(userId);
    let pass: MonthlyPassRow | null = null;
    if (session.requiresPass) {
      pass = await this.monthlyPassService.findCoveringPass(userObjectId, new Types.ObjectId(session.location.toString()), new Date(session.startTime));
      if (!pass) throw await this.passRequired(session.location, sessionId);
    }

    // Add the player only if there's still room and they aren't in yet —
    // checked inside the update, so two players racing for the last spot
    // can't both get in (the earlier read above is just for clear errors).
    // Spots held for players buying a pass count as taken (their own doesn't).
    // Also only while still open and before kick-off, in the same write, so a
    // cancel or the kick-off landing in between can't let a player in.
    const joinedAt = new Date();
    const joined: Session | null = await this.sessionRepository.findOneAndUpdate(
      {
        _id: sessionId,
        ...sessionWhenFilter(SESSION_WHEN.UPCOMING, joinedAt),
        // Not locked yet (more than 20 min to kick-off), in the same write.
        startTime: { $gt: new Date(joinedAt.getTime() + LOCK_BEFORE_KICKOFF_MS) },
        isFull: { $ne: true },
        members: { $ne: userId },
        $expr: roomForExpr(userObjectId, joinedAt),
      },
      {
        $push: { members: userId, ...(pass && { passHolders: { userId: userObjectId, passId: pass._id } }) },
        $pull: { passHolds: { userId: userObjectId } },
      },
    );
    if (!joined) {
      const now: Session | null = await this.sessionRepository.findOne({ _id: sessionId });
      if (now?.members.some((id) => String(id) === String(userId))) {
        throw new CustomHttpException('User already in this session', HttpStatus.CONFLICT);
      }
      throw (now && this.whyNotJoinable(now, new Date())) ?? new CustomHttpException('Session is full', HttpStatus.BAD_REQUEST);
    }

    await this.userRepository.findOneAndUpdate(
      { _id: userId },
      { currentSession: sessionId },
    );
    await this.sessionPaymentService.publishSessionUpdate(sessionId, 'joined');

    // Only the join that took the last spot flips isFull, so "session full"
    // (open payment / make teams) runs exactly once.
    let updatedSession = joined;
    if (joined.members.length >= joined.maxNumber) {
      const filled: Session | null = await this.sessionRepository.findOneAndUpdate(
        { _id: sessionId, isFull: { $ne: true } },
        { $set: { isFull: true } },
      );
      if (filled) {
        updatedSession = filled;
        // Paid: the pot opens. Free: nothing yet — teams are made at
        // kick-off from the players who check in.
        if (filled.paymentRequired) await this.onSessionFull(filled);
      }
    }

    return {
      message: 'User successfully joined session',
      session: updatedSession,
    };
  }

  async leaveSession(userId: string, sessionId: string) {
    const session: Session = await this.sessionRepository.findOne({
      _id: sessionId,
    });
    if (!session)
      throw new CustomHttpException('Session not found', HttpStatus.NOT_FOUND);

    const user = await this.userRepository.findOne({ _id: userId });
    if (!user)
      throw new CustomHttpException('User not found', HttpStatus.NOT_FOUND);

    // A member who already paid can't just leave and let the owner keep the
    // money — a refund must at least be *requested* first (Paystack refunds
    // are asynchronous, so we can't wait for it to actually settle here —
    // see SessionPaymentService.refundPayment). Only relevant before the
    // session has been played; skip for free sessions or once it's finished
    // (that's not a "leave", that's just... it happened).
    const isPool = session.paymentMode === SESSION_PAYMENT_MODE.POOL;

    if (isPool && session.paymentRequired && !session.finished) {
      // Before the pot is full: their contributions are refunded. After:
      // they leave with no refund (see handlePoolMemberLeave).
      try {
        await this.sessionPaymentService.handlePoolMemberLeave(sessionId, userId);
      } catch (error: any) {
        this.logger.error(
          `Refund request failed while ${userId} tried to leave pool session ${sessionId}: ${error.message}`,
        );
        throw new CustomHttpException(
          'Could not start your refund, so you cannot leave yet. Please try again shortly.',
          HttpStatus.INTERNAL_SERVER_ERROR,
        );
      }
    } else if (session.paymentRequired && !session.finished) {
      let payment: any = null;
      try {
        payment = await this.sessionPaymentService.getUserSessionPayment(sessionId, userId);
      } catch {
        // No payment record for this user on this session — nothing to refund.
      }

      if (payment && payment.status === PaymentStatus.PAID) {
        try {
          await this.sessionPaymentService.refundPayment(payment._id.toString(), 'Player left session');
        } catch (error: any) {
          this.logger.error(
            `Refund request failed while ${userId} tried to leave session ${sessionId}: ${error.message}`,
          );
          throw new CustomHttpException(
            'Could not start your refund, so you cannot leave yet. Please try again shortly.',
            HttpStatus.INTERNAL_SERVER_ERROR,
          );
        }
      }
    }

    try {
      const [updatedSession] = await Promise.all([
        this.sessionRepository.findOneAndUpdate(
          { _id: sessionId },
          {
            // A pass is never refunded for leaving a session (MP-6); the
            // player just stops being one of its pass holders.
            $pull: {
              members: userId,
              passHolders: { userId: new Types.ObjectId(userId) },
              passHolds: { userId: new Types.ObjectId(userId) },
            },
            $set: { isFull: false },
          },
        ),
        this.userRepository.findOneAndUpdate({ _id: userId }, { currentSession: null }),
      ]);

      if (isPool && session.paymentRequired) {
        // Also sends the session update.
        await this.sessionPaymentService.publishPoolUpdate(sessionId, 'member_left');
      } else {
        await this.sessionPaymentService.publishSessionUpdate(sessionId, 'member_left');
      }

      return {
        message: 'User successfully left session',
        session: updatedSession,
      };
    } catch (error) {
      throw new CustomHttpException(
        'Failed to leave session',
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  async viewSessionMembers(sessionId: string) {
    try {
      const session = await this.sessionRepository
        .findRaw()
        .find({
          _id: sessionId,
        })
        .populate('members', 'firstName lastName nickname');

      if (session === null) {
        throw new CustomHttpException(
          'Session not found',
          HttpStatus.NOT_FOUND,
        );
      }

      // if (!session.members || session.members.length === 0) {
      //   throw new CustomHttpException(
      //     'No members have joined yet',
      //     HttpStatus.NOT_FOUND,
      //   );
      // }

      // const nicknames = session.members.map((member) => member.nickname);
      return session;
    } catch (error: any) {
      console.log(error.message);
    }
  }

  // The player's current or next session, worked out from the sessions
  // themselves (never stale, and right when they're in several).
  async getMyCurrentSession(userId: string) {
    const current = await this.sessionRepository.findCurrentForUser(new Types.ObjectId(userId), new Date());
    if (!current) return null;
    return this.viewSession(current._id.toString());
  }

  async viewSession(sessionId: string) {
    const session = await this.sessionRepository
      .findRaw()
      .findOne({ _id: sessionId })
      .populate({ path: 'members', select: PUBLIC_USER_FIELDS })
      .populate('location')
      .lean() as any;

    if (!session) {
      throw new CustomHttpException('Session does not exist', HttpStatus.NOT_FOUND);
    }

    if (session.paymentRequired && session.members?.length) {
      const paymentMap = await this.sessionPaymentService.getSessionMemberPaymentMap(sessionId);
      session.members = session.members.map((member: any) => ({
        ...member,
        paymentStatus: paymentMap.get(member._id.toString()) ?? 'PENDING',
      }));
    }

    return withSessionState(session, new Date());
  }

  async getSessionsByLocationAndDate(locationId: string, date: string, when: SESSION_WHEN = SESSION_WHEN.UPCOMING) {
    // `date` is a Lagos calendar day: 00:00–24:00 Lagos time, not UTC.
    const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    const key = ymd ? date : lagosDateKey(new Date(date));
    const [y, m, d] = key.split('-').map(Number);
    const start = lagosMidnight(y, m, d);
    const end = new Date(lagosMidnight(y, m, d + 1).getTime() - 1);
    const now = new Date();

    // The day's range and the `when` window both bound startTime, so they're
    // combined with $and rather than one overwriting the other.
    const sessions = await this.sessionRepository
      .findRaw()
      .find({
        $and: [
          { location: new Types.ObjectId(locationId), startTime: { $gte: start, $lte: end } },
          sessionWhenFilter(when, now),
        ],
      })
      .populate('captain', PUBLIC_USER_FIELDS)
      .populate('members', PUBLIC_USER_FIELDS)
      .populate('location')
      .sort({ startTime: 1 })
      .lean<Session[]>();

    return sessions.map((session) => withSessionState(session, now));
  }

  async viewAllSessions(page: number = 1, limit: number = 6, when: SESSION_WHEN = SESSION_WHEN.UPCOMING) {
    const pageNum = Number(page) || 1;
    const limitNum = Number(limit) || 6;
    const skip = (pageNum - 1) * limitNum;
    const now = new Date();
    const filter = sessionWhenFilter(when, now);

    const [sessions, total] = await Promise.all([
      this.sessionRepository
        .findRaw()
        .find(filter)
        .populate('captain', PUBLIC_USER_FIELDS)
        .populate('members', PUBLIC_USER_FIELDS)
        .populate('location')
        .skip(skip)
        .limit(limitNum)
        .sort({ createdAt: -1 })
        .lean<Session[]>(),
      this.sessionRepository.findRaw().countDocuments(filter),
    ]);

    return {
      sessions: sessions.map((session) => withSessionState(session, now)),
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    };
  }

  async deleteSession(sessionId: string, userId: string) {
    const session: Session = await this.sessionRepository.findOne({
      _id: sessionId,
    });
    if (!session)
      throw new CustomHttpException('Session not found', HttpStatus.NOT_FOUND);

    await this.verifyCaptainOrOwner(session, userId, 'delete');

    if (session.paymentRequired) {
      const hasUnresolvedPayments = await this.sessionPaymentService.hasUnresolvedPayments(sessionId);
      if (hasUnresolvedPayments) {
        throw new CustomHttpException(
          'This session has paid members whose refunds have not cleared yet — cancel it first (if not already) and wait for refunds to settle before deleting',
          HttpStatus.BAD_REQUEST,
        );
      }
    }

    const updateQuery: UpdateQuery<User> = {
      $set: { currentSession: null, isCaptain: false },
    };

    await this.userRepository.updateMany(
      { _id: { $in: session.members } },
      updateQuery,
    );

    await this.sessionRepository.delete(session._id);
    await this.availability.changed([session.location]);

    return { message: 'Session deleted successfully' };
  }

  // Cancels a session and requests a refund for every member who paid.
  // Captain/owner only, same guard pattern as end/delete/reschedule.
  //
  // Paystack refunds are asynchronous (can take up to 10 business days to
  // settle), so this can only ever report that refunds were *requested*,
  // not completed. The session stays CANCELLED — SessionPaymentService
  // flips it to REFUNDED on its own once every payment's refund.processed
  // webhook has actually arrived (see maybeCompleteSessionRefund there).
  // A request that Paystack itself rejects immediately (bad reference,
  // already refunded, etc.) shows up in refunds.results and needs manual
  // follow-up — it will not be retried automatically.
  async cancelSession(sessionId: string, userId: string) {
    const session: Session = await this.sessionRepository.findOne({
      _id: sessionId,
    });
    if (!session)
      throw new CustomHttpException('Session not found', HttpStatus.NOT_FOUND);

    await this.verifyCaptainOrOwner(session, userId, 'cancel');

    if (session.status === SESSION_STATUS.CANCELLED || session.status === SESSION_STATUS.REFUNDED) {
      throw new CustomHttpException('Session is already cancelled', HttpStatus.BAD_REQUEST);
    }

    if (session.status === SESSION_STATUS.COMPLETED || session.finished) {
      throw new CustomHttpException('Cannot cancel a completed session', HttpStatus.BAD_REQUEST);
    }

    const result = await this.cancelAndRefund(new Types.ObjectId(session._id.toString()), null);
    if (!result) {
      throw new CustomHttpException('Session is already cancelled', HttpStatus.BAD_REQUEST);
    }
    const { session: updatedSession, refunds: refundSummary } = result;

    return {
      message:
        refundSummary.totalPaid === 0
          ? 'Session cancelled'
          : refundSummary.allInitiated
            ? 'Session cancelled — refunds have been requested and will settle over the next few days'
            : 'Session cancelled — some refund requests failed and need manual follow-up',
      session: updatedSession,
      refunds: refundSummary,
    };
  }

  private notifyOwnerRescheduled(
    before: Session,
    after: Session,
    startTime: Date,
    stopTime: Date,
    location: Location,
    rescheduledById: string,
  ): void {
    const previous = before.startTime && before.stopTime ? sessionWhen(before.startTime, before.stopTime) : null;
    const now = sessionWhen(startTime, stopTime);

    this.notificationService
      .send(NOTIFICATION_CHANNEL.PUSH, {
        type: NOTIFICATION_TYPE.SESSION_RESCHEDULED,
        targetUserId: location.owner.toString(),
        title: 'Session Rescheduled',
        body: `A session at ${location.name} moved to ${now.date}, ${now.time}`,
        payload: { sessionId: after._id.toString(), locationId: location._id.toString() },
      })
      .catch((err) => this.logger.error('Failed to send SESSION_RESCHEDULED push', err));

    const captainId = (after.captain ?? before.captain)?.toString() ?? rescheduledById;
    this.emailOwnerAboutSession(
      NOTIFICATION_TYPE.SESSION_RESCHEDULED,
      location,
      captainId,
      {
        startTime,
        stopTime,
        timeDuration: after.timeDuration,
        playersPerTeam: after.playersPerTeam,
        maxNumber: after.maxNumber,
        rotationFormat: after.rotationFormat,
        winningDecider: after.winningDecider,
        paymentRequired: after.paymentRequired,
        paymentMode: after.paymentMode,
        paymentAmount: after.paymentAmount,
        paymentTarget: after.paymentTarget,
        pricingOption: location.pricingOption,
      },
      (owner, captainName) => ({
        previousDate: previous?.date ?? '',
        previousTime: previous?.time ?? '',
        rescheduledBy: owner._id.toString() === rescheduledById ? 'you' : captainName || 'the captain',
      }),
    );
  }

  async recheduleSession(
    sessionId: string,
    startTime: Date,
    timeDuration: number,
    userId: string,
  ) {
    const session = await this.sessionRepository.findOne({ _id: sessionId });
    if (!session) {
      throw new CustomHttpException('Session not found', HttpStatus.NOT_FOUND);
    }

    const addedStopTime = new Date(
      new Date(startTime).getTime() + timeDuration * 60000,
    );

    const location = await this.locationRepository.findOne({ _id: session.location });
    if (!location) {
      throw new CustomHttpException('Location not found', HttpStatus.NOT_FOUND);
    }

    await this.verifyCaptainOrOwner(session, userId, 'reschedule', location);
    this.assertStartsAfterLock(new Date(startTime));

    this.validateSessionWithinOperatingHours(location, new Date(startTime), addedStopTime);
    const paymentConfig = this.buildPaymentConfig(location, timeDuration);

    // Once payment has opened (or anyone has money in the pot), the payment
    // terms are frozen: changing the price, or flipping a legacy
    // PER_PERSON session to POOL, under existing payment rows would leave
    // players paying against terms that no longer match.
    const paymentsStarted =
      ['PENDING', 'COMPLETED'].includes(session.paymentStatus) ||
      (session.amountPaid ?? 0) + (session.amountReserved ?? 0) > 0;

    const currentMode = session.paymentMode ?? SESSION_PAYMENT_MODE.PER_PERSON;
    const termsChanged =
      paymentConfig.paymentMode !== currentMode ||
      (paymentConfig.paymentTarget ?? 0) !== (session.paymentTarget ?? 0) ||
      (paymentConfig.paymentAmount ?? 0) !== (session.paymentAmount ?? 0);

    if (paymentsStarted && termsChanged) {
      throw new CustomHttpException(
        'Payment has already started for this session — keep the same duration, or cancel it and create a new one',
        HttpStatus.CONFLICT,
      );
    }

    const paymentFields = paymentsStarted
      ? {}
      : {
          paymentRequired: paymentConfig.paymentRequired,
          paymentAmount: paymentConfig.paymentAmount,
          paymentMode: paymentConfig.paymentMode,
          paymentTarget: paymentConfig.paymentTarget,
          paymentStatus: paymentConfig.paymentRequired ? 'NOT_INITIATED' : 'COMPLETED',
          allPaymentsCompleted: !paymentConfig.paymentRequired,
        };

    const updatedSession = await this.bookSlot(session, new Date(startTime), addedStopTime, {
      startTime,
      timeDuration,
      stopTime: addedStopTime,
      ...paymentFields,
    });

    if (location.owner && updatedSession) {
      try {
        this.notifyOwnerRescheduled(session, updatedSession, new Date(startTime), addedStopTime, location, userId);
      } catch (err: unknown) {
        // Telling the owner must never fail the reschedule itself.
        this.logger.error(`Failed to notify owner of reschedule: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return {
      message: 'Session rescheduled successfully',
      session: updatedSession,
    };
  }

  async isCaptain(userId: string, sessionId: string): Promise<boolean> {
    try {
      const session: Session = await this.sessionRepository.findOne({
        _id: new Types.ObjectId(sessionId),
      });

      if (!session) {
        return false;
      }
      const sessionCaptainId = session.captain?.toString();

      if (sessionCaptainId === userId) {
        return true;
      }
      return false;
    } catch (error: any) {
      console.error('Error checking captain status:', error);
      throw new CustomHttpException(
        'Error checking captain status: ' + (error?.message || error),
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  // Teams are made at kick-off from the players who checked in (Session
  // Testing, Fix 2), by the lifecycle job, a check-in or a payment landing
  // after kick-off — whichever comes first once everything is ready. Tells
  // open screens. Never throws: it must not fail the check-in or payment
  // that called it.
  async makeTeamsIfDue(sessionId: string, now = new Date()): Promise<boolean> {
    try {
      const made = await this.setsService.makeTeamsIfDue(sessionId, now);
      if (!made) return false;
      await this.sessionPaymentService.publishSessionUpdate(sessionId, 'teams_ready');
      return true;
    } catch (error: unknown) {
      this.logger.error(`Making teams for session ${sessionId} failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  // Joining closed 20 min before kick-off with enough players for two teams
  // (the lifecycle job checks that first). A paid session opens its pot as if
  // it had filled up. Teams wait for kick-off and check-in, paid or free.
  async onSessionLocked(sessionId: Types.ObjectId) {
    const session: Session | null = await this.sessionRepository.findOne({ _id: sessionId });
    if (session?.paymentRequired) await this.onSessionFull(session);
  }

  async onSessionFull(session: Session) {
    const isPool = session.paymentMode === SESSION_PAYMENT_MODE.POOL;
    if (isPool ? !(session.paymentTarget > 0) : !(session.paymentAmount > 0)) return;

    const location = await this.locationRepository.findOne({ _id: session.location });
    if (!location || !location.owner) {
      throw new CustomHttpException('Location owner not found', HttpStatus.BAD_REQUEST);
    }

    if (location.tier !== LOCATION_TIER.PAID) {
      // The pitch went free after this session was booked: nothing to pay.
      // Its teams come at kick-off like any free session's.
      await this.sessionRepository.findOneAndUpdate(
        { _id: session._id },
        { paymentRequired: false, paymentStatus: 'COMPLETED', allPaymentsCompleted: true },
      );
      return;
    }

    const paymentDeadline = new Date();
    paymentDeadline.setHours(paymentDeadline.getHours() + 24);

    if (isPool) {
      // Open the pot. No rows are pre-created — each contribution creates
      // its own at checkout. Only from NOT_INITIATED, so a session that
      // fills up again after someone leaves can't reset a funded pot.
      const opened = await this.sessionRepository.findOneAndUpdate(
        { _id: session._id, paymentStatus: 'NOT_INITIATED' },
        { paymentStatus: 'PENDING', paymentDeadline, allPaymentsCompleted: false },
      );
      if (opened) {
        await this.sessionPaymentService.publishPoolUpdate(session._id.toString(), 'pool_opened');
      }
      return;
    }

    // PER_PERSON: only sessions created before pooling (monthly sessions no
    // longer bill — they need passes instead). Billed at the session's own
    // price, never the pitch's current settings.
    const memberIds = session.members.map((m) => new Types.ObjectId(m));

    await Promise.all([
      this.sessionPaymentService.initializeSessionPayments(
        session._id,
        new Types.ObjectId(session.location.toString()),
        new Types.ObjectId(location.owner.toString()),
        memberIds,
        session.paymentAmount,
        paymentDeadline,
        session.pricingOption,
      ),
      this.sessionRepository.findOneAndUpdate(
        { _id: session._id },
        { paymentStatus: 'PENDING', paymentDeadline, allPaymentsCompleted: false },
      ),
    ]);
    await this.sessionPaymentService.publishSessionUpdate(session._id.toString(), 'billing_opened');
  }
}
