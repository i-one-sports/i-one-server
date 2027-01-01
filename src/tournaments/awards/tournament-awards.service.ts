import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Types } from 'mongoose';
import {
  AWARD_METHOD,
  AWARD_POLL_STATUS,
  AwardBallot,
  AwardNominee,
  CustomHttpException,
  lagosParts,
  PLAYER_POSITION,
  REFEREE_MODE,
  Team,
  TOURNAMENT_AWARD,
  TOURNAMENT_STAGE,
  Tournament,
  TournamentAccolade,
  TournamentAwardPoll,
  TournamentMatch,
  TournamentStatus,
  VOTED_AWARDS,
  VotedAward,
} from '@app/common';
import { NotificationOutboxService } from 'src/notifications/notification-outbox.service';
import { NOTIFICATION_TYPE } from 'src/notifications/notification.types';
import { TournamentAccoladeRepository } from 'src/stats/tournament-accolade.repository';
import { TournamentPlayerStatRepository } from 'src/stats/tournament-player-stat.repository';
import { UserRepository } from 'src/users/users.repository';
import { TournamentMatchRepository } from '../fixtures/tournament-match.repository';
import { isCounted, tablesFor } from '../matches/standings';
import { TournamentRefereeRepository } from '../referees/tournament-referee.repository';
import { TeamRepository } from '../teams.repository';
import { TournamentStateService } from '../tournament-state.service';
import { TournamentRepository } from '../tournaments.repository';
import { decide, goldenBoot, PlayerLine, shortlist } from './awards';
import { TournamentAwardPollRepository, TournamentAwardVoteRepository } from './tournament-award.repository';

export const AWARDS_WINDOW_MS = 24 * 60 * 60 * 1000;
const REMIND_BEFORE_CLOSE_MS = 4 * 60 * 60 * 1000; // at 20 h
// Votes are accepted before closesAt; counting this long after it makes sure
// a vote accepted at the last moment is in (as sessions).
const CLOSE_GRACE_MS = 30 * 1000;
const OPEN_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

const AWARD_NAME: Record<TOURNAMENT_AWARD, string> = {
  [TOURNAMENT_AWARD.TOURNAMENT_WINNER]: 'Champions',
  [TOURNAMENT_AWARD.TOURNAMENT_RUNNER_UP]: 'Runners-up',
  [TOURNAMENT_AWARD.GOLDEN_BOOT]: 'Golden Boot',
  [TOURNAMENT_AWARD.PLAYER_OF_TOURNAMENT]: 'Player of the Tournament',
  [TOURNAMENT_AWARD.BEST_GK]: 'Best Goalkeeper',
  [TOURNAMENT_AWARD.BEST_DF]: 'Best Defender',
  [TOURNAMENT_AWARD.BEST_MF]: 'Best Midfielder',
};

const bad = (message: string, code?: string) => new CustomHttpException(message, HttpStatus.BAD_REQUEST, code ? { code } : undefined);
const ids = (xs: Array<Types.ObjectId | string>) => xs.map((x) => x.toString());

// Tournament awards (context doc §9). Voting opens once the tournament is
// COMPLETED and no result can still be disputed; it runs 24 h. Players and
// referees vote, one vote per award, never for themselves, final once cast.
@Injectable()
export class TournamentAwardsService {
  private readonly logger = new Logger(TournamentAwardsService.name);

  constructor(
    private readonly polls: TournamentAwardPollRepository,
    private readonly votes: TournamentAwardVoteRepository,
    private readonly accolades: TournamentAccoladeRepository,
    private readonly playerStats: TournamentPlayerStatRepository,
    private readonly tournaments: TournamentRepository,
    private readonly teams: TeamRepository,
    private readonly matches: TournamentMatchRepository,
    private readonly referees: TournamentRefereeRepository,
    private readonly users: UserRepository,
    private readonly outbox: NotificationOutboxService,
    private readonly state: TournamentStateService,
  ) {}

  // ─── Opening ─────────────────────────────────────────────────────────────

  // Opens voting and writes the awards decided without a vote. Waits while a
  // result can still be disputed (the final's 10 minutes). Safe to call any
  // number of times, from any server: one call creates the poll.
  async open(tournamentId: Types.ObjectId, now = new Date()): Promise<boolean> {
    const t = await this.tournaments.findRaw().findById(tournamentId).lean<Tournament>().exec();
    if (!t || t.status !== TournamentStatus.COMPLETED) return false;
    const matches = await this.matches.forTournament(t._id);
    const settled = matches.every((m) => isCounted(m) && (!m.reviewUntil || new Date(m.reviewUntil) <= now));
    if (!settled) return false;

    const teams = await this.teams.findActive(t._id);
    const { champion, runnerUp } = podium(matches, teams);
    const lines = await this.playerLines(t._id);
    const boot = goldenBoot(lines);
    const teamMatches = new Map<string, number>();
    for (const l of lines) teamMatches.set(l.team, Math.max(teamMatches.get(l.team) ?? 0, l.matches));
    const ballots: AwardBallot[] = VOTED_AWARDS.map((award) => ({
      award,
      shortlist: shortlist(award, lines, teamMatches).map(toNominee),
    }));
    const referees = await this.referees.acceptedFor(t._id);
    const voters = [
      ...new Set([
        ...teams.flatMap((team) => ids(team.players ?? [])),
        // Own-account referees only: a guest on someone's phone has no account.
        ...referees.filter((r) => r.mode !== REFEREE_MODE.CAPTAIN_DEVICE && r.user).map((r) => r.user!.toString()),
      ]),
    ].map((id) => new Types.ObjectId(id));
    const season = lagosParts(now).year;

    // Written before the poll (and again by any retry): unique per person and
    // award, so a crash in between can't lose them.
    await this.accolades.award(unvotedAwards(t._id, teams, champion, runnerUp, boot, season));

    const closesAt = new Date(now.getTime() + AWARDS_WINDOW_MS);
    const created = await this.polls.createIfMissing(t._id, {
      voters,
      ballots,
      opensAt: now,
      closesAt,
      season,
      status: AWARD_POLL_STATUS.OPEN,
      ...(champion && { champion }),
      ...(runnerUp && { runnerUp }),
      ...(boot && { goldenBoot: new Types.ObjectId(boot.user) }),
    });
    if (!created) return false;

    await this.push(voters, t, NOTIFICATION_TYPE.TOURNAMENT_AWARDS_OPEN, `${t.name}: vote for the awards`, 'Vote for Player of the Tournament and the best players. Voting closes in 24 hours.', 'open', closesAt);
    await this.state.publish(t._id, 'awards.updated');
    return true;
  }

  // A result was corrected after voting opened: the champion, runner-up and
  // Golden Boot are worked out again from `matches` (already loaded by the
  // caller) and the re-synced stats, and their awards replaced. Voted awards
  // (Player of the Tournament…) keep their shortlists and votes. Before the
  // poll exists there's nothing to do: open() reads the corrected results.
  // True if the podium moved (the caller publishes).
  async refreshPodium(t: Tournament, matches: TournamentMatch[]): Promise<boolean> {
    const poll = await this.polls.forTournament(t._id);
    if (!poll) return false;
    const [teams, lines] = await Promise.all([this.teams.findActive(t._id), this.playerLines(t._id)]);
    const { champion, runnerUp } = podium(matches, teams);
    const boot = goldenBoot(lines);
    const same = (a: unknown, b: unknown) => String(a ?? '') === String(b ?? '');
    if (same(champion, poll.champion) && same(runnerUp, poll.runnerUp) && same(boot?.user, poll.goldenBoot)) return false;

    await Promise.all([
      this.accolades.replace(t._id, UNVOTED_AWARDS, unvotedAwards(t._id, teams, champion, runnerUp, boot, poll.season)),
      this.polls.setPodium(t._id, { champion, runnerUp, goldenBoot: boot ? new Types.ObjectId(boot.user) : null }),
    ]);
    if (champion && !same(champion, poll.champion)) {
      const winners = teams.find((team) => team._id.equals(champion));
      // Keyed by the champion, so a second correction to another team pushes again.
      await this.push([...(winners?.players ?? []), t.organizer], t, NOTIFICATION_TYPE.TOURNAMENT_AWARDS_RESULT, `${t.name}: result corrected`, `The final result was corrected. ${winners?.name ?? 'The new winners'} are the champions.`, `champion-${champion}`);
    }
    return true;
  }

  // Same as open(), never throws: the tournament is already completed; the job retries.
  async openQuietly(tournamentId: Types.ObjectId): Promise<void> {
    await this.open(tournamentId).catch((error: Error) => this.logger.error(`Opening awards for ${tournamentId} failed; the job will retry: ${error.message}`));
  }

  // ─── Voting ──────────────────────────────────────────────────────────────

  async vote(tournamentId: string, voterId: string, award: VotedAward, nomineeId: string) {
    const poll = await this.pollOf(tournamentId);
    if (poll.status !== AWARD_POLL_STATUS.OPEN || new Date() >= new Date(poll.closesAt)) throw bad('Voting has closed', 'VOTING_CLOSED');
    if (!poll.voters.some((v) => v.toString() === voterId)) {
      throw new CustomHttpException('Only players and referees of this tournament can vote', HttpStatus.FORBIDDEN);
    }
    if (voterId === nomineeId) throw bad("You can't vote for yourself");
    const ballot = poll.ballots.find((b) => b.award === award);
    if (!ballot?.shortlist.some((n) => n.user.toString() === nomineeId)) throw bad("That player isn't on this award's shortlist");

    const voter = new Types.ObjectId(voterId);
    const cast = await this.votes.cast({ poll: poll._id, tournament: poll.tournament, award, voter, nominee: new Types.ObjectId(nomineeId) });
    if (!cast) {
      // Already voted in this award: the same vote again is a retry after a
      // lost response, answered as the first time; a different one is refused.
      const mine = await this.votes.mine(poll._id, voter);
      if (mine.find((v) => v.award === award)?.nominee.toString() !== nomineeId) {
        throw new CustomHttpException("You've already voted for this award — votes can't be changed", HttpStatus.CONFLICT);
      }
    }
    return this.view(tournamentId, voterId);
  }

  // What the awards screen needs. While open: shortlists with stats, turnout
  // per award and the caller's own votes — never anyone else's or a running
  // tally. After close: each award's result too.
  async view(tournamentId: string, userId: string) {
    const poll = await this.pollOf(tournamentId);
    const user = new Types.ObjectId(userId);
    const [counts, mine, people] = await Promise.all([
      this.votes.countsByAward(poll._id),
      this.votes.mine(poll._id, user),
      this.users.publicProfiles([
        ...poll.ballots.flatMap((b) => b.shortlist.map((n) => n.user)),
        ...(poll.goldenBoot ? [poll.goldenBoot] : []),
      ]),
    ]);
    const profile = (id: Types.ObjectId) => people.find((p: { _id: Types.ObjectId }) => p._id.equals(id)) ?? { _id: id };
    const teams = await this.teams.findActive(poll.tournament);
    const teamName = (id?: Types.ObjectId) => (id ? (teams.find((team) => team._id.equals(id))?.name ?? null) : null);
    const isOpen = poll.status === AWARD_POLL_STATUS.OPEN && new Date() < new Date(poll.closesAt);
    const closed = poll.status === AWARD_POLL_STATUS.CLOSED;
    const isVoter = poll.voters.some((v) => v.equals(user));

    return {
      tournamentId,
      status: isOpen ? AWARD_POLL_STATUS.OPEN : AWARD_POLL_STATUS.CLOSED,
      opensAt: poll.opensAt,
      closesAt: poll.closesAt,
      eligibleCount: poll.voters.length,
      minTurnout: 0.4,
      isVoter,
      champion: poll.champion ? { teamId: poll.champion, name: teamName(poll.champion) } : null,
      runnerUp: poll.runnerUp ? { teamId: poll.runnerUp, name: teamName(poll.runnerUp) } : null,
      goldenBoot: poll.goldenBoot ? { user: profile(poll.goldenBoot) } : null,
      awards: poll.ballots.map((b) => {
        const myVote = mine.find((v) => v.award === b.award)?.nominee ?? null;
        const votesCast = counts.get(b.award) ?? 0;
        const pct = (n: number) => (b.result?.votesCast ? Math.round((n / b.result.votesCast) * 100) : 0);
        return {
          award: b.award,
          name: AWARD_NAME[b.award],
          votesCast,
          myVote,
          canVote: isOpen && isVoter && !myVote && b.shortlist.some((n) => !n.user.equals(user)),
          shortlist: b.shortlist.map((n) => ({
            user: profile(n.user),
            team: teamName(n.team),
            position: n.position ?? null,
            matches: n.matches,
            goals: n.goals,
            assists: n.assists,
            cleanSheets: n.cleanSheets,
            conceded: n.conceded,
            wins: n.wins,
          })),
          // Hidden until counted, even in the 30 s after closesAt.
          result: closed && b.result
            ? {
                method: b.result.method,
                winner: b.result.winner ? profile(b.result.winner) : null,
                votesCast: b.result.votesCast,
                tallies: b.result.tallies.map((tl) => ({ nominee: tl.nominee, votes: tl.votes, percent: pct(tl.votes) })),
              }
            : null,
        };
      }),
    };
  }

  // ─── The job ─────────────────────────────────────────────────────────────

  @Cron(CronExpression.EVERY_MINUTE, { name: 'tournament-awards' })
  async runMaintenance(now = new Date()) {
    try {
      const opened = await this.openDue(now);
      const reminded = await this.remindDue(now);
      const closed = await this.closeDue(now);
      if (opened || reminded || closed) this.logger.log(`Tournament awards opened: ${opened}, reminded: ${reminded}, closed: ${closed}`);
      return { opened, reminded, closed };
    } catch (error) {
      this.logger.error(`Tournament awards job failed: ${(error as Error).message}`);
      return { opened: 0, reminded: 0, closed: 0 };
    }
  }

  // Completed tournaments without a poll yet (e.g. waiting for the final's
  // dispute window, or a crash mid-open).
  async openDue(now: Date): Promise<number> {
    const done = await this.tournaments
      .findRaw()
      .find({ status: TournamentStatus.COMPLETED, updatedAt: { $gte: new Date(now.getTime() - OPEN_LOOKBACK_MS) } })
      .select('_id')
      .limit(100)
      .lean<Array<{ _id: Types.ObjectId }>>()
      .exec();
    if (!done.length) return 0;
    const withPoll = await this.polls.tournamentsWithPoll(done.map((t) => t._id));
    let opened = 0;
    for (const { _id } of done) {
      if (withPoll.has(_id.toString())) continue;
      try {
        if (await this.open(_id, now)) opened++;
      } catch (error) {
        this.logger.error(`Opening awards for ${_id} failed: ${(error as Error).message}`);
      }
    }
    return opened;
  }

  // "Closes in 4 hours", once per poll (claimed atomically).
  async remindDue(now: Date): Promise<number> {
    let reminded = 0;
    for (;;) {
      const poll = await this.polls.claimReminder(new Date(now.getTime() + REMIND_BEFORE_CLOSE_MS), now);
      if (!poll) return reminded;
      const t = await this.tournaments.findRaw().findById(poll.tournament).lean<Tournament>().exec();
      if (t) {
        // Only those who still have an award to vote in.
        const mine = await Promise.all(poll.voters.map(async (v) => [v, (await this.votes.mine(poll._id, v)).length] as const));
        const pending = mine.filter(([, n]) => n < poll.ballots.filter((b) => b.shortlist.length).length).map(([v]) => v);
        await this.push(pending, t, NOTIFICATION_TYPE.TOURNAMENT_AWARDS_REMINDER, `${t.name}: voting closes in 4 hours`, "You haven't voted in every award yet.", 'reminder', new Date(poll.closesAt));
      }
      reminded++;
    }
  }

  async closeDue(now: Date): Promise<number> {
    const due = await this.polls.dueToClose(new Date(now.getTime() - CLOSE_GRACE_MS));
    let closed = 0;
    for (const poll of due) {
      try {
        if (await this.close(poll, now)) closed++;
      } catch (error) {
        this.logger.error(`Closing awards ${poll._id} failed: ${(error as Error).message}`);
      }
    }
    return closed;
  }

  // Counts once: the OPEN filter means a second server changes nothing and
  // sends no second round of pushes.
  async close(poll: TournamentAwardPoll, now: Date): Promise<boolean> {
    const tally = await this.votes.tally(poll._id);
    const ballots: AwardBallot[] = poll.ballots.map((b) => {
      const votes = new Map(tally.filter((r) => r._id.award === b.award).map((r) => [r._id.nominee.toString(), r.votes]));
      const outcome = decide(ids(b.shortlist.map((n) => n.user)), votes, poll.voters.length);
      return {
        award: b.award,
        shortlist: b.shortlist,
        result: {
          method: outcome.method,
          ...(outcome.winner && { winner: new Types.ObjectId(outcome.winner) }),
          votesCast: outcome.votesCast,
          tallies: outcome.tallies.map((tl) => ({ nominee: new Types.ObjectId(tl.nominee), votes: tl.votes })),
        },
      };
    });
    // Accolades first (safe to repeat); the close below happens once.
    await this.accolades.award(
      ballots.flatMap((b) => {
        const winner = b.result?.winner;
        if (!winner) return [];
        const team = b.shortlist.find((n) => n.user.equals(winner))?.team;
        return [{ tournament: poll.tournament, user: winner, award: b.award, method: b.result!.method, ...(team && { team }), season: poll.season }];
      }),
    );
    if (!(await this.polls.close(poll._id, ballots, now))) return false;

    const t = await this.tournaments.findRaw().findById(poll.tournament).lean<Tournament>().exec();
    if (t) {
      await this.push(poll.voters, t, NOTIFICATION_TYPE.TOURNAMENT_AWARDS_RESULT, `${t.name}: the awards are in`, 'Voting has closed. See who won Player of the Tournament and the best players.', 'result');
      await this.state.publish(t._id, 'awards.updated');
    }
    return true;
  }

  // ─── Helpers ─────────────────────────────────────────────────────────────

  private async pollOf(tournamentId: string): Promise<TournamentAwardPoll> {
    if (!Types.ObjectId.isValid(tournamentId)) throw bad('Invalid tournament id');
    const poll = await this.polls.forTournament(new Types.ObjectId(tournamentId));
    if (!poll) throw new CustomHttpException('Awards for this tournament have not opened', HttpStatus.NOT_FOUND);
    return poll;
  }

  // Counted tournament stats per player, with their profile position now.
  private async playerLines(tournament: Types.ObjectId): Promise<PlayerLine[]> {
    const rows = await this.playerStats.leaderboard(tournament);
    const positions = await this.users.positionsOf(rows.map((r) => r._id));
    return rows.map((r) => ({
      user: r._id.toString(),
      team: r.team.toString(),
      position: positions.get(r._id.toString()) as PLAYER_POSITION | undefined,
      matches: r.matches,
      goals: r.goals,
      assists: r.assists,
      cleanSheets: r.cleanSheets,
      conceded: r.conceded,
      wins: r.wins,
    }));
  }

  // Never throws: pushes are best effort, as session votes.
  private async push(to: Types.ObjectId[], t: Tournament, type: NOTIFICATION_TYPE, title: string, body: string, kind: string, deliverBefore?: Date) {
    await this.outbox
      .enqueueMany(
        to.map((user) => ({
          params: { type, targetUserId: user.toString(), title, body, payload: { tournamentId: t._id.toString() } },
          options: { dedupeKey: `tournament-awards-${kind}:${t._id}:${user}`, ...(deliverBefore && { deliverBefore }) },
        })),
      )
      .catch((error: Error) => this.logger.error(`Queuing award ${kind} pushes for ${t._id} failed: ${error.message}`));
  }
}

// The awards decided without a vote: the champions' and runners-up's whole
// squads, and the Golden Boot.
const UNVOTED_AWARDS = [TOURNAMENT_AWARD.TOURNAMENT_WINNER, TOURNAMENT_AWARD.TOURNAMENT_RUNNER_UP, TOURNAMENT_AWARD.GOLDEN_BOOT];

function unvotedAwards(
  tournament: Types.ObjectId,
  teams: Team[],
  champion: Types.ObjectId | null,
  runnerUp: Types.ObjectId | null,
  boot: PlayerLine | null,
  season: number,
): Array<Omit<TournamentAccolade, '_id'>> {
  const squad = (id: Types.ObjectId | null, award: TOURNAMENT_AWARD): Array<Omit<TournamentAccolade, '_id'>> => {
    const team = id ? teams.find((x) => x._id.equals(id)) : undefined;
    return (team?.players ?? []).map((user) => ({ tournament, user, award, method: AWARD_METHOD.AUTO, team: team!._id, season }));
  };
  return [
    ...squad(champion, TOURNAMENT_AWARD.TOURNAMENT_WINNER),
    ...squad(runnerUp, TOURNAMENT_AWARD.TOURNAMENT_RUNNER_UP),
    ...(boot ? [{ tournament, user: new Types.ObjectId(boot.user), award: TOURNAMENT_AWARD.GOLDEN_BOOT, method: AWARD_METHOD.STATS, team: new Types.ObjectId(boot.team), season }] : []),
  ];
}

const toNominee = (p: PlayerLine): AwardNominee => ({
  user: new Types.ObjectId(p.user),
  team: new Types.ObjectId(p.team),
  ...(p.position && { position: p.position }),
  matches: p.matches,
  goals: p.goals,
  assists: p.assists,
  cleanSheets: p.cleanSheets,
  conceded: p.conceded,
  wins: p.wins,
});

// Champions and runners-up: the final's winner and loser (penalties count);
// a league's top two.
export function podium(matches: TournamentMatch[], teams: Team[]): { champion: Types.ObjectId | null; runnerUp: Types.ObjectId | null } {
  const final = matches.find((m) => m.stage === TOURNAMENT_STAGE.FINAL);
  if (final) {
    if (!isCounted(final) || !final.winner) return { champion: null, runnerUp: null };
    const loser = [final.teamOne, final.teamTwo].find((side) => side && !side.equals(final.winner!)) ?? null;
    return { champion: final.winner, runnerUp: loser };
  }
  const league = tablesFor(matches, teams).find((table) => table.groupKey === null);
  const [first, second] = league?.rows ?? [];
  return {
    champion: first ? new Types.ObjectId(first.teamId) : null,
    runnerUp: second ? new Types.ObjectId(second.teamId) : null,
  };
}

