import { HttpStatus, Injectable } from '@nestjs/common';
import { Types } from 'mongoose';
import {
  Club,
  ClubStatus,
  CustomHttpException,
  PUBLIC_USER_FIELDS,
  Tournament,
  TournamentEntryRequest,
  TournamentEntryRequestStatus,
  TournamentStatus,
} from '@app/common';
import { ClubRepository } from 'src/clubs/clubs.repository';
import { UserRepository } from 'src/users/users.repository';
import { NOTIFICATION_TYPE } from 'src/notifications/notification.types';
import { TeamRepository } from '../teams.repository';
import { TournamentRepository } from '../tournaments.repository';
import { TournamentAnnouncer } from '../tournament-announcer';
import { TournamentEntryRequestRepository } from './tournament-entry-request.repository';

const HOUR = 60 * 60 * 1000;
const bad = (message: string, code: string) => new CustomHttpException(message, HttpStatus.BAD_REQUEST, { code });
const conflict = (message: string, code: string) => new CustomHttpException(message, HttpStatus.CONFLICT, { code });
const forbidden = (message: string, code: string) => new CustomHttpException(message, HttpStatus.FORBIDDEN, { code });
const notFound = (what: string) => new CustomHttpException(`${what} not found`, HttpStatus.NOT_FOUND);
const oid = (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw new CustomHttpException('Invalid id', HttpStatus.BAD_REQUEST);
  return new Types.ObjectId(id);
};

interface PublicPlayer {
  _id: Types.ObjectId;
  firstName?: string;
  lastName?: string;
  nickname?: string;
  avatar?: string;
}

export interface EntryRequestView {
  _id: string;
  tournamentId: string;
  tournamentName: string;
  teamId: string;
  teamName: string;
  askedBy: Array<{ _id: string; firstName?: string; lastName?: string; nickname?: string; avatar?: string }>;
  note: string;
  status: TournamentEntryRequestStatus;
  createdAt?: Date;
}

const nameOf = (p?: { firstName?: string; lastName?: string; nickname?: string }) =>
  p?.nickname || [p?.firstName, p?.lastName].filter(Boolean).join(' ') || 'A player';

// Only a team's captain can enter it in a tournament. Its other players ask
// the captain here; the captain enters the team (POST …/entries, which
// closes the request) or says "not this time".
@Injectable()
export class TournamentEntryRequestsService {
  constructor(
    private readonly requests: TournamentEntryRequestRepository,
    private readonly tournaments: TournamentRepository,
    private readonly clubs: ClubRepository,
    private readonly entries: TeamRepository,
    private readonly users: UserRepository,
    private readonly announcer: TournamentAnnouncer,
  ) {}

  async ask(tournamentId: string, userId: string, clubId: string, note?: string): Promise<EntryRequestView> {
    const t = await this.openTournament(tournamentId);
    const me = oid(userId);
    const club = await this.activeClub(clubId);
    if (club.captain.equals(me)) throw bad("You're the captain: enter the team yourself", 'CAPTAIN_CAN_ENTER');
    if (!club.players.some((p) => p.equals(me))) throw forbidden('Only players in this team can ask its captain', 'NOT_A_PLAYER');
    if (await this.entries.findRaw().exists({ tournamentId: t._id, club: club._id, active: true }).exec()) {
      throw conflict(`${club.name} is already in this tournament`, 'TEAM_ALREADY_ENTERED');
    }

    let request: TournamentEntryRequest;
    try {
      request = await this.requests.ask(t._id, club._id, me, note?.trim() ?? '');
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      request = await this.requests.ask(t._id, club._id, me, note?.trim() ?? ''); // lost the race to open it: join it
    }

    // At most one notification per request per hour, however many ask.
    const askers = await this.publicPlayers(request.askedBy);
    const others = askers.length - 1;
    const who = `${nameOf(askers.find((a) => a._id.equals(me)))}${others > 0 ? ` and ${others} other${others > 1 ? 's' : ''}` : ''}`;
    await this.announcer.announce(t, [
      {
        to: club.captain,
        type: NOTIFICATION_TYPE.TOURNAMENT_ENTRY_REQUEST,
        title: `${who} want${others > 0 ? '' : 's'} ${club.name} in ${t.name}`,
        body: 'Only you can enter the team. Pick the squad, or tap "Not this time".',
        key: `tournament-entry-request:${request._id}:${Math.floor(Date.now() / HOUR)}`,
        payload: { requestId: request._id.toString(), teamId: club._id.toString() },
        email: {
          decision: `Your players want ${club.name} in`,
          reasonLine: `${who} asked you to enter ${club.name} in ${t.name}.${request.note ? ` "${request.note}"` : ''}`,
          nextLine: 'Open the tournament in i-One to enter your team and pick the squad, or tap "Not this time".',
        },
      },
    ]);
    return this.view(request, t, club, askers);
  }

  // Captain: open requests, for tournaments still taking entries.
  async listForClub(clubId: string, userId: string): Promise<EntryRequestView[]> {
    const club = await this.activeClub(clubId);
    if (!club.captain.equals(oid(userId))) throw forbidden('Only the team captain can see its requests', 'CAPTAIN_ONLY');
    const open = await this.requests.findOpenForClub(club._id);
    if (!open.length) return [];
    const now = new Date();
    const tournaments = await this.tournaments
      .findRaw()
      .find({ _id: { $in: open.map((r) => r.tournamentId) }, status: TournamentStatus.OPEN, 'entry.closesAt': { $gt: now } })
      .lean<Tournament[]>()
      .exec();
    const byId = new Map(tournaments.map((t) => [t._id.toString(), t]));
    const live = open.filter((r) => byId.has(r.tournamentId.toString()));
    const players = await this.publicPlayers(live.flatMap((r) => r.askedBy));
    return live.map((r) =>
      this.view(r, byId.get(r.tournamentId.toString())!, club, r.askedBy.flatMap((id) => players.filter((p) => p._id.equals(id)))),
    );
  }

  async decline(tournamentId: string, requestId: string, userId: string): Promise<EntryRequestView> {
    const request = await this.requests.findRaw().findById(oid(requestId)).lean<TournamentEntryRequest>().exec();
    if (!request || !request.tournamentId.equals(oid(tournamentId))) throw notFound('Request');
    const club = await this.clubs.findById(request.club);
    if (!club || !club.captain.equals(oid(userId))) throw forbidden('Only the team captain can answer this request', 'CAPTAIN_ONLY');
    const closed = await this.requests.close(request._id, TournamentEntryRequestStatus.DECLINED);
    if (!closed) throw conflict('This request was already answered', 'REQUEST_CLOSED');

    const t = (await this.tournaments.findRaw().findById(request.tournamentId).lean<Tournament>().exec())!;
    await this.announcer.announce(
      t,
      closed.askedBy.map((to) => ({
        to,
        type: NOTIFICATION_TYPE.TOURNAMENT_ENTRY_REQUEST_DECLINED,
        title: `${club.name} won't enter ${t.name}`,
        body: 'Your captain said not this time.',
        key: `tournament-entry-request-declined:${closed._id}:${to}`,
        payload: { requestId: closed._id.toString(), teamId: club._id.toString() },
        email: {
          decision: 'Not this time',
          reasonLine: `Your captain decided not to enter ${club.name} in ${t.name}.`,
          nextLine: 'You can ask again later, or join another team for this tournament.',
        },
      })),
    );
    return this.view(closed, t, club, await this.publicPlayers(closed.askedBy));
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────
  private async openTournament(id: string): Promise<Tournament> {
    const t = await this.tournaments.findRaw().findById(oid(id)).lean<Tournament>().exec();
    if (!t || t.status === TournamentStatus.DRAFT || t.status === TournamentStatus.PENDING_PITCH_APPROVAL) throw notFound('Tournament');
    if (t.status !== TournamentStatus.OPEN || new Date(t.entry.closesAt) <= new Date()) {
      throw bad('Entries for this tournament are closed', 'ENTRIES_CLOSED');
    }
    return t;
  }

  private async activeClub(id: string): Promise<Club> {
    const club = await this.clubs.findById(oid(id));
    if (!club || club.status !== ClubStatus.ACTIVE) throw notFound('Team');
    return club;
  }

  private publicPlayers(ids: Types.ObjectId[]): Promise<PublicPlayer[]> {
    if (!ids.length) return Promise.resolve([]);
    return this.users.findRaw().find({ _id: { $in: ids } }).select(PUBLIC_USER_FIELDS).lean<PublicPlayer[]>().exec();
  }

  private view(r: TournamentEntryRequest, t: Tournament, club: Club, askers: PublicPlayer[]): EntryRequestView {
    return {
      _id: r._id.toString(),
      tournamentId: t._id.toString(),
      tournamentName: t.name,
      teamId: club._id.toString(),
      teamName: club.name,
      askedBy: askers.map((p) => ({ _id: p._id.toString(), firstName: p.firstName, lastName: p.lastName, nickname: p.nickname, avatar: p.avatar })),
      note: r.note,
      status: r.status,
      createdAt: r.createdAt,
    };
  }
}
