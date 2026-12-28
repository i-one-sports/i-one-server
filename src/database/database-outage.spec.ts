import { HttpStatus } from '@nestjs/common';
import { GlobalExceptionFilter, isDatabaseUnavailable } from '@app/common';
import { AppController } from 'src/app.controller';
import { databaseUri, SERVER_SELECTION_TIMEOUT_MS } from './database.module';

// What a no-primary outage looks like to the driver (17 Dec 2026, 10:05 UTC).
const selectionError = () => Object.assign(new Error("Socket 'secureConnect' timed out after 30012ms"), { name: 'MongoServerSelectionError' });

describe('databaseUri', () => {
  const env = (vars: Record<string, string>) => ({ get: (key: string) => vars[key] });

  it('uses MONGODB_URI, or TEST_MONGODB_URI under tests', () => {
    expect(databaseUri(env({ MONGODB_URI: 'mongodb+srv://app' }), false)).toBe('mongodb+srv://app');
    expect(databaseUri(env({ TEST_MONGODB_URI: 'mongodb://test' }), true)).toBe('mongodb://test');
  });

  it('refuses to start without it (no built-in fallback address)', () => {
    expect(() => databaseUri(env({}), false)).toThrow('MONGODB_URI is not set');
  });

  it('fails a query within 10 s when there is no server, not the driver default 30 s', () => {
    expect(SERVER_SELECTION_TIMEOUT_MS).toBe(10_000);
  });
});

describe('isDatabaseUnavailable', () => {
  it.each(['MongoServerSelectionError', 'MongooseServerSelectionError', 'MongoNetworkError', 'MongoNetworkTimeoutError'])('%s → yes', (name) => {
    expect(isDatabaseUnavailable(Object.assign(new Error('x'), { name }))).toBe(true);
  });

  it('looks through a wrapping error', () => {
    expect(isDatabaseUnavailable(Object.assign(new Error('transaction failed'), { cause: selectionError() }))).toBe(true);
  });

  it('other errors → no', () => {
    expect(isDatabaseUnavailable(Object.assign(new Error('E11000 duplicate key'), { name: 'MongoServerError' }))).toBe(false);
    expect(isDatabaseUnavailable(new TypeError('x is undefined'))).toBe(false);
    expect(isDatabaseUnavailable('boom')).toBe(false);
  });
});

describe('GlobalExceptionFilter — database down', () => {
  const reply = jest.fn();
  const filter = new GlobalExceptionFilter({ httpAdapter: { reply, getRequestUrl: () => '/i-one/sessions' } } as never);
  const host = { switchToHttp: () => ({ getRequest: () => ({ method: 'GET' }), getResponse: () => ({}) }) };

  beforeEach(() => reply.mockClear());

  it('answers 503 DATABASE_UNAVAILABLE without the driver message (internal hosts)', () => {
    filter.catch(selectionError(), host as never);
    const [, body, status] = reply.mock.calls[0];
    expect(status).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(body).toMatchObject({ statusCode: 503, code: 'DATABASE_UNAVAILABLE', message: "We can't reach our database right now. Please try again in a minute." });
    expect(JSON.stringify(body)).not.toContain('secureConnect');
  });

  it('other unexpected errors stay 500', () => {
    filter.catch(new Error('x is undefined'), host as never);
    expect(reply.mock.calls[0][2]).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
  });
});

describe('GET /healthcheck/db', () => {
  const controller = (command: () => Promise<Record<string, unknown>>, connected = true) =>
    new AppController({} as never, { db: connected ? { admin: () => ({ command }) } : undefined } as never);
  const res = () => ({ status: jest.fn() });

  it('200 ok with a writable primary', async () => {
    const r = res();
    await expect(controller(async () => ({ isWritablePrimary: true })).databaseHealth(r as never)).resolves.toMatchObject({ status: 'ok', database: 'up', primary: true });
    expect(r.status).toHaveBeenCalledWith(200);
  });

  it('503 when there is no primary (the 17 Dec outage)', async () => {
    const r = res();
    await expect(controller(async () => Promise.reject(selectionError())).databaseHealth(r as never)).resolves.toMatchObject({ status: 'down', primary: false });
    expect(r.status).toHaveBeenCalledWith(503);
  });

  it('503 before the first connection', async () => {
    const r = res();
    await controller(async () => ({}), false).databaseHealth(r as never);
    expect(r.status).toHaveBeenCalledWith(503);
  });

  it('answers within 5 s even if the driver is still waiting', async () => {
    jest.useFakeTimers();
    const pending = controller(() => new Promise(() => undefined)).checkDatabase();
    jest.advanceTimersByTime(5_000);
    await expect(pending).resolves.toMatchObject({ status: 'down' });
    jest.useRealTimers();
  });
});
