import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import {
  CustomHttpException,
  PaymentMethod,
  PaymentType,
  PUBLIC_USER_FIELDS,
  Team,
  Tournament,
  TournamentFeeMode,
  TournamentStatus,
  TournamentTeamStatus,
  ClubStatus,
  CLUB_MAX_PLAYERS,
  newJoinCode,
} from '@app/common';
import { PaymentOrchestrator } from 'src/billing/payments/payment.orchestrator';
import { PaymentOutcome } from 'src/billing/payments/payment.types';
import { TransactionRepository } from 'src/billing/repositories/transaction.repository';
import { ClubRepository } from 'src/clubs/clubs.repository';
import { NOTIFICATION_TYPE } from 'src/notifications/notification.types';
import { TournamentAnnouncer } from './tournament-announcer';
import { UserRepository } from 'src/users/users.repository';
import { TournamentEntryRequestRepository } from './entry-requests/tournament-entry-request.repository';
import { TeamRepository } from './teams.repository';
import { TournamentRepository } from './tournaments.repository';
import { TournamentStateService } from './tournament-state.service';
import { TournamentEntriesService } from './tournament-entries.service';
import { TournamentEntryHandler } from './tournament-entry.handler';
import { TeamSummary, toTeamSummary } from './tournament-snapshot';
import { TournamentLineupsService } from './lineups/tournament-lineups.service';

const S = TournamentStatus;

const bad = (message: string, code?: string) => new CustomHttpException(message, HttpStatus.BAD_REQUEST, code ? { code } : undefined);
const conflict = (message: string, code: string) => new CustomHttpException(message, HttpStatus.CONFLICT, { code });
const notFound = (what: string) => new CustomHttpException(`${what} not found`, HttpStatus.NOT_FOUND);
const oid = (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw bad('Invalid id');
  return new Types.ObjectId(id);
};

// Which unique index a duplicate-key error came from.
const duplicateOn = (error: unknown): string | null => {
  const e = error as { code?: number; keyPattern?: Record<string, unknown> };
  return e?.code === 11000 ? Object.keys(e.keyPattern ?? {}).join(',') : null;
};

const forbidden = (message: string, code: string) => new CustomHttpException(message, HttpStatus.FORBIDDEN, { code });
// From entry until the last match (not before approval, not once it's over).
const SQUAD_EDIT_STATUSES: TournamentStatus[] = [
  TournamentStatus.OPEN,
  TournamentStatus.AWAITING_DECISION,
  TournamentStatus.TEAMS_LOCKED,
  TournamentStatus.SCHEDULED,
  TournamentStatus.LIVE,
];
const uniqueIds = (ids: string[]): Types.ObjectId[] => [...new Set(ids)].map(oid);

const alreadyInTeam = () => conflict("You're already in a team in this tournament", 'ALREADY_IN_TEAM');

export interface MyTeamView extends TeamSummary {
  code: string;
  isCaptain: boolean;
  left: number; // kobo of the fee still to pay (not counting checkouts in progress)
  inProgress: number; // kobo in card checkouts right now
  squad: Array<{ _id: string; firstName?: string; lastName?: string; nickname?: string; avatar?: string; position?: string; isCaptain: boolean; paid: number }>;
}

// Registering, joining and paying for a team. A captain registers a team
// (taking one of the tournament's spots) and shares its code; teammates join
// with it (up to the squad size; a player is in one team per tournament).
// Any teammate pays any part of the entry fee until it's covered; the team
// is READY once paid and it has at least `playersPerSide` players.
@Injectable()
export class TournamentTeamsService {
  private readonly logger = new Logger(TournamentTeamsService.name);

  constructor(
    private readonly tournaments: TournamentRepository,
    private readonly teams: TeamRepository,
    private readonly clubs: ClubRepository,
    private readonly requests: TournamentEntryRequestRepository,
    private readonly users: UserRepository,
    private readonly announcer: TournamentAnnouncer,
    private readonly state: TournamentStateService,
    private readonly entries: TournamentEntriesService,
    private readonly orchestrator: PaymentOrchestrator,
    private readonly entryHandler: TournamentEntryHandler,
    private readonly transactions: TransactionRepository,
    private readonly lineups: TournamentLineupsService,
    @InjectConnection() private readonly connection: Connection,
  ) {}

  // ─── Team membership ─────────────────────────────────────────────────────
  async register(tournamentId: string, userId: string, name: string): Promise<MyTeamView> {
    const t = await this.openTournament(tournamentId);
    const captain = oid(userId);
    for (let attempt = 0; ; attempt++) {
      try {
        const team = await this.connection.transaction(async (tx) => {
          // Old apps register a team inside the tournament: it also becomes
          // a club (a team that lives on), with this entry as its first.
          const [club] = await this.clubs.findRaw().create(
            [
              {
                _id: new Types.ObjectId(),
                name: name.trim(),
                city: t.city,
                captain,
                players: [captain],
                inviteCode: newJoinCode(),
                status: ClubStatus.ACTIVE,
              },
            ],
            { session: tx },
          );
          const [created] = await this.teams.findRaw().create(
            [
              {
                _id: new Types.ObjectId(), // AbstractDocument ids aren't generated by Mongoose
                name: name.trim(),
                players: [captain],
                captain,
                code: newJoinCode(),
                tournamentId: t._id,
                club: club._id,
                status: TournamentTeamStatus.FORMING,
                active: true,
                minPlayers: t.playersPerSide,
                maxPlayers: CLUB_MAX_PLAYERS,
                pool: { target: t.entry.mode === TournamentFeeMode.PER_TEAM ? t.entry.amount : 0, paid: 0, reserved: 0 },
              },
            ],
            { session: tx },
          );
          if (!(await this.tournaments.claimSlot(t._id, created._id as Types.ObjectId, new Date(), tx))) {
            throw conflict('Every spot in this tournament is taken', 'TOURNAMENT_FULL');
          }
          return created;
        });
        await this.teams.markReadyIfComplete(team._id as Types.ObjectId); // free entry, 1-a-side
        await this.state.publish(t._id, 'registration.updated');
        return this.mine(tournamentId, userId);
      } catch (error) {
        const on = duplicateOn(error);
        if (on?.includes('players')) throw alreadyInTeam();
        if ((on === 'code' || on === 'inviteCode') && attempt < 3) continue; // code collision: new code
        throw error;
      }
    }
  }

  async join(tournamentId: string, userId: string, code: string): Promise<MyTeamView> {
    const t = await this.openTournament(tournamentId);
    const team = await this.teams.findByCode(code.trim().toUpperCase());
    if (!team || !team.tournamentId.equals(t._id) || !team.active) throw notFound('Team');
    const player = oid(userId);
    if (team.players.some((p) => p.equals(player))) return this.mine(tournamentId, userId);

    let joined: Team | null;
    try {
      joined = await this.teams.addPlayer(team._id as Types.ObjectId, player);
    } catch (error) {
      if (duplicateOn(error)?.includes('players')) throw alreadyInTeam();
      throw error;
    }
    if (!joined) throw conflict(`${team.name} is full (${CLUB_MAX_PLAYERS} players)`, 'TEAM_FULL');
    // Joining by an entry code (old apps) also joins its club. The club caps
    // at the same 30 as a squad, so this only no-ops when already in.
    if (team.club) await this.clubs.addPlayer(team.club, player);
    await this.teams.markReadyIfComplete(joined._id as Types.ObjectId);
    await this.state.publish(t._id, 'registration.updated');
    return this.mine(tournamentId, userId);
  }

  // ─── Entering with a club (captain only) ─────────────────────────────────
  // The club's captain enters it with a squad picked from its players (the
  // captain included, at least playersPerSide, at most a team's 30 players).
  // Takes one of the spots.
  async enter(tournamentId: string, userId: string, clubId: string, playerIds: string[]): Promise<MyTeamView> {
    const t = await this.openTournament(tournamentId);
    const me = oid(userId);
    const club = await this.clubs.findById(oid(clubId));
    if (!club || club.status !== ClubStatus.ACTIVE) throw notFound('Team');
    if (!club.captain.equals(me)) throw forbidden('Only the team captain can enter the team', 'CAPTAIN_ONLY');

    const squad = uniqueIds(playerIds);
    if (!squad.some((p) => p.equals(me))) throw bad('The squad must include you, the captain', 'CAPTAIN_NOT_IN_SQUAD');
    if (squad.some((p) => !club.players.some((c) => c.equals(p)))) throw bad('Everyone in the squad must be a player in the team', 'NOT_A_PLAYER');
    if (squad.length < t.playersPerSide) {
      throw bad(`Pick at least ${t.playersPerSide} players (the players on the pitch). Subs can be added any time.`, 'SQUAD_TOO_SMALL');
    }
    if (await this.teams.findRaw().exists({ tournamentId: t._id, club: club._id, active: true }).exec()) {
      throw conflict(`${club.name} is already in this tournament`, 'TEAM_ALREADY_ENTERED');
    }
    await this.assertFreeForTournament(t._id, squad);

    for (let attempt = 0; ; attempt++) {
      try {
        const team = await this.connection.transaction(async (tx) => {
          const [created] = await this.teams.findRaw().create(
            [
              {
                _id: new Types.ObjectId(),
                name: club.name,
                logo: club.logo,
                players: squad,
                captain: me,
                code: newJoinCode(),
                tournamentId: t._id,
                club: club._id,
                status: TournamentTeamStatus.FORMING,
                active: true,
                minPlayers: t.playersPerSide,
                maxPlayers: CLUB_MAX_PLAYERS,
                pool: { target: t.entry.mode === TournamentFeeMode.PER_TEAM ? t.entry.amount : 0, paid: 0, reserved: 0 },
              },
            ],
            { session: tx },
          );
          if (!(await this.tournaments.claimSlot(t._id, created._id as Types.ObjectId, new Date(), tx))) {
            throw conflict('Every spot in this tournament is taken', 'TOURNAMENT_FULL');
          }
          return created;
        });
        await this.teams.markReadyIfComplete(team._id as Types.ObjectId);
        await this.requests.closeOnEntry(t._id, club._id);
        await this.state.publish(t._id, 'registration.updated');
        return this.mine(tournamentId, userId);
      } catch (error) {
        const on = duplicateOn(error);
        if (on?.includes('players')) {
          await this.assertFreeForTournament(t._id, squad); // names who, if still taken
          throw conflict('Someone in the squad is already in another team in this tournament', 'PLAYER_IN_OTHER_ENTRY');
        }
        if (on?.includes('club')) throw conflict(`${club.name} is already in this tournament`, 'TEAM_ALREADY_ENTERED');
        if (on === 'code' && attempt < 3) continue;
        throw error;
      }
    }
  }

  // The captain changes the squad while the tournament runs (from entry to the
  // last match): `add` from the team's players, `remove` anyone but the
  // captain. Whatever a removed player paid stays in the pool.
  // While entries are open a squad can be short (READY ↔ FORMING follows it);
  // once they've closed it never drops below playersPerSide and the entry's
  // status never changes, so a playing team is never "not ready".
  async editSquad(tournamentId: string, entryId: string, userId: string, add: string[], remove: string[]): Promise<MyTeamView> {
    const { t, entriesOpen } = await this.squadTournament(tournamentId);
    const team = await this.activeTeam(t, entryId);
    const me = oid(userId);
    if (!team.captain.equals(me)) throw forbidden('Only the team captain can change the squad', 'CAPTAIN_ONLY');
    const adding = uniqueIds(add).filter((p) => !team.players.some((x) => x.equals(p)));
    const removing = uniqueIds(remove).filter((p) => team.players.some((x) => x.equals(p)));
    if (removing.some((p) => p.equals(team.captain))) throw bad("The captain can't leave the squad — withdraw the team instead", 'CAPTAIN_CANNOT_LEAVE');
    if (adding.length) {
      const club = team.club ? await this.clubs.findById(team.club) : null;
      if (!club || adding.some((p) => !club.players.some((c) => c.equals(p)))) {
        throw bad('Everyone in the squad must be a player in the team', 'NOT_A_PLAYER');
      }
      await this.assertFreeForTournament(t._id, adding);
    }
    if (!entriesOpen && team.players.length + adding.length - removing.length < t.playersPerSide) throw this.squadTooSmall(t);
    await this.assertNotOnSheet(t, team, removing);

    const id = team._id as Types.ObjectId;
    const added: Types.ObjectId[] = [];
    const addAll = async () => {
      for (const p of adding) {
        try {
          if (!(await this.teams.addPlayer(id, p))) throw conflict(`${team.name} is full (${CLUB_MAX_PLAYERS} players)`, 'TEAM_FULL');
          added.push(p);
        } catch (error) {
          if (duplicateOn(error)?.includes('players')) throw conflict('That player is already in another team in this tournament', 'PLAYER_IN_OTHER_ENTRY');
          throw error;
        }
      }
    };
    const removeAll = async () => {
      for (const p of removing) {
        if (!(await this.teams.removePlayer(id, p, entriesOpen ? undefined : t.playersPerSide)) && !entriesOpen) throw this.squadTooSmall(t);
      }
    };
    // Once entries have closed, add first so the squad never dips below the minimum.
    try {
      if (entriesOpen) {
        await removeAll();
        await addAll();
      } else {
        await addAll();
        await removeAll();
      }
    } finally {
      if (entriesOpen) {
        await this.teams.markFormingIfShort(id);
        await this.teams.markReadyIfComplete(id);
      }
      await this.state.publish(t._id, 'registration.updated');
      await this.announceAdded(t, team, added);
    }
    return this.mine(tournamentId, userId);
  }

  // 409 naming who is already in another active entry of this tournament.
  private async assertFreeForTournament(tournamentId: Types.ObjectId, players: Types.ObjectId[]): Promise<void> {
    const taken = await this.teams
      .findRaw()
      .find({ tournamentId, active: true, players: { $in: players } })
      .select('players')
      .lean<Array<{ players: Types.ObjectId[] }>>()
      .exec();
    const busy = players.filter((p) => taken.some((e) => e.players.some((x) => x.equals(p))));
    if (!busy.length) return;
    const users = await this.users
      .findRaw()
      .find({ _id: { $in: busy } })
      .select('firstName lastName nickname')
      .lean<Array<{ _id: Types.ObjectId; firstName?: string; lastName?: string; nickname?: string }>>()
      .exec();
    const names = users.map((u) => u.nickname || [u.firstName, u.lastName].filter(Boolean).join(' ') || 'A player');
    throw new CustomHttpException(
      `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} already in another team in this tournament`,
      HttpStatus.CONFLICT,
      { code: 'PLAYER_IN_OTHER_ENTRY', players: busy.map(String) },
    );
  }

  // A player leaves the squad, or the captain removes them, while the
  // tournament runs (same rules as editSquad). Whatever they paid stays in the
  // team's pool. The captain can't leave: they withdraw the team.
  async removePlayer(tournamentId: string, teamId: string, actorId: string, playerId: string): Promise<{ removed: true }> {
    const { t, entriesOpen } = await this.squadTournament(tournamentId);
    const team = await this.activeTeam(t, teamId);
    const actor = oid(actorId);
    const player = oid(playerId);
    if (!actor.equals(player) && !team.captain.equals(actor)) {
      throw new CustomHttpException('Only the captain can remove other players', HttpStatus.FORBIDDEN);
    }
    if (team.captain.equals(player)) throw bad("The captain can't leave — withdraw the team instead", 'CAPTAIN_CANNOT_LEAVE');
    if (!team.players.some((p) => p.equals(player))) throw notFound('Player');
    await this.assertNotOnSheet(t, team, [player]);
    if (!(await this.teams.removePlayer(team._id as Types.ObjectId, player, entriesOpen ? undefined : t.playersPerSide))) {
      if (!entriesOpen) throw this.squadTooSmall(t);
      throw notFound('Player');
    }
    if (entriesOpen) await this.teams.markFormingIfShort(team._id as Types.ObjectId);
    await this.state.publish(t._id, 'registration.updated');
    return { removed: true };
  }

  // Squad changes run from entry until the last match.
  private async squadTournament(id: string): Promise<{ t: Tournament; entriesOpen: boolean }> {
    const t = await this.tournaments.findRaw().findById(oid(id)).lean<Tournament>().exec();
    if (!t || t.status === S.DRAFT || t.status === S.PENDING_PITCH_APPROVAL) throw notFound('Tournament');
    if (!SQUAD_EDIT_STATUSES.includes(t.status)) throw bad('This tournament is over: squads can no longer change', 'TOURNAMENT_OVER');
    return { t, entriesOpen: t.status === S.OPEN && new Date(t.entry.closesAt) > new Date() };
  }

  // A player on a locked team sheet stays in the squad until that match is over.
  private async assertNotOnSheet(t: Tournament, team: Team, players: Types.ObjectId[]): Promise<void> {
    if (await this.lineups.onLockedSheet(t._id, team._id as Types.ObjectId, players)) {
      throw conflict("That player is on a locked team sheet: they can leave the squad once that match is over", 'ON_A_TEAM_SHEET');
    }
  }

  private squadTooSmall(t: Tournament) {
    return bad(`A squad needs at least ${t.playersPerSide} players (the players on the pitch)`, 'SQUAD_TOO_SMALL');
  }

  // "You've been added to Lekki Lions' squad for Island Christmas Cup."
  private async announceAdded(t: Tournament, team: Team, added: Types.ObjectId[]): Promise<void> {
    if (!added.length) return;
    const minute = Math.floor(Date.now() / 60_000);
    await this.announcer.announce(
      t,
      added.map((to) => ({
        to,
        type: NOTIFICATION_TYPE.TOURNAMENT_ENTRY_UPDATE,
        title: `You're in the ${team.name} squad`,
        body: `You've been added to the ${team.name} squad for ${t.name}.`,
        key: `squad-added:${team._id}:${to}:${minute}`,
        payload: { entryId: (team._id as Types.ObjectId).toString() },
        email: {
          decision: `You're in the ${team.name} squad`,
          reasonLine: `Your captain added you to the ${team.name} squad for ${t.name}.`,
          nextLine: 'Your captain picks the team sheet before each match. Check the fixtures in i-One.',
        },
      })),
    );
  }

  // The captain pulls the team out before entries close: its spot frees up
  // and every payment gets the entry back (i-One's commission and Paystack processing fees
  // are kept).
  async withdraw(tournamentId: string, teamId: string, userId: string): Promise<{ withdrawn: true }> {
    const t = await this.openTournament(tournamentId);
    const team = await this.activeTeam(t, teamId);
    if (!team.captain.equals(oid(userId))) throw new CustomHttpException('Only the captain can withdraw the team', HttpStatus.FORBIDDEN);

    const left = await this.connection.transaction(async (tx) => {
      const removed = await this.teams.leave(
        { tournamentId: t._id, teamIds: [team._id as Types.ObjectId] },
        TournamentTeamStatus.WITHDRAWN,
        { includeCommission: false, reason: 'Team withdrew' },
        tx,
      );
      await this.tournaments.releaseSlots(t._id, removed.map((r) => r._id as Types.ObjectId), tx);
      return removed;
    });
    if (!left.length) throw conflict('This team is no longer in the tournament', 'TEAM_NOT_ACTIVE');

    await this.state.publish(t._id, 'registration.updated');
    await this.entries.notifyTeamsLeft(t, left, {
      decision: 'Your team withdrew',
      reasonLine: `${team.name} withdrew from ${t.name}. Your entry payment is being refunded (i-One's commission and Paystack processing fees aren't refundable).`,
      nextLine: 'Refunds paid through Paystack take 3–10 working days; wallet refunds are instant.',
    });
    this.entries.kickRefunds();
    return { withdrawn: true };
  }

  // ─── Reading ─────────────────────────────────────────────────────────────
  async list(tournamentId: string): Promise<TeamSummary[]> {
    return (await this.teams.findActive(oid(tournamentId))).map(toTeamSummary);
  }

  async mine(tournamentId: string, userId: string): Promise<MyTeamView> {
    const me = oid(userId);
    const team = await this.teams.findActiveForPlayer(oid(tournamentId), me);
    if (!team) throw notFound('Your team');
    const [players, paid] = await Promise.all([
      this.teams
        .findRaw()
        .findById(team._id)
        .populate('players', PUBLIC_USER_FIELDS)
        .lean<{ players: Array<{ _id: Types.ObjectId; firstName?: string; lastName?: string; nickname?: string; avatar?: string; position?: string }> }>()
        .exec(),
      this.transactions.paidByPlayer((team._id as Types.ObjectId).toString()),
    ]);
    return {
      ...toTeamSummary(team),
      code: team.code,
      isCaptain: team.captain.equals(me),
      left: Math.max(0, team.pool.target - team.pool.paid - team.pool.reserved),
      inProgress: team.pool.reserved,
      squad: (players?.players ?? []).map((p) => ({
        _id: p._id.toString(),
        firstName: p.firstName,
        lastName: p.lastName,
        nickname: p.nickname,
        avatar: p.avatar,
        position: p.position,
        isCaptain: team.captain.equals(p._id),
        paid: paid.get(p._id.toString()) ?? 0,
      })),
    };
  }

  // ─── Paying ──────────────────────────────────────────────────────────────
  // What paying `amount` (default: what's left) costs from the wallet and through Paystack.
  async quote(tournamentId: string, teamId: string, userId: string, amount?: number) {
    const t = await this.openTournament(tournamentId);
    const team = await this.activeTeam(t, teamId);
    if (!team.players.some((p) => p.equals(oid(userId)))) throw new CustomHttpException('Only players in this team can pay its entry fee', HttpStatus.FORBIDDEN);
    const left = Math.max(0, team.pool.target - team.pool.paid - team.pool.reserved);
    const share = Math.min(amount ?? left, left);
    const provider = this.orchestrator.providerName(); // `card` = paying through it (card, transfer…)
    if (share <= 0) return { left, provider, wallet: null, card: null };
    const [wallet, card] = await Promise.all([
      this.entryHandler.quote(share, PaymentMethod.WALLET),
      this.entryHandler.quote(share, PaymentMethod.PROVIDER),
    ]);
    return { left, provider, wallet, card };
  }

  async pay(tournamentId: string, teamId: string, payer: { _id: Types.ObjectId; email: string }, method: PaymentMethod, amount?: number): Promise<PaymentOutcome> {
    const t = await this.openTournament(tournamentId);
    const team = await this.activeTeam(t, teamId);
    const share = amount ?? Math.max(0, team.pool.target - team.pool.paid - team.pool.reserved);
    return this.orchestrator.pay({
      type: PaymentType.TOURNAMENT_ENTRY,
      method,
      payer: { userId: payer._id, email: payer.email },
      amount: share,
      context: { tournamentId: t._id.toString(), teamId: (team._id as Types.ObjectId).toString() },
    });
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────
  private async openTournament(id: string): Promise<Tournament> {
    const t = await this.tournaments.findRaw().findById(oid(id)).lean<Tournament>().exec();
    if (!t || t.status === S.DRAFT || t.status === S.PENDING_PITCH_APPROVAL) throw notFound('Tournament');
    if (t.status !== S.OPEN || new Date(t.entry.closesAt) <= new Date()) throw bad('Entries for this tournament are closed', 'ENTRIES_CLOSED');
    return t;
  }

  private async activeTeam(t: Tournament, teamId: string): Promise<Team> {
    const team = await this.teams.findById(oid(teamId));
    if (!team || !team.tournamentId.equals(t._id)) throw notFound('Team');
    if (!team.active) throw conflict('This team is no longer in the tournament', 'TEAM_NOT_ACTIVE');
    return team;
  }

}
