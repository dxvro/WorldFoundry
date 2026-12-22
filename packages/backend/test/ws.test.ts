import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { PasswordStore } from '../src/auth/store.js';
import type { ActivityPage, SessionView } from '../src/contract.js';
import { SESSION_IDLE_MS } from '../src/http/sessions.js';
import { MAX_BUFFERED_BYTES, safeSend, type SendTarget } from '../src/http/ws.js';
import { ServerEnv, wait, waitFor } from './server-env.js';

type Json = Record<string, unknown> & { type: string };

class Client {
  readonly messages: Json[] = [];
  closeCode: number | null = null;
  readonly socket: WebSocket;

  constructor(url: string, headers: Record<string, string> = {}) {
    this.socket = new WebSocket(url, { headers });
    this.socket.onmessage = (event) => this.messages.push(JSON.parse(String(event.data)) as Json);
    this.socket.onclose = (event) => {
      this.closeCode = event.code;
    };
  }

  async open(): Promise<this> {
    await new Promise<void>((resolve, reject) => {
      this.socket.onopen = () => resolve();
      this.socket.onerror = () => reject(new Error('Connection refused'));
    });
    return this;
  }

  send(message: unknown): void {
    this.socket.send(typeof message === 'string' ? message : JSON.stringify(message));
  }

  find(predicate: (message: Json) => boolean): Promise<Json> {
    return waitFor(() => this.messages.find(predicate), 8000, 'WebSocket message');
  }

  async close(): Promise<void> {
    if (this.closeCode !== null) return;
    this.socket.close();
    await waitFor(() => this.closeCode !== null || undefined);
  }
}

function rawUpgrade(port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      agent: false,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        ...headers,
      },
    });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode ?? 0 });
    });
    req.on('response', (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0 });
    });
    req.on('error', reject);
    req.end();
  });
}

let env: ServerEnv;
let port: number;
const url = (path: string): string => `ws://127.0.0.1:${port}${path}`;

let busBase = 0;
async function startEnv(options: Parameters<typeof ServerEnv.create>[0] = {}): Promise<void> {
  env = await ServerEnv.create(options);
  await env.app.listen({ host: '127.0.0.1', port: 0 });
  port = (env.app.server.address() as { port: number }).port;
  // the application's own subscribers (notifications); what the tests count are the sockets on top of them
  busBase = env.services.bus.listenerCount;
}
// bus subscribers of the open sockets
const socketListeners = (): number => env.services.bus.listenerCount - busBase;

beforeEach(async () => {
  await startEnv();
});
afterEach(async () => {
  await env.close();
});

describe('console socket', () => {
  it('sends status and history on connect, then broadcasts lines and status changes', async () => {
    const server = await env.addServer();
    await env.services.manager.start(server.id);
    await env.waitState(server.id, 'online');

    const client = await new Client(url(`/api/servers/${server.id}/console`)).open();
    const status = await client.find((m) => m.type === 'status');
    expect(status['status']).toMatchObject({ state: 'online' });
    const history = await client.find((m) => m.type === 'history');
    const lines = history['lines'] as Array<{ text: string; stream: string }>;
    expect(lines.some((l) => l.text.includes('Done (1.234s)'))).toBe(true);
    // status arrives before the history, in the same tick the listener was added
    expect(client.messages.indexOf(status)).toBeLessThan(client.messages.indexOf(history));

    await env.services.manager.sendCommand(server.id, 'say Hello World');
    const live = await client.find((m) => m.type === 'line' && String((m['line'] as { text: string }).text).endsWith('[Server] Hello World'));
    expect(live['line']).toMatchObject({ stream: 'stdout' });

    await env.services.manager.stop(server.id);
    await client.find((m) => m.type === 'status' && (m['status'] as { state: string }).state === 'offline');
    await client.close();
  });

  it('runs commands from the client and acknowledges them', async () => {
    const server = await env.addServer();
    await env.services.manager.start(server.id);
    await env.waitState(server.id, 'online');
    const client = await new Client(url(`/api/servers/${server.id}/console`)).open();
    client.send({ type: 'command', command: 'say vom Client', id: 'c1' });
    await client.find((m) => m.type === 'ack' && m['id'] === 'c1');
    await client.find((m) => m.type === 'line' && String((m['line'] as { text: string }).text).endsWith('[Server] vom Client'));
    await client.close();
  });

  it('returns errors as messages and keeps the socket open', async () => {
    const server = await env.addServer();
    const client = await new Client(url(`/api/servers/${server.id}/console`)).open();

    client.send({ type: 'command', command: 'list', id: 'a' });
    const offline = await client.find((m) => m.type === 'error' && m['id'] === 'a');
    expect(offline['code']).toBe('SERVER_NOT_RUNNING');
    expect(String(offline['message'])).toContain('is not running');

    client.send('{broken');
    expect((await client.find((m) => m.type === 'error' && m['code'] === 'INVALID_MESSAGE'))['message']).toContain('JSON');
    client.send({ type: 'unknown' });
    client.send(JSON.stringify([1, 2]));
    client.send({ type: 'command' });
    client.socket.send(new Uint8Array([1, 2, 3]));
    await waitFor(() => client.messages.filter((m) => m.type === 'error' && m['code'] === 'INVALID_MESSAGE').length >= 5 || undefined);

    await env.services.manager.start(server.id);
    await env.waitState(server.id, 'online');
    client.send({ type: 'command', command: 'say hi\nstop', id: 'b' });
    const smuggle = await client.find((m) => m.type === 'error' && m['id'] === 'b');
    expect(smuggle['code']).toBe('INVALID_COMMAND');
    client.send({ type: 'ping' });
    await client.find((m) => m.type === 'pong');
    expect(client.socket.readyState).toBe(WebSocket.OPEN);
    expect(env.services.manager.status(server.id).state).toBe('online');
    await client.close();
  });

  it('rejects unknown servers before the upgrade with a plain 404', async () => {
    expect((await rawUpgrade(port, '/api/servers/00000000-0000-4000-8000-000000000000/console')).status).toBe(404);
    await expect(new Client(url('/api/servers/nope/console')).open()).rejects.toThrow();
  });

  it('removes its listeners when the client closes, terminates or vanishes', async () => {
    const server = await env.addServer();
    const { manager } = env.services;
    expect(manager.listenerCount(server.id)).toBe(0);
    const clients: Client[] = [];
    for (let i = 0; i < 20; i++) clients.push(await new Client(url(`/api/servers/${server.id}/console`)).open());
    expect(manager.listenerCount(server.id)).toBe(20);
    for (const client of clients.slice(0, 10)) await client.close();
    await waitFor(() => manager.listenerCount(server.id) === 10 || undefined);
    // abrupt: the TCP connection is dropped without a close frame
    for (let i = 0; i < 10; i++) await rawUpgrade(port, `/api/servers/${server.id}/console`);
    await waitFor(() => manager.listenerCount(server.id) === 10 || undefined);
    // the remaining open clients are closed by the shutdown of the app
    await env.app.close();
    await waitFor(() => manager.listenerCount(server.id) === 0 || undefined);
    await Promise.all(clients.slice(10).map((client) => waitFor(() => client.closeCode !== null || undefined)));
    await startEnv();
  });

  it('does not leak listeners over many connect/close cycles', async () => {
    const server = await env.addServer();
    for (let i = 0; i < 40; i++) {
      const client = await new Client(url(`/api/servers/${server.id}/console`)).open();
      await client.close();
    }
    await waitFor(() => env.services.manager.listenerCount(server.id) === 0 || undefined);
    expect(socketListeners()).toBe(0);
  });
});

describe('events socket', () => {
  it('delivers a snapshot and then status, install and metric events', async () => {
    const client = await new Client(url('/api/events')).open();
    const snapshot = await client.find((m) => m.type === 'snapshot');
    expect(snapshot['servers']).toEqual([]);
    expect(socketListeners()).toBe(1);

    const server = await env.addServer();
    await env.services.manager.start(server.id);
    await client.find((m) => m.type === 'server.status' && (m['status'] as { state: string }).state === 'starting');
    await client.find((m) => m.type === 'server.status' && (m['status'] as { state: string }).state === 'online');
    await client.find((m) => m.type === 'server.metrics' && m['serverId'] === server.id);

    const created = await env.call<{ server: { id: string } }>('POST', '/api/servers', { name: 'New', loader: 'vanilla', mcVersion: '1.21.1' });
    await client.find((m) => m.type === 'install.state' && m['serverId'] === created.body.server.id && m['installState'] === 'installed');
    await client.find((m) => m.type === 'install.progress');
    await client.find((m) => m.type === 'server.changed' && m['reason'] === 'created');

    const late = await new Client(url('/api/events')).open();
    const lateSnapshot = await late.find((m) => m.type === 'snapshot');
    expect(JSON.stringify(lateSnapshot['servers'])).toContain(server.id);

    await client.close();
    await late.close();
    await waitFor(() => socketListeners() === 0 || undefined);
  });

  it('answers malformed messages with an error and pings with a pong', async () => {
    const client = await new Client(url('/api/events')).open();
    client.send('not json');
    await client.find((m) => m.type === 'error');
    client.send({ type: 'ping' });
    await client.find((m) => m.type === 'pong');
    await client.close();
  });
});

describe('slow clients', () => {
  const fake = (bufferedAmount: number, readyState = 1): { target: SendTarget; sent: string[]; closed: Array<[number | undefined, string | undefined]> } => {
    const sent: string[] = [];
    const closed: Array<[number | undefined, string | undefined]> = [];
    const target = {
      readyState,
      bufferedAmount,
      send: (data: string) => void sent.push(data),
      close: (code?: number, reason?: string) => void closed.push([code, reason]),
    } as unknown as SendTarget;
    return { target, sent, closed };
  };

  it('sends normally while the buffer is small', () => {
    const { target, sent } = fake(100);
    expect(safeSend(target, { a: 1 })).toBe(true);
    expect(sent).toEqual(['{"a":1}']);
  });

  it('drops the message and closes the client once too much data is queued', () => {
    const { target, sent, closed } = fake(MAX_BUFFERED_BYTES + 1);
    expect(safeSend(target, { a: 1 })).toBe(false);
    expect(sent).toEqual([]);
    expect(closed).toEqual([[1013, 'Client too slow']]);
  });

  it('ignores sockets that are not open', () => {
    const { target, sent, closed } = fake(0, 3);
    expect(safeSend(target, { a: 1 })).toBe(false);
    expect(sent).toEqual([]);
    expect(closed).toEqual([]);
  });

  it('survives a send that throws', () => {
    const { target } = fake(0);
    (target as unknown as { send: () => void }).send = () => {
      throw new Error('broken');
    };
    expect(safeSend(target, { a: 1 })).toBe(false);
  });
});

describe('origin and authentication on upgrades', () => {
  it('rejects foreign origins for console and events with 403 and accepts matching ones', async () => {
    const server = await env.addServer();
    for (const path of [`/api/servers/${server.id}/console`, '/api/events']) {
      expect((await rawUpgrade(port, path, { Origin: 'http://evil.example' })).status, path).toBe(403);
      expect((await rawUpgrade(port, path, { Origin: 'null' })).status, path).toBe(403);
      expect((await rawUpgrade(port, path, { Origin: `http://127.0.0.1:${port}` })).status, path).toBe(101);
      expect((await rawUpgrade(port, path)).status, path).toBe(101);
    }
    await expect(new Client(url('/api/events'), { Origin: 'http://evil.example' }).open()).rejects.toThrow();
    const ok = await new Client(url('/api/events'), { Origin: `http://127.0.0.1:${port}` }).open();
    await ok.close();
  });

  it('honours the ALLOWED_ORIGINS allowlist for sockets', async () => {
    await env.close();
    await startEnv({ allowedOrigins: ['http://localhost:5173'] });
    expect((await rawUpgrade(port, '/api/events', { Origin: 'http://localhost:5173' })).status).toBe(101);
    expect((await rawUpgrade(port, '/api/events', { Origin: 'http://localhost:5174' })).status).toBe(403);
  });

  it('requires authentication for sockets when AUTH_TOKEN is set (cookie or bearer)', async () => {
    await env.close();
    await startEnv({ authToken: 'a-secret-token' });
    const server = await env.addServer();
    const path = `/api/servers/${server.id}/console`;
    expect((await rawUpgrade(port, path)).status).toBe(401);
    expect((await rawUpgrade(port, '/api/events')).status).toBe(401);
    expect((await rawUpgrade(port, path, { Authorization: 'Bearer wrong' })).status).toBe(401);
    expect((await rawUpgrade(port, path, { Authorization: 'Bearer a-secret-token' })).status).toBe(101);

    const login = await env.call('POST', '/api/auth/login', { token: 'a-secret-token' });
    const cookie = String(login.headers['set-cookie']).split(';')[0] ?? '';
    expect((await rawUpgrade(port, '/api/events', { Cookie: cookie })).status).toBe(101);
    const client = await new Client(url(path), { Cookie: cookie }).open();
    await client.find((m) => m.type === 'status');
    await client.close();
    await expect(new Client(url(path)).open()).rejects.toThrow();
  });
});

describe('server shutdown with open sockets', () => {
  it('closes connected clients when the app closes', async () => {
    const client = await new Client(url('/api/events')).open();
    await client.find((m) => m.type === 'snapshot');
    await env.app.close();
    await waitFor(() => client.closeCode !== null || undefined);
    await wait(10);
    await startEnv();
  });
});

describe('console socket input validation', () => {
  it('answers a bad history query with a plain HTTP 400 instead of upgrading', async () => {
    const server = await env.addServer();
    const base = `/api/servers/${server.id}/console`;
    for (const query of ['?history=abc', '?history=-1', '?history=2001', '?history=1.5']) {
      expect((await rawUpgrade(port, `${base}${query}`)).status, query).toBe(400);
    }
    await expect(new Client(url(`${base}?history=abc`)).open()).rejects.toThrow();
    expect((await rawUpgrade(port, `${base}?history=5`)).status).toBe(101);
    expect((await rawUpgrade(port, base)).status).toBe(101);
    expect((await rawUpgrade(port, '/api/servers/unknown/console?history=abc')).status).toBe(400);
    expect((await rawUpgrade(port, '/api/servers/unknown/console')).status).toBe(404);
  });

  it('keeps the process alive and serving after bad upgrade requests', async () => {
    const server = await env.addServer();
    const uncaught: unknown[] = [];
    const record = (error: unknown): void => {
      uncaught.push(error);
    };
    process.on('uncaughtException', record);
    try {
      await rawUpgrade(port, `/api/servers/${server.id}/console?history=abc`);
      await wait(50);
    } finally {
      process.off('uncaughtException', record);
    }
    expect(uncaught).toEqual([]);
    expect((await env.call('GET', '/api/health')).status).toBe(200);
  });
});

describe('upgrades with encoded paths and host checks', () => {
  it('requires authentication for percent-encoded socket paths', async () => {
    await env.close();
    await startEnv({ authToken: 'a-secret-token' });
    const server = await env.addServer();
    const bearer = { Authorization: 'Bearer a-secret-token' };
    for (const path of ['/%61pi/events', '/api/%65vents', `/%61pi/servers/${server.id}/console`, `/api/servers/${server.id}/%63onsole`]) {
      expect((await rawUpgrade(port, path)).status, path).toBe(401);
      expect((await rawUpgrade(port, path, bearer)).status, path).toBe(101);
    }
  });

  it('rejects a foreign Host on upgrades with 403, also with a matching Origin', async () => {
    const server = await env.addServer();
    for (const path of ['/api/events', `/api/servers/${server.id}/console`]) {
      expect((await rawUpgrade(port, path, { Host: 'evil.example', Origin: 'http://evil.example' })).status, path).toBe(403);
      expect((await rawUpgrade(port, path, { Host: 'evil.example:3000' })).status, path).toBe(403);
      expect((await rawUpgrade(port, path, { Host: `localhost:${port}` })).status, path).toBe(101);
    }
  });
});

describe('session lifecycle on open sockets', () => {
  const TOKEN = 'a-secret-token';
  const bearer = { Authorization: `Bearer ${TOKEN}` };
  const cookieOf = (headers: Record<string, unknown>): string => {
    const header = headers['set-cookie'];
    return (Array.isArray(header) ? String(header[0]) : String(header)).split(';')[0] ?? '';
  };

  it('closes only the signed-out session sockets on logout and delete-session, and closes every socket on logout-all', async () => {
    await env.close();
    await startEnv({ authToken: TOKEN });
    const server = await env.addServer();

    const cookieA = cookieOf((await env.call('POST', '/api/auth/login', { token: TOKEN })).headers);
    const cookieB = cookieOf((await env.call('POST', '/api/auth/login', { token: TOKEN })).headers);
    const cookieC = cookieOf((await env.call('POST', '/api/auth/login', { token: TOKEN })).headers);

    const eventsA = await new Client(url('/api/events'), { Cookie: cookieA }).open();
    const consoleA = await new Client(url(`/api/servers/${server.id}/console`), { Cookie: cookieA }).open();
    const eventsB = await new Client(url('/api/events'), { Cookie: cookieB }).open();
    const eventsC = await new Client(url('/api/events'), { Cookie: cookieC }).open();
    const bearerEvents = await new Client(url('/api/events'), bearer).open();

    // POST /api/auth/logout closes exactly session A's open sockets with 4401
    expect((await env.call('POST', '/api/auth/logout', undefined, { cookie: cookieA })).status).toBe(200);
    await waitFor(() => (eventsA.closeCode !== null && consoleA.closeCode !== null) || undefined);
    expect(eventsA.closeCode).toBe(4401);
    expect(consoleA.closeCode).toBe(4401);

    // other browsers and the bearer socket stay open
    for (const live of [eventsB, eventsC, bearerEvents]) {
      expect(live.closeCode).toBeNull();
      live.send({ type: 'ping' });
      await live.find((m) => m.type === 'pong');
    }

    // DELETE /api/auth/sessions/:id closes only session B's sockets
    const sessions = (await env.call<{ sessions: SessionView[] }>('GET', '/api/auth/sessions', undefined, { cookie: cookieC })).body.sessions;
    const sessionB = sessions.find((entry) => !entry.current);
    expect(sessionB).toBeDefined();
    expect((await env.call('DELETE', `/api/auth/sessions/${sessionB?.id}`, undefined, { cookie: cookieC })).status).toBe(204);
    await waitFor(() => eventsB.closeCode !== null || undefined);
    expect(eventsB.closeCode).toBe(4401);
    expect(eventsC.closeCode).toBeNull();
    expect(bearerEvents.closeCode).toBeNull();

    // POST /api/auth/logout-all closes every open socket, bearer ones included; the bearer client can reconnect
    expect((await env.call('POST', '/api/auth/logout-all', undefined, { cookie: cookieC })).status).toBe(200);
    await waitFor(() => (eventsC.closeCode !== null && bearerEvents.closeCode !== null) || undefined);
    expect(eventsC.closeCode).toBe(4401);
    expect(bearerEvents.closeCode).toBe(4401);
    const reconnected = await new Client(url('/api/events'), bearer).open();
    reconnected.send({ type: 'ping' });
    await reconnected.find((m) => m.type === 'pong');
    await reconnected.close();
  });

  it('closes expired session sockets on the heartbeat without extending the session, while bearer sockets stay open', async () => {
    let now = 1_000_000;
    await env.close();
    await startEnv({ authToken: TOKEN, wsHeartbeatMs: 120, authOptions: { now: () => now } });

    const cookie = cookieOf((await env.call('POST', '/api/auth/login', { token: TOKEN })).headers);
    const before = (await env.services.auth.listSessions())[0];
    expect(before).toBeDefined();

    const sessionClient = await new Client(url('/api/events'), { Cookie: cookie }).open();
    const bearerClient = await new Client(url('/api/events'), bearer).open();

    // advance well past the 1-hour touch threshold and let several heartbeats fire
    now += 2 * 3_600_000;
    await wait(320);
    expect(sessionClient.closeCode).toBeNull();
    expect(bearerClient.closeCode).toBeNull();
    // heartbeat liveness checks must not extend lastSeenAt or expiresAt
    const mid = (await env.services.auth.listSessions())[0];
    expect(mid?.lastSeenAt).toBe(before?.lastSeenAt);
    expect(mid?.expiresAt).toBe(before?.expiresAt);

    // advance past the original expiry: the next heartbeat closes the session socket with 4401
    now = (before?.expiresAt ?? now) + 1;
    await waitFor(() => sessionClient.closeCode !== null || undefined);
    expect(sessionClient.closeCode).toBe(4401);

    // bearer socket stays open across heartbeats
    await wait(200);
    expect(bearerClient.closeCode).toBeNull();
    bearerClient.send({ type: 'ping' });
    await bearerClient.find((m) => m.type === 'pong');
    await bearerClient.close();
  });

  it('limits wrong access tokens of an address in the WebSocket setup too', async () => {
    await env.close();
    await startEnv({ authToken: TOKEN, config: { trustProxy: ['127.0.0.1'] } });
    const attempt = async (token: string): Promise<number> => (await rawUpgrade(port, '/api/events', { authorization: `Bearer ${token}`, 'x-forwarded-for': '203.0.113.90' })).status;
    for (let i = 0; i < 5; i++) expect(await attempt('not-the-token-1')).toBe(401);
    expect(await attempt(TOKEN)).toBe(429);
  });

  it('refuses console commands on an expired session and closes the socket with 4401', async () => {
    let now = 1_000_000;
    await env.close();
    // long heartbeat so the command arrives before any heartbeat runs
    await startEnv({ authToken: TOKEN, wsHeartbeatMs: 60_000, authOptions: { now: () => now } });
    const server = await env.addServer();
    await env.services.manager.start(server.id);
    await env.waitState(server.id, 'online');

    const cookie = cookieOf((await env.call('POST', '/api/auth/login', { token: TOKEN })).headers);
    const client = await new Client(url(`/api/servers/${server.id}/console`), { Cookie: cookie }).open();
    await client.find((m) => m.type === 'history');

    // expire the session without triggering any HTTP route
    now += SESSION_IDLE_MS + 1;
    client.send({ type: 'command', command: 'say must-not-run', id: 'expired-cmd' });
    await waitFor(() => client.closeCode !== null || undefined);
    expect(client.closeCode).toBe(4401);
    expect(client.messages.some((m) => m.type === 'ack')).toBe(false);

    await wait(50);
    const lines = env.services.manager.history(server.id, 200);
    expect(lines.some((line) => line.text.includes('must-not-run'))).toBe(false);
    const activity = await env.call<ActivityPage>('GET', '/api/activity', undefined, bearer);
    expect(activity.body.entries.some((entry) => entry.action === 'console.command')).toBe(false);
  });

  it('keeps sockets open across heartbeats when no login is configured', async () => {
    await env.close();
    await startEnv({ wsHeartbeatMs: 120 });
    const server = await env.addServer();
    await env.services.manager.start(server.id);
    await env.waitState(server.id, 'online');

    const events = await new Client(url('/api/events')).open();
    const consoleClient = await new Client(url(`/api/servers/${server.id}/console`)).open();
    await wait(320);
    expect(events.closeCode).toBeNull();
    expect(consoleClient.closeCode).toBeNull();
    consoleClient.send({ type: 'command', command: 'say open-mode', id: 'ok1' });
    await consoleClient.find((m) => m.type === 'ack' && m['id'] === 'ok1');

    await events.close();
    await consoleClient.close();
  });

  it('closes open console and events sockets with 4401 when the first password is set', async () => {
    const server = await env.addServer();
    const events = await new Client(url('/api/events')).open();
    const consoleClient = await new Client(url(`/api/servers/${server.id}/console`)).open();
    await events.find((m) => m.type === 'snapshot');
    await consoleClient.find((m) => m.type === 'history');

    const res = await env.call('POST', '/api/auth/password', { newPassword: 'first-owner-password' });
    expect(res.status).toBe(200);
    await waitFor(() => (events.closeCode !== null && consoleClient.closeCode !== null) || undefined);
    expect(events.closeCode).toBe(4401);
    expect(consoleClient.closeCode).toBe(4401);

    // unauthenticated upgrades are refused now, while the new session cookie works
    expect((await rawUpgrade(port, '/api/events')).status).toBe(401);
    expect((await rawUpgrade(port, `/api/servers/${server.id}/console`)).status).toBe(401);
    const freshCookie = cookieOf(res.headers);
    const authed = await new Client(url('/api/events'), { Cookie: freshCookie }).open();
    await authed.find((m) => m.type === 'snapshot');
    await authed.close();
  });

  it('closes sockets opened without a login on heartbeat and refuses commands once a password is stored externally', async () => {
    const FAST = { N: 1024, r: 8, p: 1 };
    await env.close();
    await startEnv({ wsHeartbeatMs: 120 });
    const server = await env.addServer();

    const events = await new Client(url('/api/events')).open();
    const consoleClient = await new Client(url(`/api/servers/${server.id}/console`)).open();
    await events.find((m) => m.type === 'snapshot');
    await consoleClient.find((m) => m.type === 'history');

    // password written straight to the database (like the CLI reset) without hitting an HTTP route
    await new PasswordStore(env.t.db).save(await hashPassword('external-password-1', FAST));
    await waitFor(() => (events.closeCode !== null && consoleClient.closeCode !== null) || undefined);
    expect(events.closeCode).toBe(4401);
    expect(consoleClient.closeCode).toBe(4401);

    // with a long heartbeat, an incoming console command checks liveness, refuses execution and closes with 4401
    await env.close();
    await startEnv({ wsHeartbeatMs: 60_000 });
    const server2 = await env.addServer();
    await env.services.manager.start(server2.id);
    await env.waitState(server2.id, 'online');
    const openConsole = await new Client(url(`/api/servers/${server2.id}/console`)).open();
    await openConsole.find((m) => m.type === 'history');

    await new PasswordStore(env.t.db).save(await hashPassword('external-password-2', FAST));
    openConsole.send({ type: 'command', command: 'say must-not-run', id: 'open-cmd' });
    await waitFor(() => openConsole.closeCode !== null || undefined);
    expect(openConsole.closeCode).toBe(4401);
    expect(openConsole.messages.some((m) => m.type === 'ack')).toBe(false);
    await wait(50);
    expect(env.services.manager.history(server2.id, 200).some((line) => line.text.includes('must-not-run'))).toBe(false);
  });
});
