import { Injectable, HttpStatus } from '@nestjs/common';
import { SetRepository } from './sets.repository';
import { SessionRepository } from '../sessions/sessions.repository';
import { CustomHttpException } from '@app/common';
import { Set, Session } from '@app/common';
import { Types } from 'mongoose';
import { isLocked } from '../sessions/session-window';
import { MIN_TEAMS, planTeams } from './team-plan';

@Injectable()
export class SetsService {
  constructor(
    private readonly setRepository: SetRepository,
    private readonly sessionRepository: SessionRepository,
  ) {}

  // Called by the controller — same as createSet but first verifies the
  // caller is actually a member of the session. This is exposed as a
  // user-facing "retry" action for when auto-allocation (triggered from
  // maybeCompleteSessionPayments once everyone's paid) is slow or fails,
  // so it needs its own guard beyond just JwtAuthGuard.
  async createSetForMember(sessionId: string, userId: string) {
    const session = await this.sessionRepository.findOne({ _id: sessionId });
    if (!session) {
      throw new CustomHttpException('Session not found', HttpStatus.NOT_FOUND);
    }

    const isMember = (session.members || []).map(String).includes(userId);
    if (!isMember) {
      throw new CustomHttpException('You are not a member of this session', HttpStatus.FORBIDDEN);
    }

    // Same rule as the automatic path: a paid session gets its teams only
    // once it's paid. Both payment paths (pot full, or every member paid)
    // set paymentStatus COMPLETED before they make teams.
    if (session.paymentRequired && session.paymentStatus !== 'COMPLETED') {
      throw new CustomHttpException('Teams are made once the session is fully paid', HttpStatus.PAYMENT_REQUIRED);
    }

    return this.createSet(sessionId);
  }

  async createSet(sessionId: string) {
    try {
      const session: Session = await this.sessionRepository.findOne({ _id: sessionId });
      if (!session) {
        throw new CustomHttpException(
          'Session not found',
          HttpStatus.NOT_FOUND,
        );
      }

      const count = await this.setRepository.findRaw().countDocuments({ session: new Types.ObjectId(sessionId) });

      if (count > 0) {
        throw new CustomHttpException('Set already created', HttpStatus.BAD_REQUEST);
      }

      if (!session.setNumber || session.setNumber <= 0) {
        throw new CustomHttpException(
          'Session has no setNumber configured',
          HttpStatus.BAD_REQUEST,
        );
      }

      // Full, or locked (joining closed 20 min before kick-off): teams are
      // made from whoever is in.
      if (!session.isFull && !isLocked(session, new Date())) {
        throw new CustomHttpException(
          'Session is not full yet',
          HttpStatus.BAD_REQUEST,
        );
      }

      const plan = planTeams((session.members || []).map(String), {
        full: session.isFull,
        playersPerTeam: session.playersPerTeam,
        setNumber: session.setNumber,
      });
      if (!session.isFull && plan.teams.length < MIN_TEAMS) {
        throw new CustomHttpException(
          `At least ${MIN_TEAMS * session.playersPerTeam} players are needed to make ${MIN_TEAMS} teams`,
          HttpStatus.BAD_REQUEST,
          { code: 'NOT_ENOUGH_PLAYERS' },
        );
      }

      const setData = plan.teams.map((players, index) => ({
        _id: new Types.ObjectId(),
        session: new Types.ObjectId(sessionId),
        name: `Team ${index + 1}`,
        players, // ids; the schema stores them as ObjectIds
      }));

      await this.setRepository.insertMany(setData);

      const updatedSets = await this.setRepository.findAndPopulate(
        { session: new Types.ObjectId(sessionId) },
        ['players'],
      );

      return {
        message: 'Sets created successfully',
        sets: updatedSets,
        // Players not in a team: subs.
        bench: plan.bench,
      };
    } catch (error: any) {
      console.error('Error creating sets:', error);
      if (error instanceof CustomHttpException) {
        throw error;
      }
      throw new CustomHttpException(
        error.message,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  async viewAllSets() {
    return this.setRepository.findAndPopulate({}, ['players']);
  }

  async viewSetForSession(sessionId: string) {
    return this.setRepository.findAndPopulate({ session: new Types.ObjectId(sessionId) }, [
      'players',
    ]);
  }

  async viewSingleSet(setId: string) {
    const set = await this.setRepository.findAndPopulate({ _id: setId }, [
      'players',
    ]);

    if (!set) {
      throw new CustomHttpException('Set not found', HttpStatus.NOT_FOUND);
    }

    return set;
  }
}
