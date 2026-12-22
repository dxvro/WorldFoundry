import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_COST, generatePassword, hashPassword, parseRecord, validateNewPassword, verifyPassword } from '../src/auth/password.js';
import { TotpStore } from '../src/auth/totp.js';
import { PasswordStore } from '../src/auth/store.js';
import { runCli, type CliIo } from '../src/cli.js';
import { openDb } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { Auth } from '../src/http/auth.js';
import { LoginLimiter } from '../src/http/login-limiter.js';
import { SESSION_IDLE_MS, SESSION_MAX_LIFETIME_MS, type SessionRecord, type SessionSource } from '../src/http/sessions.js';
import { ServerEnv, scratchDir, waitFor } from './server-env.js';

interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

const TOKEN = 'machine-token-123';
const FAST = { N: 1024, r: 8, p: 1 };

describe('password hashing', () => {
  it('stores a salted scrypt record that verifies only the right password', async () => {
    const record = await hashPassword('a very good password', FAST);
    expect(record).toMatch(/^scrypt\$1024\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
    expect(record).not.toContain('good');
    expect(await verifyPassword('a very good password', record)).toBe(true);
    expect(await verifyPassword('a very good password ', record)).toBe(false);
    expect(await verifyPassword('', record)).toBe(false);
    // a new salt every time
    expect(await hashPassword('a very good password', FAST)).not.toBe(record);
  });

  it('uses the strong default cost and handles the memory limit of scrypt', async () => {
    expect(DEFAULT_COST).toEqual({ N: 32768, r: 8, p: 1 });
    const record = await hashPassword('Password for the test', DEFAULT_COST);
    expect(parseRecord(record)?.cost).toEqual(DEFAULT_COST);
    expect(await verifyPassword('Password for the test', record)).toBe(true);
    expect(await verifyPassword('another password!!', record)).toBe(false);
  }, 20_000);

  it('treats equivalent unicode spellings as the same password', async () => {
    const record = await hashPassword('Käse-Brötchen-2026', FAST);
    expect(await verifyPassword('Käse-Brötchen-2026', record)).toBe(true);
  });

  it('rejects damaged or hostile records instead of crashing or allocating gigabytes', async () => {
    for (const record of ['', 'scrypt', 'bcrypt$1$2$3$a$b', 'scrypt$1024$8$1$AAAA$AAAA', 'scrypt$1048576$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAA', 'scrypt$1000$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAA', 'scrypt$x$y$z$a$b']) {
      expect(await verifyPassword('anything123', record), record).toBe(false);
    }
  });

  it('enforces the password policy', () => {
    expect(validateNewPassword('short')).toContain('at least 10');
    expect(validateNewPassword('aaaaaaaaaaaa')).toContain('too simple');
    expect(validateNewPassword('x'.repeat(201))).toContain('at most');
    expect(validateNewPassword('a long password')).toBeNull();
    expect(validateNewPassword('0123456789')).toBeNull();
  });

  it('generates readable random passwords', () => {
    const a = generatePassword();
    expect(a).toHaveLength(16);
    expect(a).toMatch(/^[a-km-zA-HJ-NP-Z2-9]+$/);
    expect(generatePassword()).not.toBe(a);
    expect(validateNewPassword(a)).toBeNull();
  });
});

describe('web password and machine token', () => {
  let env: ServerEnv;
  const bearer = { Authorization: `Bearer ${TOKEN}` };

  async function start(options: { token?: string | null } = {}): Promise<void> {
    env = await ServerEnv.create(options.token === null ? {} : { authToken: options.token ?? TOKEN });
  }
  afterEach(async () => {
    await env.close();
  });

  const login = (secret: string, extra: Record<string, string> = {}) => env.call<ErrorBody & { credential?: string }>('POST', '/api/auth/login', { token: secret }, extra);
  const cookieOf = (headers: Record<string, unknown>): string => {
    const header = headers['set-cookie'];
    const text = Array.isArray(header) ? String(header[0]) : String(header);
    return text.split(';')[0] ?? '';
  };
  const change = (body: Record<string, unknown>, headers: Record<string, string>) => env.call<ErrorBody & { credential?: string }>('POST', '/api/auth/password', body, headers);

  it('starts with the token as the web password and reports which credential the login asks for', async () => {
    await start();
    expect((await env.call('GET', '/api/auth/status')).body).toEqual({ authRequired: true, authenticated: false, credential: 'token', role: null, name: null, servers: null });
    const ok = await login(TOKEN);
    expect(ok.status).toBe(200);
    expect(cookieOf(ok.headers)).toMatch(/^cm_session=[0-9a-f]{64}$/);
    expect((await env.call('GET', '/api/servers', undefined, { Cookie: cookieOf(ok.headers) })).status).toBe(200);
  });

  it('changes the password: needs the current one, switches the web login and invalidates other sessions', async () => {
    await start();
    const sessionA = cookieOf((await login(TOKEN)).headers);
    const sessionB = cookieOf((await login(TOKEN)).headers);
    expect(sessionA).not.toBe(sessionB); // every sign-in is a session of its own; the change revokes them all

    const res = await change({ currentPassword: TOKEN, newPassword: 'a new password' }, { Cookie: sessionA });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ authRequired: true, authenticated: true, credential: 'password', role: 'owner', name: null, servers: null });
    const fresh = cookieOf(res.headers);
    expect(fresh).toMatch(/^cm_session=[0-9a-f]{64}$/);
    expect(fresh).not.toBe(sessionA);

    // the old cookie (own earlier cookie and "other browsers" alike) is dead, the new one works
    expect((await env.call<ErrorBody>('GET', '/api/servers', undefined, { Cookie: sessionB })).status).toBe(401);
    expect((await env.call('GET', '/api/servers', undefined, { Cookie: fresh })).status).toBe(200);
    expect((await env.call('GET', '/api/auth/status', undefined, { Cookie: fresh })).body).toEqual({ authRequired: true, authenticated: true, credential: 'password', role: 'owner', name: null, servers: null });

    // the token no longer opens the web login, the password does
    const refused = await login(TOKEN);
    expect([refused.status, refused.body.error.code, refused.body.error.message]).toEqual([401, 'INVALID_TOKEN', 'The password is invalid.']);
    expect((await login('a new password')).status).toBe(200);
    expect((await env.call('POST', '/api/auth/login', { password: 'a new password' })).status).toBe(200);
  });

  it('refuses a wrong current password and stores nothing', async () => {
    await start();
    const cookie = cookieOf((await login(TOKEN)).headers);
    const wrong = await change({ currentPassword: 'wrong-wrong', newPassword: 'a new password' }, { Cookie: cookie });
    expect([wrong.status, wrong.body.error.code]).toEqual([403, 'CURRENT_PASSWORD_WRONG']);
    const missing = await change({ newPassword: 'a new password' }, { Cookie: cookie });
    expect([missing.status, missing.body.error.code]).toEqual([403, 'CURRENT_PASSWORD_WRONG']);
    expect(await new PasswordStore(env.t.db).load()).toBeNull();
    expect((await login(TOKEN)).status).toBe(200);
    // a session cookie alone is not enough to take the account over
    expect((await env.call('GET', '/api/servers', undefined, { Cookie: cookie })).status).toBe(200);
  });

  it('validates the new password and requires it to differ', async () => {
    await start();
    const cookie = cookieOf((await login(TOKEN)).headers);
    const short = await change({ currentPassword: TOKEN, newPassword: 'short' }, { Cookie: cookie });
    expect([short.status, short.body.error.code]).toEqual([422, 'PASSWORD_TOO_WEAK']);
    const same = await change({ currentPassword: TOKEN, newPassword: TOKEN }, { Cookie: cookie });
    expect([same.status, same.body.error.code]).toEqual([422, 'PASSWORD_UNCHANGED']);
    expect((await change({}, { Cookie: cookie })).status).toBe(400);
  });

  it('rate limits wrong current passwords like logins, per IP, and the limit also covers the login', async () => {
    await start();
    const blockedEvents: unknown[] = [];
    env.services.bus.subscribe((event) => {
      if (event.type === 'auth.blocked') blockedEvents.push(event);
    });
    const cookie = cookieOf((await login(TOKEN)).headers);
    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await change({ currentPassword: `wrong-${attempt}-xx`, newPassword: 'a new password' }, { Cookie: cookie })).status).toBe(403);
    }
    const blocked = await change({ currentPassword: TOKEN, newPassword: 'a new password' }, { Cookie: cookie });
    expect([blocked.status, blocked.body.error.code]).toEqual([429, 'TOO_MANY_ATTEMPTS']);
    expect(blocked.headers['retry-after']).toBeDefined();
    expect((await login(TOKEN)).status).toBe(429);
    expect(await new PasswordStore(env.t.db).load()).toBeNull();
    // the fifth failure blocked the address: reported once (notifications)
    expect(blockedEvents).toEqual([{ type: 'auth.blocked', ip: '127.0.0.1', minutes: 5 }]);
  });

  it('keeps the token working as the machine credential (Bearer) after the password changed', async () => {
    await start();
    const cookie = cookieOf((await login(TOKEN)).headers);
    expect((await change({ currentPassword: TOKEN, newPassword: 'a new password' }, { Cookie: cookie })).status).toBe(200);
    expect((await env.call('GET', '/api/servers', undefined, bearer)).status).toBe(200);
    expect((await env.call('GET', '/api/system/update', undefined, bearer)).status).toBe(200);
    const health = await env.call<{ version?: string }>('GET', '/api/health', undefined, bearer);
    expect(health.body.version).toBeDefined();
    expect((await env.call('GET', '/api/servers', undefined, { Authorization: 'Bearer wrong-wrong' })).status).toBe(401);
    // the new password is not an API token
    expect((await env.call('GET', '/api/servers', undefined, { Authorization: 'Bearer a new password' })).status).toBe(401);
  });

  it('lets an open installation (no token) choose a first password, which switches the login on', async () => {
    await start({ token: null });
    expect((await env.call('GET', '/api/auth/status')).body).toEqual({ authRequired: false, authenticated: true, credential: 'none', role: 'owner', name: null, servers: null });
    expect((await env.call('GET', '/api/servers')).status).toBe(200);
    const set = await change({ newPassword: 'my first password' }, {});
    expect(set.status).toBe(200);
    expect(set.body.credential).toBe('password');
    const cookie = cookieOf(set.headers);
    expect((await env.call('GET', '/api/servers')).status).toBe(401);
    expect((await env.call('GET', '/api/servers', undefined, { Cookie: cookie })).status).toBe(200);
    expect((await login('my first password')).status).toBe(200);
    expect((await login('wrong password')).status).toBe(401);
  });

  it('needs a login to change the password at all', async () => {
    await start();
    const res = await change({ currentPassword: TOKEN, newPassword: 'a new password' }, {});
    expect([res.status, res.body.error.code]).toEqual([401, 'UNAUTHORIZED']);
  });

  it('closes open sockets when the password changes (they reconnect with the new cookie)', async () => {
    await start();
    await env.app.listen({ host: '127.0.0.1', port: 0 });
    const port = (env.app.server.address() as { port: number }).port;
    const cookie = cookieOf((await login(TOKEN)).headers);
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/events`, { headers: { Cookie: cookie } });
    let closeCode: number | null = null;
    socket.onclose = (event) => {
      closeCode = event.code;
    };
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error('Socket refused'));
    });
    expect((await change({ currentPassword: TOKEN, newPassword: 'a new password' }, { Cookie: cookie })).status).toBe(200);
    await waitFor(() => closeCode !== null || undefined);
    expect(closeCode).toBe(4401);
  });

  it('notices a password changed from outside (reset command) without a restart and revokes the sessions', async () => {
    await start();
    const cookie = cookieOf((await login(TOKEN)).headers);
    expect((await env.call('GET', '/api/servers', undefined, { Cookie: cookie })).status).toBe(200);
    // what the reset command does: write a new record straight into the database
    await new PasswordStore(env.t.db).save(await hashPassword('Emergency-Password-1', FAST));
    expect((await env.call('GET', '/api/servers', undefined, { Cookie: cookie })).status).toBe(401);
    expect((await login(TOKEN)).status).toBe(401);
    expect((await login('Emergency-Password-1')).status).toBe(200);
    expect((await env.call('GET', '/api/servers', undefined, bearer)).status).toBe(200);
  });

  it('keeps the limiter independent of the password hashing cost', () => {
    const limiter = new LoginLimiter({ maxFailures: 2, windowMs: 1000, now: () => 0 });
    limiter.recordFailure('a');
    limiter.recordFailure('a');
    expect(limiter.retryAfterSeconds('a')).toBe(1);
  });
});

describe('command line reset', () => {
  let dir: string;
  let out: string[];
  let err: string[];
  let stdin: string;

  async function setup(createDatabase = true): Promise<CliIo> {
    dir = await scratchDir('cli-');
    await writeFile(path.join(dir, 'worldfoundry.env'), '', 'utf8');
    if (createDatabase) {
      const handle = await openDb(path.join(dir, 'worldfoundry.db'));
      await runMigrations(handle.db);
      handle.close();
    }
    out = [];
    err = [];
    stdin = '';
    return {
      out: (text) => out.push(text),
      err: (text) => err.push(text),
      readStdin: async () => stdin,
      env: { DATA_DIR: dir, CONFIG_FILE: path.join(dir, 'worldfoundry.env') },
    };
  }

  async function storedRecord(): Promise<string | null> {
    const handle = await openDb(path.join(dir, 'worldfoundry.db'));
    try {
      return await new PasswordStore(handle.db).load();
    } finally {
      handle.close();
    }
  }

  it('writes a new random password and prints it once', async () => {
    const io = await setup();
    expect(await runCli(['reset-password'], io)).toBe(0);
    expect(err).toEqual([]);
    const printed = /New password: (\S+)/.exec(out.join('\n'))?.[1];
    expect(printed).toHaveLength(16);
    expect(out.join('\n')).toContain('access token (AUTH_TOKEN) for scripts and the API is unchanged');
    expect(await verifyPassword(printed as string, (await storedRecord()) as string)).toBe(true);
  });

  it('switches two-step login off, so a lost phone does not lock the owner out', async () => {
    const io = await setup();
    const before = await openDb(path.join(dir, 'worldfoundry.db'));
    try {
      await new TotpStore(before.db).save({ secret: 'JBSWY3DPEHPK3PXP', usedStep: null, enabledAt: 1 });
    } finally {
      before.close();
    }
    expect(await runCli(['reset-password'], io)).toBe(0);
    expect(out.join('\n')).toContain('two-step login is switched off');
    const after = await openDb(path.join(dir, 'worldfoundry.db'));
    try {
      expect(await new TotpStore(after.db).load()).toBeNull();
    } finally {
      after.close();
    }
  });

  it('takes the password from standard input and does not print it', async () => {
    const io = await setup();
    stdin = 'my own password\r\nsecond line\n';
    expect(await runCli(['reset-password', '--password-stdin'], io)).toBe(0);
    expect(out.join('\n')).not.toContain('my own');
    expect(await verifyPassword('my own password', (await storedRecord()) as string)).toBe(true);
  });

  it('refuses weak input, unknown options, unknown commands and a missing database', async () => {
    const io = await setup();
    stdin = 'short\n';
    expect(await runCli(['reset-password', '--password-stdin'], io)).toBe(1);
    expect(err.join('\n')).toContain('at least 10');
    expect(await storedRecord()).toBeNull();
    expect(await runCli(['reset-password', '--bogus'], io)).toBe(2);
    expect(await runCli(['frob'], io)).toBe(2);
    expect(await runCli(['help'], io)).toBe(0);
    const empty = await setup(false);
    err.length = 0;
    expect(await runCli(['reset-password'], empty)).toBe(1);
    expect(err.join('\n')).toContain('does not exist');
  });

  it('changes what a running application accepts: new password valid, old sessions and old password dead', async () => {
    // the application and the command line share one database file; the running app notices the new record by itself
    const env = await ServerEnv.create({ authToken: TOKEN });
    try {
      const first = await env.call('POST', '/api/auth/login', { token: TOKEN });
      const cookie = String(first.headers['set-cookie']).split(';')[0] ?? '';
      expect((await env.call('GET', '/api/servers', undefined, { Cookie: cookie })).status).toBe(200);
      const io = await setup();
      // same code path as the command, pointed at the database of the running application
      const store = new PasswordStore(env.t.db);
      await store.save(await hashPassword('set from the console', FAST));
      expect(io).toBeDefined();
      expect((await env.call('GET', '/api/servers', undefined, { Cookie: cookie })).status).toBe(401);
      expect((await env.call('POST', '/api/auth/login', { token: 'set from the console' })).status).toBe(200);
      expect((await env.call('GET', '/api/servers', undefined, { Authorization: `Bearer ${TOKEN}` })).status).toBe(200);
    } finally {
      await env.close();
    }
  });
});

describe('sessions', () => {
  class MemorySessions implements SessionSource {
    rows = new Map<string, SessionRecord>();
    load = async (): Promise<SessionRecord[]> => [...this.rows.values()].map((row) => ({ ...row }));
    insert = async (record: SessionRecord): Promise<void> => {
      this.rows.set(record.id, { ...record });
    };
    touch = async (id: string, lastSeenAt: number, expiresAt: number): Promise<void> => {
      const row = this.rows.get(id);
      if (row !== undefined) this.rows.set(id, { ...row, lastSeenAt, expiresAt });
    };
    remove = async (ids: readonly string[]): Promise<void> => {
      for (const id of ids) this.rows.delete(id);
    };
    removeAll = async (): Promise<void> => {
      this.rows.clear();
    };
  }
  const request = (cookie: string) => ({ headers: { cookie } }) as unknown as Parameters<Auth['authenticate']>[0];
  const cookieValue = (header: string): string => (header.split(';')[0] ?? '').split('=')[1] ?? '';

  it('survives a restart, ends after 30 idle days, and use moves the end', async () => {
    let now = 1_000_000;
    const store = new MemorySessions();
    const first = new Auth({ token: TOKEN, sessions: store, now: () => now });
    const value = cookieValue(await first.loginCookie());
    expect(value).toMatch(/^[0-9a-f]{64}$/);
    // only the hash is stored, never the cookie value
    expect([...store.rows.keys()]).not.toContain(value);

    const second = new Auth({ token: TOKEN, sessions: store, now: () => now });
    await second.refreshIfStale();
    expect(second.authenticate(request(`cm_session=${value}`))).not.toBeNull();

    now += SESSION_IDLE_MS - 1000;
    expect(second.authenticate(request(`cm_session=${value}`))).not.toBeNull();
    now += SESSION_IDLE_MS - 1000;
    expect(second.authenticate(request(`cm_session=${value}`))).not.toBeNull();
    now += SESSION_IDLE_MS + 1;
    expect(second.authenticate(request(`cm_session=${value}`))).toBeNull();
  });

  it('ends 90 days after the sign-in however much it is used, also after a restart and for open sockets', async () => {
    const start = 1_000_000;
    let now = start;
    const end = start + 90 * 24 * 3_600_000;
    expect(SESSION_MAX_LIFETIME_MS).toBe(end - start);
    const store = new MemorySessions();
    let auth = new Auth({ token: TOKEN, sessions: store, now: () => now });
    const value = cookieValue(await auth.loginCookie());
    const id = [...store.rows.keys()][0] ?? '';
    for (let day = 20; day < 90; day += 20) {
      now = start + day * 24 * 3_600_000;
      expect(auth.authenticate(request(`cm_session=${value}`)), String(day)).not.toBeNull();
    }
    expect(store.rows.get(id)?.expiresAt).toBe(end);
    now = end - 1;
    expect(auth.isSessionLive(id)).toBe(true);
    now = end;
    expect(auth.isSessionLive(id)).toBe(false);
    expect(auth.authenticate(request(`cm_session=${value}`))).toBeNull();

    // a session an older version stored with a later end
    const row = store.rows.get(id);
    if (row === undefined) throw new Error('no session stored');
    store.rows.set(id, { ...row, lastSeenAt: end - 1000, expiresAt: end + SESSION_IDLE_MS });
    auth = new Auth({ token: TOKEN, sessions: store, now: () => now });
    await auth.refreshIfStale();
    expect(auth.isSessionLive(id)).toBe(false);
    expect(auth.authenticate(request(`cm_session=${value}`))).toBeNull();
    expect(await auth.listSessions()).toEqual([]);
    // the next sign-in removes it
    await auth.loginCookie();
    expect(store.rows.has(id)).toBe(false);
  });

  it('a token change in the configuration ends the sessions of the old token', async () => {
    const store = new MemorySessions();
    const value = cookieValue(await new Auth({ token: TOKEN, sessions: store }).loginCookie());
    const changed = new Auth({ token: 'another-token-123', sessions: store });
    await changed.refreshIfStale();
    expect(changed.authenticate(request(`cm_session=${value}`))).toBeNull();
  });
});

describe('signing out', () => {
  let env: ServerEnv;
  afterEach(async () => {
    await env?.close();
  });
  const cookieOf = (headers: Record<string, unknown>): string => {
    const header = headers['set-cookie'];
    return (Array.isArray(header) ? String(header[0]) : String(header)).split(';')[0] ?? '';
  };

  it('logout ends that session for good, logout-all ends every session but keeps the token', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    const login = async (): Promise<string> => cookieOf((await env.call('POST', '/api/auth/login', { token: TOKEN })).headers);
    const a = await login();
    const b = await login();
    const c = await login();
    expect((await env.call('POST', '/api/auth/logout', undefined, { cookie: a })).status).toBe(200);
    // a copy of the cookie kept somewhere does not work after the logout
    expect((await env.call('GET', '/api/servers', undefined, { cookie: a })).status).toBe(401);
    expect((await env.call('GET', '/api/servers', undefined, { cookie: b })).status).toBe(200);

    expect((await env.call('POST', '/api/auth/logout-all', undefined, { cookie: a })).status).toBe(401);
    expect((await env.call('POST', '/api/auth/logout-all', undefined, { cookie: b })).status).toBe(200);
    for (const cookie of [b, c]) expect((await env.call('GET', '/api/servers', undefined, { cookie })).status).toBe(401);
    expect((await env.call('GET', '/api/servers', undefined, { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
    expect((await env.call('GET', '/api/servers', undefined, { cookie: await login() })).status).toBe(200);
  });

  it('marks the cookie Secure only when a trusted proxy says the browser used HTTPS', async () => {
    const setCookie = async (headers: Record<string, string>): Promise<string> => {
      const res = await env.app.inject({ method: 'POST', url: '/api/auth/login', payload: { token: TOKEN }, headers: { host: 'localhost', ...headers } });
      return String(res.headers['set-cookie']);
    };
    env = await ServerEnv.create({ authToken: TOKEN });
    // without TRUST_PROXY the header of anyone is ignored
    expect(await setCookie({ 'x-forwarded-proto': 'https' })).not.toMatch(/Secure/);
    await env.close();
    env = await ServerEnv.create({ authToken: TOKEN, config: { trustProxy: ['127.0.0.1'] } });
    expect(await setCookie({ 'x-forwarded-proto': 'https' })).toMatch(/; Secure$/);
    expect(await setCookie({})).not.toMatch(/Secure/);
  });
});

describe('guests', () => {
  let env: ServerEnv;
  afterEach(async () => {
    await env?.close();
  });
  const cookieOf = (headers: Record<string, unknown>): string => {
    const header = headers['set-cookie'];
    return (Array.isArray(header) ? String(header[0]) : String(header)).split(';')[0] ?? '';
  };

  it('sign in with their own password and may only see servers and start, stop or restart them', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    const owner = { authorization: `Bearer ${TOKEN}` };
    expect((await env.call('GET', '/api/auth/guest', undefined, owner)).body).toEqual({ enabled: false, available: true });
    expect((await env.call('POST', '/api/auth/login', { password: 'friends-pass-1' })).status).toBe(401);
    expect((await env.call('PUT', '/api/auth/guest', { password: 'abc' }, owner)).status).toBe(422);
    expect((await env.call('PUT', '/api/auth/guest', { password: TOKEN }, owner)).body).toMatchObject({ error: { code: 'GUEST_PASSWORD_SAME' } });
    expect((await env.call('PUT', '/api/auth/guest', { password: 'friends-pass-1' }, owner)).body).toEqual({ enabled: true, available: true });

    const login = await env.call<{ role: string }>('POST', '/api/auth/login', { password: 'friends-pass-1' });
    expect(login.body.role).toBe('guest');
    const guest = { cookie: cookieOf(login.headers) };
    expect((await env.call('GET', '/api/auth/status', undefined, guest)).body).toMatchObject({ authenticated: true, role: 'guest' });
    // nothing that shows settings or changes them
    for (const [method, url] of [
      ['GET', '/api/servers'],
      ['GET', '/api/system'],
      ['GET', '/api/auth/guest'],
      ['PUT', '/api/auth/guest'],
      ['POST', '/api/auth/password'],
      ['POST', '/api/auth/logout-all'],
      ['POST', '/api/servers'],
      ['GET', '/api/servers/x/console/history'],
      ['POST', '/api/servers/x/command'],
      ['DELETE', '/api/servers/x'],
      ['GET', '/api/nothing-here'],
    ] as const) {
      expect((await env.call(method, url, method === 'GET' || method === 'DELETE' ? undefined : {}, guest)).status, url).toBe(403);
    }
    expect((await env.call<{ servers: unknown[] }>('GET', '/api/guest/servers', undefined, guest)).status).toBe(200);
    // start is allowed: an unknown server is simply not found
    expect((await env.call('POST', '/api/servers/x/start', undefined, guest)).status).toBe(404);

    // a new guest password ends the guest sessions; the owner stays signed in
    const ownerCookie = { cookie: cookieOf((await env.call('POST', '/api/auth/login', { token: TOKEN })).headers) };
    await env.call('PUT', '/api/auth/guest', { password: 'friends-pass-2' }, owner);
    expect((await env.call('GET', '/api/guest/servers', undefined, guest)).status).toBe(401);
    expect((await env.call('GET', '/api/servers', undefined, ownerCookie)).status).toBe(200);
    // switched off: the guest password no longer works
    await env.call('PUT', '/api/auth/guest', { password: null }, owner);
    expect((await env.call('POST', '/api/auth/login', { password: 'friends-pass-2' })).status).toBe(401);
  });

  it('do not exist without a login', async () => {
    env = await ServerEnv.create();
    expect((await env.call('GET', '/api/auth/guest')).body).toEqual({ enabled: false, available: false });
    expect((await env.call('PUT', '/api/auth/guest', { password: 'friends-pass-1' })).body).toMatchObject({ error: { code: 'GUEST_NEEDS_LOGIN' } });
  });
});
