import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import {
  Club,
  CLUB_MAX_PLAYERS,
  ClubStatus,
  CustomHttpException,
  MATCH_STATUS,
  newJoinCode,
  PITCH_CITY,
  PUBLIC_USER_FIELDS,
  Team,
  Tournament,
  TournamentMatch,
  TournamentStatus,
  TournamentTeamStatus,
} from '@app/common';
import { TournamentMatchRepository } from 'src/tournaments/fixtures/tournament-match.repository';
import { TeamRepository } from 'src/tournaments/teams.repository';
import { TournamentRepository } from 'src/tournaments/tournaments.repository';
import { UserRepository } from 'src/users/users.repository';
import { NotificationOutboxService } from 'src/notifications/notification-outbox.service';
import { NOTIFICATION_TYPE } from 'src/notifications/notification.types';
import { ClubRepository } from './clubs.repository';
import { CreateClubDto, UpdateClubDto } from './dto/club.dto';

const bad = (message: string, code?: string) => new CustomHttpException(message, HttpStatus.BAD_REQUEST, code ? { code } : undefined);
const conflict = (message: string, code: string) => new CustomHttpException(message, HttpStatus.CONFLICT, { code });
const forbidden = (message: string, code: string) => new CustomHttpException(message, HttpStatus.FORBIDDEN, { code });
const notFound = () => new CustomHttpException('Team not found', HttpStatus.NOT_FOUND);
const oid = (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw bad('Invalid id');
  return new Types.ObjectId(id);
};
const isDuplicateInviteCode = (error: unknown) => {
  const e = error as { code?: number; keyPattern?: Record<string, unknown> };
  return e?.code === 11000 && 'inviteCode' in (e.keyPattern ?? {});
};

interface PublicPlayer {
  _id: Types.ObjectId;
  firstName?: string;
  lastName?: string;
  nickname?: string;
  avatar?: string;
  position?: string;
}

export interface ClubPlayerView {
  _id: string;
  firstName?: string;
  lastName?: string;
  nickname?: string;
  avatar?: string;
  position?: string;
  isCaptain: boolean;
}

// A tournament the club is entered in right now (active entry).
export interface ClubTournamentView {
  tournamentId: string;
  name: string;
  status: TournamentStatus;
  entryId: string;
  entryStatus: TournamentTeamStatus;
}

// A tournament squad a removed player is still in (the captain removes them
// there with PATCH /tournaments/:id/entries/:entryId/squad).
export interface SquadPlace {
  tournamentId: string;
  name: string;
  entryId: string;
}

// A squad the player couldn't leave, and why: on a locked team sheet of a
// match not yet over, or the squad would drop below the players on the pitch.
export interface KeptSquadPlace extends SquadPlace {
  reason: 'ON_A_TEAM_SHEET' | 'SQUAD_TOO_SMALL';
}

export interface ClubView {
  _id: string;
  name: string;
  logo: string;
  colour: string;
  city: PITCH_CITY;
  description: string;
  captainId: string;
  isCaptain: boolean;
  isPlayer: boolean;
  playerCount: number;
  maxPlayers: number;
  players: ClubPlayerView[];
  // Players only (the captain shares it as /teams/join/:code).
  inviteCode?: string;
  tournaments: ClubTournamentView[];
}

// What an invite link shows before joining. Signed out: no people.
export interface ClubInvitePreview {
  _id: string;
  name: string;
  logo: string;
  colour: string;
  city: PITCH_CITY;
  playerCount: number;
  full: boolean;
  captain?: { firstName?: string; lastName?: string; nickname?: string; avatar?: string };
  alreadyIn?: boolean;
}

// Teams that live on across tournaments (`Club` in code, "team" in the app).
// The captain creates it, shares the invite code, edits it, hands over the
// captaincy and archives it. Entering tournaments is in src/tournaments.
// Tournaments whose squads can still change (entry until the last match).
const RUNNING: TournamentStatus[] = [
  TournamentStatus.OPEN,
  TournamentStatus.AWAITING_DECISION,
  TournamentStatus.TEAMS_LOCKED,
  TournamentStatus.SCHEDULED,
  TournamentStatus.LIVE,
];

@Injectable()
export class ClubsService {
  private readonly logger = new Logger(ClubsService.name);

  constructor(
    private readonly clubs: ClubRepository,
    private readonly entries: TeamRepository,
    private readonly tournaments: TournamentRepository,
    private readonly users: UserRepository,
    private readonly outbox: NotificationOutboxService,
    private readonly matches: TournamentMatchRepository,
    @InjectConnection() private readonly connection: Connection,
  ) {}

  async create(userId: string, dto: CreateClubDto): Promise<ClubView> {
    const captain = oid(userId);
    for (let attempt = 0; ; attempt++) {
      try {
        const club = await this.clubs.create({
          name: dto.name.trim(),
          city: dto.city,
          logo: dto.logo ?? '',
          colour: dto.colour ?? '',
          description: dto.description?.trim() ?? '',
          captain,
          players: [captain],
          inviteCode: newJoinCode(),
          status: ClubStatus.ACTIVE,
        });
        return this.view(club._id.toString(), userId);
      } catch (error) {
        if (isDuplicateInviteCode(error) && attempt < 3) continue;
        throw error;
      }
    }
  }

  async mine(userId: string): Promise<ClubView[]> {
    const clubs = await this.clubs.findActiveForPlayer(oid(userId));
    return Promise.all(clubs.map((club) => this.view(club._id.toString(), userId)));
  }

  // Signed-in users only: it lists players.
  async view(clubId: string, userId: string): Promise<ClubView> {
    const id = oid(clubId);
    const me = oid(userId);
    const club = await this.clubs
      .findRaw()
      .findOne({ _id: id, status: ClubStatus.ACTIVE })
      .populate('players', PUBLIC_USER_FIELDS)
      .lean<Omit<Club, 'players'> & { players: PublicPlayer[] }>()
      .exec();
    if (!club) throw notFound();
    const isPlayer = club.players.some((p) => p._id.equals(me));
    return {
      _id: club._id.toString(),
      name: club.name,
      logo: club.logo,
      colour: club.colour,
      city: club.city,
      description: club.description,
      captainId: club.captain.toString(),
      isCaptain: club.captain.equals(me),
      isPlayer,
      playerCount: club.players.length,
      maxPlayers: CLUB_MAX_PLAYERS,
      players: club.players.map((p) => ({
        _id: p._id.toString(),
        firstName: p.firstName,
        lastName: p.lastName,
        nickname: p.nickname,
        avatar: p.avatar,
        position: p.position,
        isCaptain: club.captain.equals(p._id),
      })),
      ...(isPlayer && { inviteCode: club.inviteCode }),
      tournaments: await this.currentTournaments(id),
    };
  }

  async update(clubId: string, userId: string, dto: UpdateClubDto): Promise<ClubView> {
    const set: Partial<Pick<Club, 'name' | 'city' | 'logo' | 'colour' | 'description'>> = {
      ...(dto.name !== undefined && { name: dto.name.trim() }),
      ...(dto.city !== undefined && { city: dto.city }),
      ...(dto.logo !== undefined && { logo: dto.logo }),
      ...(dto.colour !== undefined && { colour: dto.colour }),
      ...(dto.description !== undefined && { description: dto.description.trim() }),
    };
    await this.asCaptain(clubId, userId, (id, captain) => this.clubs.updateByCaptain(id, captain, { $set: set }));
    return this.view(clubId, userId);
  }

  // Works signed out (the link opens a preview first).
  async invitePreview(code: string, userId?: string): Promise<ClubInvitePreview> {
    const club = await this.clubs.findActiveByCode(code.trim().toUpperCase());
    if (!club) throw notFound();
    const preview: ClubInvitePreview = {
      _id: club._id.toString(),
      name: club.name,
      logo: club.logo,
      colour: club.colour,
      city: club.city,
      playerCount: club.players.length,
      full: club.players.length >= CLUB_MAX_PLAYERS,
    };
    if (!userId) return preview;
    const captain = await this.users.findOne({ _id: club.captain });
    return {
      ...preview,
      captain: captain
        ? { firstName: captain.firstName, lastName: captain.lastName, nickname: captain.nickname, avatar: captain.avatar }
        : undefined,
      alreadyIn: club.players.some((p) => p.equals(oid(userId))),
    };
  }

  async join(userId: string, code: string): Promise<ClubView> {
    const club = await this.clubs.findActiveByCode(code.trim().toUpperCase());
    if (!club) throw notFound();
    const me = oid(userId);
    if (club.players.some((p) => p.equals(me))) return this.view(club._id.toString(), userId);
    if (!(await this.clubs.addPlayer(club._id, me))) {
      // Joined meanwhile (another tap) → fine; otherwise it's full.
      const now = await this.clubs.findById(club._id);
      if (!now?.players.some((p) => p.equals(me))) {
        throw conflict(`${club.name} is full (${CLUB_MAX_PLAYERS} players)`, 'TEAM_FULL');
      }
    } else {
      await this.suggestForSquads(club, me);
    }
    return this.view(club._id.toString(), userId);
  }

  // A player leaves, or the captain removes them. They also leave the club's
  // squads in running tournaments, where the squad rules allow (as
  // PATCH …/squad): `leftSquads` and `stillInSquads` (with why) say which.
  // Their tournament stats stay (marked as having left the team).
  async removePlayer(
    clubId: string,
    actorId: string,
    playerId: string,
  ): Promise<{ removed: true; leftSquads: SquadPlace[]; stillInSquads: KeptSquadPlace[] }> {
    const id = oid(clubId);
    const actor = oid(actorId);
    const player = oid(playerId);
    const club = await this.clubs.findById(id);
    if (!club || club.status !== ClubStatus.ACTIVE) throw notFound();
    if (!actor.equals(player) && !club.captain.equals(actor)) {
      throw forbidden('Only the captain can remove other players', 'CAPTAIN_ONLY');
    }
    if (club.captain.equals(player)) {
      throw bad("The captain can't leave: hand the captaincy to another player first", 'CAPTAIN_CANNOT_LEAVE');
    }
    if (!(await this.clubs.removePlayer(id, player))) throw new CustomHttpException('Player not found', HttpStatus.NOT_FOUND);
    return { removed: true, ...(await this.leaveSquads(id, player)) };
  }

  // Three reads whatever the number of squads (entries; then their
  // tournaments and any locked sheet with the player, in parallel), then one
  // guarded update per squad, in parallel. Each update re-checks the minimum
  // on the database, so a squad changing meanwhile can't go below it.
  private async leaveSquads(clubId: Types.ObjectId, player: Types.ObjectId): Promise<{ leftSquads: SquadPlace[]; stillInSquads: KeptSquadPlace[] }> {
    const entries = await this.entries
      .findRaw()
      .find({ club: clubId, active: true, players: player })
      .select('_id tournamentId')
      .lean<Array<{ _id: Types.ObjectId; tournamentId: Types.ObjectId }>>()
      .exec();
    if (!entries.length) return { leftSquads: [], stillInSquads: [] };
    const entryIds = entries.map((e) => e._id);
    const onSheet = (side: 'teamOne' | 'teamTwo') => ({
      [side]: { $in: entryIds },
      [`lineups.${side}.lockedAt`]: { $exists: true },
      $or: [{ [`lineups.${side}.starters`]: player }, { [`lineups.${side}.subs`]: player }],
    });
    const [tournaments, sheets] = await Promise.all([
      this.tournaments
        .findRaw()
        .find({ _id: { $in: entries.map((e) => e.tournamentId) }, status: { $in: RUNNING } })
        .select('_id name status playersPerSide entry.closesAt')
        .lean<Array<Pick<Tournament, '_id' | 'name' | 'status' | 'playersPerSide' | 'entry'>>>()
        .exec(),
      this.matches
        .findRaw()
        .find({ tournament: { $in: entries.map((e) => e.tournamentId) }, status: { $ne: MATCH_STATUS.FINISHED }, $or: [onSheet('teamOne'), onSheet('teamTwo')] })
        .select('teamOne teamTwo lineups.teamOne.starters lineups.teamOne.subs lineups.teamOne.lockedAt lineups.teamTwo.starters lineups.teamTwo.subs lineups.teamTwo.lockedAt')
        .lean<TournamentMatch[]>()
        .exec(),
    ]);
    const locked = new Set(
      sheets.flatMap((m) =>
        (['teamOne', 'teamTwo'] as const)
          .filter((side) => m.lineups?.[side]?.lockedAt && [...(m.lineups[side]!.starters ?? []), ...(m.lineups[side]!.subs ?? [])].some((p) => p.equals(player)))
          .map((side) => String(m[side])),
      ),
    );
    const byId = new Map(tournaments.map((t) => [t._id.toString(), t]));
    const now = new Date();
    const results = await Promise.all(
      entries.map(async (e): Promise<SquadPlace | KeptSquadPlace | null> => {
        const t = byId.get(e.tournamentId.toString());
        if (!t) return null; // over: the squad stays as it played
        const place: SquadPlace = { tournamentId: t._id.toString(), name: t.name, entryId: e._id.toString() };
        if (locked.has(e._id.toString())) return { ...place, reason: 'ON_A_TEAM_SHEET' };
        const entriesOpen = t.status === TournamentStatus.OPEN && new Date(t.entry.closesAt) > now;
        if (!(await this.entries.removePlayer(e._id, player, entriesOpen ? undefined : t.playersPerSide))) return { ...place, reason: 'SQUAD_TOO_SMALL' };
        if (entriesOpen) await this.entries.markFormingIfShort(e._id);
        return place;
      }),
    );
    const done = results.filter((r): r is SquadPlace | KeptSquadPlace => r !== null);
    return {
      leftSquads: done.filter((r) => !('reason' in r)),
      stillInSquads: done.filter((r): r is KeptSquadPlace => 'reason' in r),
    };
  }

  // The new captain also becomes captain of the club's active entries, and
  // joins their squads, so the entry rules (withdraw, squad, team sheets)
  // follow the captaincy.
  async handOver(clubId: string, actorId: string, toId: string): Promise<ClubView> {
    const id = oid(clubId);
    const from = oid(actorId);
    const to = oid(toId);
    if (from.equals(to)) throw bad("You're already the captain");
    const club = await this.clubs.findById(id);
    if (!club || club.status !== ClubStatus.ACTIVE) throw notFound();
    if (!club.captain.equals(from)) throw forbidden('Only the captain can hand over the captaincy', 'CAPTAIN_ONLY');
    if (!club.players.some((p) => p.equals(to))) throw bad('The new captain must be one of the players', 'NOT_A_PLAYER');

    await this.connection.transaction(async (tx) => {
      if (!(await this.clubs.handOver(id, from, to, tx))) {
        throw conflict('The team changed meanwhile, try again', 'TEAM_CHANGED');
      }
      await this.entries.findRaw().updateMany({ club: id, active: true }, { $set: { captain: to } }, { session: tx }).exec();
      // A captain runs the entry from its squad (team sheets, squad edits), so
      // they join every squad they're not in yet. If one can't take them, the
      // whole handover is refused.
      const notInSquad = await this.entries
        .findRaw()
        .find({ club: id, active: true, players: { $ne: to } })
        .select('_id tournamentId')
        .session(tx)
        .lean<Array<{ _id: Types.ObjectId; tournamentId: Types.ObjectId }>>()
        .exec();
      for (const entry of notInSquad) {
        let added: Team | null;
        try {
          added = await this.entries.addPlayer(entry._id, to, tx);
        } catch (error) {
          if ((error as { code?: number })?.code !== 11000) throw error;
          const name = await this.tournamentName(entry.tournamentId);
          throw conflict(`The new captain is already in another team in ${name}`, 'CAPTAIN_IN_OTHER_ENTRY');
        }
        if (!added) {
          const name = await this.tournamentName(entry.tournamentId);
          throw conflict(`The ${name} squad is full (${CLUB_MAX_PLAYERS} players): remove someone from it first`, 'SQUAD_FULL');
        }
      }
    });
    return this.view(clubId, actorId);
  }

  async resetInvite(clubId: string, userId: string): Promise<{ inviteCode: string }> {
    for (let attempt = 0; ; attempt++) {
      try {
        const club = await this.asCaptain(clubId, userId, (id, captain) =>
          this.clubs.updateByCaptain(id, captain, { $set: { inviteCode: newJoinCode() } }),
        );
        return { inviteCode: club.inviteCode };
      } catch (error) {
        if (isDuplicateInviteCode(error) && attempt < 3) continue;
        throw error;
      }
    }
  }

  // Refused while the club is entered in a tournament (withdraw first).
  async archive(clubId: string, userId: string): Promise<{ archived: true }> {
    const id = oid(clubId);
    if (await this.entries.findRaw().exists({ club: id, active: true }).exec()) {
      throw conflict('This team is entered in a tournament. Withdraw it first.', 'TEAM_IN_TOURNAMENT');
    }
    await this.asCaptain(clubId, userId, (cid, captain) =>
      this.clubs.updateByCaptain(cid, captain, { $set: { status: ClubStatus.ARCHIVED } }),
    );
    return { archived: true };
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────
  // Someone joined a team that's in a running tournament: its captain is
  // asked once per tournament whether to add them to the squad (the captain
  // decides; joining a team never puts anyone in a squad). Never fails the join.
  private async suggestForSquads(club: Club, player: Types.ObjectId): Promise<void> {
    try {
      const entries = await this.entries
        .findRaw()
        .find({ club: club._id, active: true, players: { $ne: player } })
        .select('_id tournamentId captain')
        .lean<Array<{ _id: Types.ObjectId; tournamentId: Types.ObjectId; captain: Types.ObjectId }>>()
        .exec();
      if (!entries.length) return;
      const tournaments = await this.tournaments
        .findRaw()
        .find({ _id: { $in: entries.map((e) => e.tournamentId) }, status: { $in: RUNNING } })
        .select('_id name')
        .lean<Array<Pick<Tournament, '_id' | 'name'>>>()
        .exec();
      if (!tournaments.length) return;
      const joiner = await this.users.findOne({ _id: player });
      const name = joiner?.nickname || [joiner?.firstName, joiner?.lastName].filter(Boolean).join(' ') || 'A new player';
      const byId = new Map(tournaments.map((t) => [t._id.toString(), t]));
      await this.outbox.enqueueMany(
        entries.flatMap((e) => {
          const t = byId.get(e.tournamentId.toString());
          if (!t) return [];
          return [
            {
              params: {
                type: NOTIFICATION_TYPE.TOURNAMENT_ENTRY_UPDATE,
                targetUserId: e.captain.toString(),
                title: `${name} joined ${club.name}`,
                body: `Add them to your ${t.name} squad?`,
                payload: { tournamentId: t._id.toString(), entryId: e._id.toString(), teamId: club._id.toString(), userId: player.toString() },
              },
              options: { dedupeKey: `squad-suggest:${e._id}:${player}` },
            },
          ];
        }),
      );
    } catch (error) {
      this.logger.error(`Squad suggestion for ${club._id} failed: ${(error as Error).message}`);
    }
  }

  // Runs a captain-only write; tells apart "no such team" from "not captain".
  private async asCaptain(
    clubId: string,
    userId: string,
    write: (id: Types.ObjectId, captain: Types.ObjectId) => Promise<Club | null>,
  ): Promise<Club> {
    const id = oid(clubId);
    const captain = oid(userId);
    const updated = await write(id, captain);
    if (updated) return updated;
    const club = await this.clubs.findById(id);
    if (!club || club.status !== ClubStatus.ACTIVE) throw notFound();
    throw forbidden('Only the captain can do this', 'CAPTAIN_ONLY');
  }

  private async tournamentName(tournamentId: Types.ObjectId): Promise<string> {
    const t = await this.tournaments.findRaw().findById(tournamentId).select('name').lean<Pick<Tournament, 'name'>>().exec();
    return t?.name ?? 'the tournament';
  }

  private async currentTournaments(clubId: Types.ObjectId): Promise<ClubTournamentView[]> {
    const entries = await this.entries
      .findRaw()
      .find({ club: clubId, active: true })
      .select('_id tournamentId status')
      .lean<Array<{ _id: Types.ObjectId; tournamentId: Types.ObjectId; status: TournamentTeamStatus }>>()
      .exec();
    if (!entries.length) return [];
    const tournaments = await this.tournaments
      .findRaw()
      .find({ _id: { $in: entries.map((e) => e.tournamentId) } })
      .select('_id name status')
      .lean<Array<Pick<Tournament, '_id' | 'name' | 'status'>>>()
      .exec();
    const byId = new Map(tournaments.map((t) => [t._id.toString(), t]));
    return entries.flatMap((e) => {
      const t = byId.get(e.tournamentId.toString());
      return t
        ? [{ tournamentId: t._id.toString(), name: t.name, status: t.status, entryId: e._id.toString(), entryStatus: e.status }]
        : [];
    });
  }
}
