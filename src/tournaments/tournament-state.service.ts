import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { CustomHttpException, Tournament, TournamentAwardPoll, TournamentEventType, TournamentMatch, TournamentStatus } from '@app/common';
import { ClientSession, FilterQuery, Types, UpdateQuery } from 'mongoose';
import { HOLDING_STATUSES, TournamentRepository } from './tournaments.repository';
import { TournamentEventService } from './tournament-event.service';
import { TeamRepository } from './teams.repository';
import { TournamentMatchRepository } from './fixtures/tournament-match.repository';
import { TournamentAwardPollRepository } from './awards/tournament-award.repository';
import { PitchAvailabilityService } from 'src/locations/availability/pitch-availability.service';
import { fixturesPublished } from './tournament-snapshot';
import { toTournamentSnapshot } from './tournament-snapshot';

const holds = (status: TournamentStatus) => HOLDING_STATUSES.includes(status);

const S = TournamentStatus;

// Every legal status move. Anything else is a bug in the caller.
export const TRANSITIONS: Record<TournamentStatus, TournamentStatus[]> = {
  // → OPEN directly when every pitch is the organiser's own (nothing to approve).
  [S.DRAFT]: [S.PENDING_PITCH_APPROVAL, S.OPEN, S.CANCELLED],
  // → DRAFT when the organiser withdraws it to change the pitches or days.
  [S.PENDING_PITCH_APPROVAL]: [S.OPEN, S.DRAFT, S.CANCELLED],
  [S.OPEN]: [S.TEAMS_LOCKED, S.AWAITING_DECISION, S.CANCELLED],
  [S.AWAITING_DECISION]: [S.OPEN, S.CANCELLED],
  [S.TEAMS_LOCKED]: [S.SCHEDULED, S.CANCELLED],
  [S.SCHEDULED]: [S.LIVE, S.CANCELLED],
  [S.LIVE]: [S.COMPLETED],
  [S.COMPLETED]: [],
  [S.CANCELLED]: [],
};

export function canMove(from: TournamentStatus, to: TournamentStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export interface TransitionOptions {
  set?: UpdateQuery<Tournament>['$set'];
  // Extra conditions the document must still meet (checked atomically).
  where?: FilterQuery<Tournament>;
  // For `$[name]` paths in `set`.
  arrayFilters?: Array<Record<string, unknown>>;
  // Inside a transaction: the caller must publish after it commits.
  tx?: ClientSession;
}

@Injectable()
export class TournamentStateService {
  private readonly logger = new Logger(TournamentStateService.name);

  constructor(
    private readonly tournaments: TournamentRepository,
    private readonly events: TournamentEventService,
    private readonly teams: TeamRepository,
    private readonly matches: TournamentMatchRepository,
    private readonly awardPolls: TournamentAwardPollRepository,
    private readonly availability: PitchAvailabilityService,
  ) {}

  // Moves the tournament from one of `from` to `to` in one atomic update:
  // if it isn't in `from` any more (someone else moved it first), nothing is
  // written and the caller gets a 409 naming the current status. Publishes
  // status.changed unless it runs inside a transaction.
  async transition(
    id: Types.ObjectId,
    from: TournamentStatus | TournamentStatus[],
    to: TournamentStatus,
    options: TransitionOptions = {},
  ): Promise<Tournament> {
    const fromList = Array.isArray(from) ? from : [from];
    for (const f of fromList) {
      if (!canMove(f, to)) throw new Error(`Illegal tournament transition ${f} → ${to}`);
    }

    const updated = await this.tournaments
      .findRaw()
      .findOneAndUpdate(
        { ...options.where, _id: id, status: { $in: fromList } },
        { $set: { ...options.set, status: to, statusChangedAt: new Date() } },
        {
          new: true,
          lean: true,
          ...(options.arrayFilters && { arrayFilters: options.arrayFilters }),
          ...(options.tx && { session: options.tx }),
        },
      )
      .exec();

    if (!updated) {
      const current = await this.tournaments.findRaw().findById(id).select('status').lean<{ status: TournamentStatus }>();
      if (!current) throw new CustomHttpException('Tournament not found', HttpStatus.NOT_FOUND);
      throw new CustomHttpException(
        `This tournament is ${current.status} and can't be moved to ${to} — refresh and try again`,
        HttpStatus.CONFLICT,
      );
    }

    if (!options.tx) {
      // A move into or out of holding the pitches changes their calendars.
      // Inside a transaction the caller does this after it commits.
      if (fromList.some((f) => holds(f) !== holds(to))) await this.pitchesChanged(updated);
      await this.publish(updated, 'status.changed');
    }
    return updated;
  }

  // Tells the pitch calendars (availability cache) this tournament's holds changed.
  async pitchesChanged(t: Pick<Tournament, 'pitches'>): Promise<void> {
    await this.availability.changed((t.pitches ?? []).map((p) => p.location));
  }

  // The awards poll for the snapshot: undefined (left out) until COMPLETED,
  // then null until voting opens.
  async awardsFor(t: Pick<Tournament, '_id' | 'status'>): Promise<TournamentAwardPoll | null | undefined> {
    return t.status === TournamentStatus.COMPLETED ? this.awardPolls.forTournament(t._id) : undefined;
  }

  // Sends the tournament's public snapshot to everyone watching. Never
  // throws: the write has already happened; a missed event is corrected by
  // the next one (each carries the full snapshot).
  // `loaded` skips re-reading what the caller already has.
  async publish(tournament: Tournament | Types.ObjectId, event: TournamentEventType, loaded: { matches?: TournamentMatch[] } = {}): Promise<void> {
    try {
      const doc =
        tournament instanceof Types.ObjectId
          ? await this.tournaments.findRaw().findById(tournament).lean<Tournament>()
          : tournament;
      if (!doc) return;
      await this.events.emit({
        tournamentId: doc._id.toString(),
        event,
        status: doc.status,
        snapshot: toTournamentSnapshot(
          doc,
          await this.teams.findActive(doc._id),
          fixturesPublished(doc.status) ? (loaded.matches ?? (await this.matches.forTournament(doc._id))) : undefined,
          await this.awardsFor(doc),
        ),
        at: new Date().toISOString(),
      });
    } catch (error) {
      this.logger.error(`Failed to publish ${event} for tournament ${String(tournament)}: ${(error as Error).message}`);
    }
  }
}
