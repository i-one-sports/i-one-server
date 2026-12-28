import { Injectable, HttpStatus } from '@nestjs/common';
import { SetRepository } from './sets.repository';
import { SessionRepository } from '../sessions/sessions.repository';
import { CustomHttpException, ROTATION_FORMAT, SESSION_STATUS } from '@app/common';
import { Set, Session } from '@app/common';
import { Types } from 'mongoose';
import { isLocked } from '../sessions/session-window';
import { isSessionDeputy } from '../sessions/session-roles';
import { MIN_TEAMS, planTeams } from './team-plan';

const CLOSED = [SESSION_STATUS.CANCELLED, SESSION_STATUS.REFUNDED, SESSION_STATUS.COMPLETED];
const isDuplicateKey = (error: unknown) => (error as { code?: number } | null)?.code === 11000;

// Members who checked in, in the order they did. Before anyone has checked
// in (or on an app without check-in) everyone who joined counts, in join
// order, so those sessions still get teams.
export function teamPlayers(session: Pick<Session, 'members' | 'checkIns'>): string[] {
  const members = (session.members ?? []).map(String);
  const checkedIn = checkedInMembers(session);
  return checkedIn.length > 0 ? checkedIn : members;
}

export function checkedInMembers(session: Pick<Session, 'members' | 'checkIns'>): string[] {
  const members = (session.members ?? []).map(String);
  const seen: string[] = [];
  for (const c of session.checkIns ?? []) {
    const id = String(c.userId);
    if (members.includes(id) && !seen.includes(id)) seen.push(id);
  }
  return seen;
}

@Injectable()
export class SetsService {
  constructor(
    private readonly setRepository: SetRepository,
    private readonly sessionRepository: SessionRepository,
  ) {}

  // "Make teams" from the app (also its retry when automatic teams are
  // slow). Before kick-off only the captain or a deputy can make them, and
  // not before the lock (20 min before), so everyone at the pitch has had
  // the chance to check in; from kick-off any member can.
  async createSetForMember(sessionId: string, userId: string, now = new Date()) {
    const session: Session | null = await this.sessionRepository.findOne({ _id: sessionId });
    if (!session) {
      throw new CustomHttpException('Session not found', HttpStatus.NOT_FOUND);
    }

    const isMember = (session.members || []).map(String).includes(userId);
    if (!isMember) {
      throw new CustomHttpException('You are not a member of this session', HttpStatus.FORBIDDEN);
    }

    const beforeKickOff = !session.startTime || now < new Date(session.startTime);
    const leads = String(session.captain) === userId || isSessionDeputy(session, userId);
    if (beforeKickOff && !leads) {
      throw new CustomHttpException('Only the captain or a deputy can make teams before kick-off', HttpStatus.FORBIDDEN);
    }

    // A paid session gets its teams only once the pot is full (or every
    // member has paid, for older per-person sessions).
    if (session.paymentRequired && session.paymentStatus !== 'COMPLETED') {
      throw new CustomHttpException('Teams are made once the session is fully paid', HttpStatus.PAYMENT_REQUIRED);
    }

    return this.createSet(sessionId, now);
  }

  // Makes the teams from the checked-in players (see teamPlayers), from the
  // lock onwards. Refuses if teams exist; if two callers race, the unique
  // (session, name) index makes the second fail the same way.
  async createSet(sessionId: string, now = new Date()) {
    const session: Session | null = await this.sessionRepository.findOne({ _id: sessionId });
    if (!session) {
      throw new CustomHttpException('Session not found', HttpStatus.NOT_FOUND);
    }

    const count = await this.setRepository.findRaw().countDocuments({ session: new Types.ObjectId(sessionId) });
    if (count > 0) {
      throw new CustomHttpException('Set already created', HttpStatus.BAD_REQUEST);
    }

    if (!(session.playersPerTeam > 0) && !(session.setNumber > 0)) {
      throw new CustomHttpException('Session has no team size configured', HttpStatus.BAD_REQUEST);
    }

    if (!isLocked(session, now)) {
      throw new CustomHttpException('Teams are made from 20 minutes before kick-off', HttpStatus.BAD_REQUEST, {
        code: 'TEAMS_NOT_YET',
      });
    }

    const plan = planTeams(teamPlayers(session), { playersPerTeam: session.playersPerTeam, setNumber: session.setNumber });
    if (plan.teams.length < MIN_TEAMS) {
      throw new CustomHttpException(
        `At least ${MIN_TEAMS * session.playersPerTeam} checked-in players are needed to make ${MIN_TEAMS} teams`,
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

    try {
      await this.setRepository.insertMany(setData);
    } catch (error: unknown) {
      if (isDuplicateKey(error)) throw new CustomHttpException('Set already created', HttpStatus.BAD_REQUEST);
      throw error;
    }

    const updatedSets = await this.setRepository.findAndPopulate({ session: new Types.ObjectId(sessionId) }, ['players']);
    return {
      message: 'Sets created successfully',
      sets: updatedSets,
      // Checked-in players not in a team: subs.
      bench: plan.bench,
    };
  }

  // The automatic path: makes the teams if it's time — kick-off has come,
  // the session is still on, it's paid (or free), it has no teams yet and
  // enough checked-in players for two. Returns null when it isn't time, so
  // callers (the kick-off job, a check-in, a payment) can call it freely.
  async makeTeamsIfDue(sessionId: string, now = new Date()) {
    const session: Session | null = await this.sessionRepository.findOne({ _id: sessionId });
    if (!session || !session.startTime) return null;
    if (CLOSED.includes(session.status) || session.finished) return null;
    if (now < new Date(session.startTime)) return null;
    if (session.stopTime && now >= new Date(session.stopTime)) return null;
    if (session.paymentRequired && session.paymentStatus !== 'COMPLETED') return null;

    const plan = planTeams(teamPlayers(session), { playersPerTeam: session.playersPerTeam, setNumber: session.setNumber });
    if (plan.teams.length < MIN_TEAMS) return null;

    try {
      return await this.createSet(sessionId, now);
    } catch (error: unknown) {
      if (error instanceof CustomHttpException && error.getStatus() === HttpStatus.BAD_REQUEST) return null;
      throw error;
    }
  }

  // A late check-in once teams exist goes to the bench. When the bench has a
  // full team's worth, they become the next team, at the back of the queue
  // (winner-stays only: a round-robin fixture list is fixed at the start, so
  // there late arrivals stay subs). Returns the new team, or null.
  async addTeamFromBench(sessionId: string, now = new Date()) {
    const session: Session | null = await this.sessionRepository.findOne({ _id: sessionId });
    if (!session || CLOSED.includes(session.status) || session.finished) return null;
    if (session.stopTime && now >= new Date(session.stopTime)) return null;
    if (session.rotationFormat === ROTATION_FORMAT.ROUND_ROBIN) return null;
    if (!(session.playersPerTeam > 0)) return null;

    const sid = new Types.ObjectId(sessionId);
    const teams = await this.setRepository.findRaw().find({ session: sid }).select('players').lean<Array<Pick<Set, 'players'>>>();
    if (teams.length === 0) return null;
    const inTeam = teams.flatMap((t) => (t.players ?? []).map(String));
    const bench = checkedInMembers(session).filter((id) => !inTeam.includes(id));
    if (bench.length < session.playersPerTeam) return null;

    try {
      return await this.setRepository.create({
        session: sid,
        name: `Team ${teams.length + 1}`,
        players: bench.slice(0, session.playersPerTeam),
      } as unknown as Omit<Set, '_id'>);
    } catch (error: unknown) {
      if (isDuplicateKey(error)) return null; // another check-in made it at the same moment
      throw error;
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
