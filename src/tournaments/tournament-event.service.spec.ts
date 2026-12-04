import { firstValueFrom, take, toArray } from 'rxjs';
import { TournamentEventService } from './tournament-event.service';
import { RedisPubSubService } from 'src/redis/redis-pubsub.service';

describe('TournamentEventService', () => {
  let handler: (message: string) => void;
  let service: TournamentEventService;

  beforeEach(async () => {
    const redis = {
      subscribe: jest.fn(async (_channel: string, h: (m: string) => void) => {
        handler = h;
      }),
      publish: jest.fn(),
      unsubscribe: jest.fn(),
    };
    service = new TournamentEventService(redis as unknown as RedisPubSubService);
    await service.onModuleInit();
  });

  it('hands every viewer the JSON exactly as it arrived (serialised once, not per viewer)', async () => {
    const message = JSON.stringify({ tournamentId: 't1', event: 'status.changed', status: 'OPEN', snapshot: { name: 'Cup' }, at: 'x' });
    const a = firstValueFrom(service.updates());
    const b = firstValueFrom(service.updates());
    handler(message);
    const [first, second] = await Promise.all([a, b]);
    expect(first).toEqual({ tournamentId: 't1', json: message });
    expect(second.json).toBe(first.json); // the very same string
  });

  it('ignores a message it cannot parse', () => {
    expect(() => handler('not json')).not.toThrow();
  });

  it('one heartbeat timer shared by all viewers', async () => {
    jest.useFakeTimers();
    try {
      const a = firstValueFrom(service.heartbeat().pipe(take(1), toArray()));
      const b = firstValueFrom(service.heartbeat().pipe(take(1), toArray()));
      jest.advanceTimersByTime(30_000);
      const [[beatA], [beatB]] = await Promise.all([a, b]);
      expect(beatB).toBe(beatA);
      expect(JSON.parse(beatA)).toMatchObject({ type: 'heartbeat' });
    } finally {
      jest.useRealTimers();
    }
  });
});
