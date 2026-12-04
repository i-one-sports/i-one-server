import { TournamentUpdateEvent } from '@app/common';
import { randomUUID } from 'crypto';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Observable, Subject, interval } from 'rxjs';
import { map, share } from 'rxjs/operators';
import { RedisPubSubService } from 'src/redis/redis-pubsub.service';
import { GUEST_CONNECTION_PREFIX } from 'src/matches/match-event.service';
import { TournamentSnapshot } from './tournament-snapshot';

const CHANNEL = 'app:tournament-updates';

export type TournamentStreamEvent = TournamentUpdateEvent<TournamentSnapshot>;

// An event as it arrived from Redis: already JSON. Viewers are sent `json`
// as-is — Nest would otherwise JSON.stringify the snapshot once per viewer
// (500 viewers = 500 copies of a few KB for every goal).
export interface SerializedTournamentEvent {
  tournamentId: string;
  json: string;
}

// Transport only: Redis pub/sub fans each event out to every instance, which
// re-emits it on an in-process Subject for the SSE connections it holds.
// Events are built (and published after their write commits) by
// TournamentStateService.
@Injectable()
export class TournamentEventService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TournamentEventService.name);
  private readonly update$ = new Subject<SerializedTournamentEvent>();
  private readonly connectionsByTournament = new Map<string, Set<string>>();
  private readonly MAX_CONNECTIONS_PER_TOURNAMENT = 500;
  // Signed-out viewers across all tournaments, same idea as match streams.
  private readonly MAX_GUEST_CONNECTIONS = 1000;
  private guestConnections = 0;

  // One timer for every viewer on this instance (not one per connection),
  // serialised once per beat.
  private readonly heartbeat$: Observable<string> = interval(30_000).pipe(
    map(() => JSON.stringify({ type: 'heartbeat', timestamp: Date.now() })),
    share(),
  );

  private readonly messageHandler = (message: string) => {
    try {
      // Parsed once per instance, only to know which tournament it's for.
      const { tournamentId } = JSON.parse(message) as Pick<TournamentStreamEvent, 'tournamentId'>;
      this.update$.next({ tournamentId, json: message });
    } catch (err) {
      this.logger.error('Failed to parse tournament update event from Redis', err);
    }
  };

  constructor(private readonly redisPubSub: RedisPubSubService) {}

  async onModuleInit() {
    await this.redisPubSub.subscribe(CHANNEL, this.messageHandler);
  }

  async emit(event: TournamentStreamEvent): Promise<void> {
    await this.redisPubSub.publish(CHANNEL, JSON.stringify(event));
  }

  updates(): Observable<SerializedTournamentEvent> {
    return this.update$.asObservable();
  }

  heartbeat(): Observable<string> {
    return this.heartbeat$;
  }

  canConnect(tournamentId: string, viewerKey: string): { allowed: boolean; reason?: string } {
    if (viewerKey.startsWith(GUEST_CONNECTION_PREFIX) && this.guestConnections >= this.MAX_GUEST_CONNECTIONS) {
      return { allowed: false, reason: 'Too many guest viewers right now — sign in to follow live' };
    }
    if ((this.connectionsByTournament.get(tournamentId)?.size ?? 0) >= this.MAX_CONNECTIONS_PER_TOURNAMENT) {
      return { allowed: false, reason: 'This tournament stream is full' };
    }
    return { allowed: true };
  }

  addConnection(tournamentId: string, viewerKey: string): string {
    const connectionId = `tournament:${tournamentId}:${viewerKey}:${randomUUID()}`;
    const set = this.connectionsByTournament.get(tournamentId) ?? new Set<string>();
    set.add(connectionId);
    this.connectionsByTournament.set(tournamentId, set);
    if (viewerKey.startsWith(GUEST_CONNECTION_PREFIX)) this.guestConnections++;
    return connectionId;
  }

  removeConnection(tournamentId: string, connectionId: string): void {
    const set = this.connectionsByTournament.get(tournamentId);
    if (!set?.delete(connectionId)) return;
    if (connectionId.includes(`:${GUEST_CONNECTION_PREFIX}`)) this.guestConnections--;
    if (set.size === 0) this.connectionsByTournament.delete(tournamentId);
  }

  async onModuleDestroy(): Promise<void> {
    this.update$.complete();
    this.connectionsByTournament.clear();
    await this.redisPubSub.unsubscribe(CHANNEL, this.messageHandler);
  }
}
