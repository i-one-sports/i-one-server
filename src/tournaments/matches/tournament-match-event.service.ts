import { randomUUID } from 'crypto';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Observable, Subject, interval } from 'rxjs';
import { map, share } from 'rxjs/operators';
import { RedisPubSubService } from 'src/redis/redis-pubsub.service';
import { GUEST_CONNECTION_PREFIX } from 'src/matches/match-event.service';

const CHANNEL = 'app:tournament-match-scores';

type TeamRef = { id: string; name: string };

// The session match stream's events (MatchScoreUpdateEvent /
// MatchLifecycleEvent), same shapes, with `tournamentId` in place of
// `sessionId` — so the session referee/score screens listen the same way.
export type TournamentMatchStreamEvent =
  | {
      type: 'score';
      matchId: string;
      tournamentId: string;
      teamOne: TeamRef;
      teamTwo: TeamRef;
      teamOneScore: number;
      teamTwoScore: number;
      scoreVersion: number;
      // Signed in: who scored and assisted, named. Guests: { team } only.
      latestScorer?: { player?: string; team: 'teamOne' | 'teamTwo'; name?: string; assist?: { player: string; name: string } };
    }
  | {
      type: 'match_started';
      matchId: string;
      tournamentId: string;
      label: string;
      teamOne: TeamRef;
      teamTwo: TeamRef;
      referee: string | null;
      startedAt: Date;
    }
  | {
      type: 'match_finished';
      matchId: string;
      tournamentId: string;
      label: string;
      teamOne: TeamRef;
      teamTwo: TeamRef;
      teamOneScore: number;
      teamTwoScore: number;
      scoreVersion: number;
      winner: string | null;
      decidedBy: string;
      penaltyWinner?: 'teamOne' | 'teamTwo';
      resultStatus: string;
    }
  | { type: 'referee_changed'; matchId: string; tournamentId: string; referee: string | null }
  | {
      // The organiser corrected a finished match (score or goals). No people:
      // screens reload the match for scorers.
      type: 'result_corrected';
      matchId: string;
      tournamentId: string;
      teamOneScore: number;
      teamTwoScore: number;
      scoreVersion: number;
      winner: string | null;
      decidedBy: string;
      penaltyWinner?: 'teamOne' | 'teamTwo';
    }
  | {
      // A referee substitution (SUB), no-show swap (SWAP), or an undone SUB.
      type: 'substitution';
      matchId: string;
      tournamentId: string;
      kind: 'SUB' | 'SWAP';
      team: 'teamOne' | 'teamTwo';
      off: string;
      on: string;
      reason: 'INJURY' | 'TACTICAL' | null;
      undone: boolean;
      onPitch: { teamOne: string[]; teamTwo: string[] };
    };

export interface SerializedMatchEvent {
  matchId: string;
  json: string;
  // What a signed-out viewer gets: no people (names, user ids); null = not sent.
  guestJson: string | null;
}

// Made once per event, not per viewer.
export function forGuests(event: TournamentMatchStreamEvent): TournamentMatchStreamEvent | null {
  switch (event.type) {
    case 'score':
      return { ...event, ...(event.latestScorer && { latestScorer: { team: event.latestScorer.team } }) };
    case 'match_started':
      return { ...event, referee: null };
    case 'referee_changed':
    case 'substitution':
      return null;
    default:
      return event;
  }
}

// Transport for live tournament match events: Redis pub/sub to every
// instance, then an in-process Subject for the SSE connections it holds.
// Same connection limits as session match streams.
@Injectable()
export class TournamentMatchEventService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TournamentMatchEventService.name);
  private readonly event$ = new Subject<SerializedMatchEvent>();
  private readonly connectionsByMatch = new Map<string, Set<string>>();
  private readonly MAX_CONNECTIONS_PER_MATCH = 500;
  private readonly MAX_GUEST_CONNECTIONS = 1000;
  private guestConnections = 0;

  private readonly heartbeat$: Observable<string> = interval(30_000).pipe(
    map(() => JSON.stringify({ type: 'heartbeat', timestamp: Date.now() })),
    share(),
  );

  private readonly messageHandler = (message: string) => {
    try {
      const event = JSON.parse(message) as TournamentMatchStreamEvent;
      const guest = forGuests(event);
      this.event$.next({ matchId: event.matchId, json: message, guestJson: guest && JSON.stringify(guest) });
    } catch (err) {
      this.logger.error('Failed to parse tournament match event from Redis', err);
    }
  };

  constructor(private readonly redisPubSub: RedisPubSubService) {}

  async onModuleInit() {
    await this.redisPubSub.subscribe(CHANNEL, this.messageHandler);
  }

  // Never throws: the write already happened; the next event carries the score.
  async emit(event: TournamentMatchStreamEvent): Promise<void> {
    try {
      await this.redisPubSub.publish(CHANNEL, JSON.stringify(event));
    } catch (error) {
      this.logger.error(`Failed to publish ${event.type} for match ${event.matchId}: ${(error as Error).message}`);
    }
  }

  events(): Observable<SerializedMatchEvent> {
    return this.event$.asObservable();
  }

  heartbeat(): Observable<string> {
    return this.heartbeat$;
  }

  canConnect(matchId: string, viewerKey: string): { allowed: boolean; reason?: string } {
    if (viewerKey.startsWith(GUEST_CONNECTION_PREFIX) && this.guestConnections >= this.MAX_GUEST_CONNECTIONS) {
      return { allowed: false, reason: 'Too many guest viewers right now — sign in to follow live' };
    }
    if ((this.connectionsByMatch.get(matchId)?.size ?? 0) >= this.MAX_CONNECTIONS_PER_MATCH) {
      return { allowed: false, reason: 'This match stream is full' };
    }
    return { allowed: true };
  }

  addConnection(matchId: string, viewerKey: string): string {
    const connectionId = `tmatch:${matchId}:${viewerKey}:${randomUUID()}`;
    const set = this.connectionsByMatch.get(matchId) ?? new Set<string>();
    set.add(connectionId);
    this.connectionsByMatch.set(matchId, set);
    if (viewerKey.startsWith(GUEST_CONNECTION_PREFIX)) this.guestConnections++;
    return connectionId;
  }

  removeConnection(matchId: string, connectionId: string): void {
    const set = this.connectionsByMatch.get(matchId);
    if (!set?.delete(connectionId)) return;
    if (connectionId.includes(`:${GUEST_CONNECTION_PREFIX}`)) this.guestConnections--;
    if (set.size === 0) this.connectionsByMatch.delete(matchId);
  }

  async onModuleDestroy(): Promise<void> {
    this.event$.complete();
    this.connectionsByMatch.clear();
    await this.redisPubSub.unsubscribe(CHANNEL, this.messageHandler);
  }
}
