import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stepAt, totpCode } from '../src/auth/totp.js';
import { ConfigError, loadConfig } from '../src/config/env.js';
import type { ActivityPage } from '../src/contract.js';
import { servers } from '../src/db/schema.js';
import { Auth } from '../src/http/auth.js';
import { limiterKey, LoginLimiter } from '../src/http/login-limiter.js';
import { parseCookies } from '../src/http/sessions.js';
import { isOriginAllowed } from '../src/http/origin.js';
import { ServerEnv, waitFor } from './server-env.js';

interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

describe('origin check', () => {
  let env: ServerEnv;
  beforeEach(async () => {
    env = await ServerEnv.create({ allowedOrigins: ['http://localhost:5173'], allowedHosts: ['craft.local'] });
  });
  afterEach(async () => {
    await env.close();
  });

  const post = (origin: string | undefined, host = 'craft.local:3000') =>
    env.app.inject({
      method: 'POST',
      url: '/api/servers',
      headers: { host, ...(origin === undefined ? {} : { origin }), 'content-type': 'application/json' },
      payload: { name: 'X', loader: 'vanilla', mcVersion: '1.21.1' },
    });

  it('rejects state-changing requests from a foreign origin with 403 ORIGIN_FORBIDDEN and does nothing', async () => {
    for (const origin of ['http://evil.example', 'http://craft.local:3001', 'http://craft.local', 'null', 'garbage']) {
      const res = await post(origin);
      expect(res.statusCode, origin).toBe(403);
      expect(res.json<ErrorBody>().error.code).toBe('ORIGIN_FORBIDDEN');
    }
    expect(await env.t.db.select().from(servers)).toHaveLength(0);
  });

  it('guards PATCH, DELETE and the action routes too', async () => {
    const server = await env.addServer();
    for (const [method, url] of [
      ['PATCH', `/api/servers/${server.id}`],
      ['DELETE', `/api/servers/${server.id}?confirm=true`],
      ['POST', `/api/servers/${server.id}/start`],
      ['POST', `/api/servers/${server.id}/command`],
      ['PATCH', `/api/servers/${server.id}/properties`],
      ['POST', `/api/servers/${server.id}/mods/scan`],
    ] as const) {
      const res = await env.app.inject({ method, url, headers: { origin: 'http://evil.example', host: 'craft.local:3000' } });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
    }
    expect(env.spawner.calls).toHaveLength(0);
    expect(await env.row(server.id)).toBeDefined();
  });

  it('accepts a matching Origin, a missing Origin and allowlisted origins', async () => {
    expect((await post('http://craft.local:3000')).statusCode).toBe(201);
    expect((await post('http://CRAFT.local:3000')).statusCode).toBe(201);
    expect((await post(undefined)).statusCode).toBe(201);
    expect((await post('http://localhost:5173')).statusCode).toBe(201);
    expect((await post('http://localhost:5174')).statusCode).toBe(403);
    await env.services.install.idle();
  });

  it('does not restrict reads', async () => {
    const res = await env.app.inject({ method: 'GET', url: '/api/servers', headers: { origin: 'http://evil.example', host: 'craft.local:3000' } });
    expect(res.statusCode).toBe(200);
  });

  it('unit: isOriginAllowed compares host and port or the allowlist', () => {
    expect(isOriginAllowed('http://a:1', 'a:1', [])).toBe(true);
    expect(isOriginAllowed('http://a:1', 'b:1', [])).toBe(false);
    expect(isOriginAllowed('http://a:1', undefined, [])).toBe(false);
    expect(isOriginAllowed('http://v:5173', 'a:1', ['http://v:5173'])).toBe(true);
  });
});

describe('configuration', () => {
  it('parses AUTH_TOKEN, ALLOWED_ORIGINS and STOP_TIMEOUT_SECONDS', () => {
    const config = loadConfig({ AUTH_TOKEN: 'secret-12345', ALLOWED_ORIGINS: 'http://localhost:5173, http://127.0.0.1:5173/', STOP_TIMEOUT_SECONDS: '90' });
    expect(config.authToken).toBe('secret-12345');
    expect(config.allowedOrigins).toEqual(['http://localhost:5173', 'http://127.0.0.1:5173']);
    expect(config.stopTimeoutMs).toBe(90_000);
    const defaults = loadConfig({});
    expect(defaults.authToken).toBeUndefined();
    expect(defaults.allowedOrigins).toEqual([]);
    expect(defaults.stopTimeoutMs).toBe(120_000);
    expect(loadConfig({ AUTH_TOKEN: '' }).authToken).toBeUndefined();
  });

  it('has HSTS off unless it is asked for', () => {
    expect(loadConfig({}).hsts).toBe(false);
    expect(loadConfig({ HSTS: 'true' }).hsts).toBe(true);
    expect(() => loadConfig({ HSTS: 'maybe' })).toThrow(/HSTS/);
  });

  it('rejects too short tokens and invalid origins with readable errors', () => {
    expect(() => loadConfig({ AUTH_TOKEN: 'short' })).toThrow(ConfigError);
    expect(() => loadConfig({ AUTH_TOKEN: 'short' })).toThrow(/AUTH_TOKEN/);
    expect(() => loadConfig({ ALLOWED_ORIGINS: 'not-a-url' })).toThrow(/ALLOWED_ORIGINS/);
    expect(() => loadConfig({ STOP_TIMEOUT_SECONDS: '1' })).toThrow(/STOP_TIMEOUT_SECONDS/);
  });
});

describe('authentication disabled', () => {
  let env: ServerEnv;
  beforeEach(async () => {
    env = await ServerEnv.create();
  });
  afterEach(async () => {
    await env.close();
  });

  it('serves everything and reports that no login is required', async () => {
    expect((await env.call('GET', '/api/servers')).status).toBe(200);
    expect((await env.call('GET', '/api/auth/status')).body).toEqual({ authRequired: false, authenticated: true, credential: 'none', role: 'owner', name: null, servers: null });
    const health = await env.call<Record<string, unknown>>('GET', '/api/health');
    expect(health.body).toHaveProperty('lanUrls');
    expect(health.body).toHaveProperty('version');
    const login = await env.call('POST', '/api/auth/login', { token: 'whatever' });
    expect(login.status).toBe(200);
    expect(login.headers['set-cookie']).toBeUndefined();
  });
});

describe('authentication enabled', () => {
  const TOKEN = 'a-secret-token';
  let env: ServerEnv;
  beforeEach(async () => {
    env = await ServerEnv.create({ authToken: TOKEN, allowedHosts: ['craft.local'] });
  });
  afterEach(async () => {
    await env.close();
  });

  const cookieOf = (headers: Record<string, unknown>): string => String(headers['set-cookie']).split(';')[0] ?? '';

  it('protects every /api route except health, login and status', async () => {
    const server = await env.addServer();
    for (const [method, url] of [
      ['GET', '/api/servers'],
      ['GET', `/api/servers/${server.id}`],
      ['POST', `/api/servers/${server.id}/start`],
      ['GET', '/api/system'],
      ['GET', '/api/loaders'],
      ['GET', `/api/servers/${server.id}/mods`],
      ['GET', '/api/modrinth/categories'],
      ['GET', '/api/does-not-exist'],
    ] as const) {
      const res = await env.call<ErrorBody>(method, url);
      expect([res.status, res.body.error.code], `${method} ${url}`).toEqual([401, 'UNAUTHORIZED']);
    }
    expect(env.spawner.calls).toHaveLength(0);
    expect((await env.call('GET', '/api/auth/status')).body).toEqual({ authRequired: true, authenticated: false, credential: 'token', role: null, name: null, servers: null });
    expect((await env.call('GET', '/api/health')).status).toBe(200);
  });

  it('keeps /api/health minimal without login, full with login', async () => {
    const anon = await env.call<Record<string, unknown>>('GET', '/api/health');
    expect(anon.body).toEqual({ status: 'ok', database: 'ok' });
    const full = await env.call<Record<string, unknown>>('GET', '/api/health', undefined, { authorization: `Bearer ${TOKEN}` });
    expect(full.body).toHaveProperty('lanUrls');
    expect(full.body).toHaveProperty('version');
  });

  it('accepts a Bearer token and rejects wrong, empty and malformed ones', async () => {
    expect((await env.call('GET', '/api/servers', undefined, { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
    expect((await env.call('GET', '/api/servers', undefined, { authorization: `bearer ${TOKEN}` })).status).toBe(200);
    for (const header of ['Bearer wrong', 'Bearer ', TOKEN, `Basic ${TOKEN}`, `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(0, -1)}`]) {
      expect((await env.call('GET', '/api/servers', undefined, { authorization: header })).status, header).toBe(401);
    }
  });

  it('login sets an HttpOnly SameSite=Strict cookie that authenticates, logout clears it', async () => {
    const login = await env.call('POST', '/api/auth/login', { token: TOKEN });
    expect(login.status).toBe(200);
    const setCookie = String(login.headers['set-cookie']);
    expect(setCookie).toMatch(/^cm_session=[0-9a-f]{64};/);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('Path=/');
    expect(setCookie).not.toContain(TOKEN);

    const cookie = cookieOf(login.headers);
    expect((await env.call('GET', '/api/servers', undefined, { cookie })).status).toBe(200);
    expect((await env.call('GET', '/api/auth/status', undefined, { cookie })).body).toEqual({ authRequired: true, authenticated: true, credential: 'token', role: 'owner', name: null, servers: null });
    expect((await env.call('GET', '/api/servers', undefined, { cookie: 'cm_session=abc' })).status).toBe(401);
    expect((await env.call('GET', '/api/servers', undefined, { cookie: `other=1; ${cookie}; x=2` })).status).toBe(200);

    const logout = await env.call('POST', '/api/auth/logout', undefined, { cookie });
    expect(logout.status).toBe(200);
    expect(String(logout.headers['set-cookie'])).toContain('Max-Age=0');
    expect(String(logout.headers['set-cookie'])).toContain('HttpOnly');
  });

  it('answers a wrong login with 401 INVALID_TOKEN and blocks the IP after repeated failures', async () => {
    for (let i = 0; i < 5; i++) {
      const res = await env.call<ErrorBody>('POST', '/api/auth/login', { token: `wrong-${i}` });
      expect([res.status, res.body.error.code]).toEqual([401, 'INVALID_TOKEN']);
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    const blocked = await env.call<ErrorBody>('POST', '/api/auth/login', { token: TOKEN });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('TOO_MANY_ATTEMPTS');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect(blocked.headers['set-cookie']).toBeUndefined();
    // bearer access is not affected by the login limiter
    expect((await env.call('GET', '/api/servers', undefined, { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
  });

  it('rejects a login without body or token with 400', async () => {
    expect((await env.call('POST', '/api/auth/login', {})).status).toBe(400);
    expect((await env.app.inject({ method: 'POST', url: '/api/auth/login' })).statusCode).toBe(400);
  });

  it('also enforces the origin check on login', async () => {
    const res = await env.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: 'http://evil.example', host: 'craft.local:3000', 'content-type': 'application/json' },
      payload: { token: TOKEN },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('auth primitives', () => {
  it('limiter blocks after the maximum, expires with the window and resets on success', () => {
    let now = 0;
    const limiter = new LoginLimiter({ maxFailures: 3, windowMs: 1000, now: () => now });
    for (let i = 0; i < 2; i++) limiter.recordFailure('ip');
    expect(limiter.retryAfterSeconds('ip')).toBe(0);
    limiter.recordFailure('ip');
    expect(limiter.retryAfterSeconds('ip')).toBe(1);
    expect(limiter.retryAfterSeconds('other')).toBe(0);
    now = 1001;
    expect(limiter.retryAfterSeconds('ip')).toBe(0);
    limiter.recordFailure('ip');
    limiter.reset('ip');
    expect(limiter.retryAfterSeconds('ip')).toBe(0);
  });

  it('compares tokens of any length without throwing', () => {
    const auth = new Auth({ token: 'abcdefgh' });
    expect(auth.verifyToken('abcdefgh')).toBe(true);
    for (const bad of ['', 'abcdefg', 'abcdefghi', 'x'.repeat(10_000), 'ABCDEFGH']) expect(auth.verifyToken(bad)).toBe(false);
    expect(new Auth({ token: undefined }).verifyToken('abcdefgh')).toBe(false);
  });

  it('parses cookie headers defensively', () => {
    expect(parseCookies('a=1; b=2;c=%20x; bad; =x; q="v w"')).toEqual({ a: '1', b: '2', c: ' x', q: 'v w' });
    expect(parseCookies(undefined)).toEqual({});
    expect(parseCookies('a=%E0%A4%A')).toEqual({ a: '%E0%A4%A' });
  });

  it('limiter counts in-flight attempts, releases them cleanly and emits block once', () => {
    let now = 0;
    const limiter = new LoginLimiter({ maxFailures: 3, windowMs: 10_000, now: () => now });
    const a1 = limiter.acquire('1.2.3.4');
    const a2 = limiter.acquire('1.2.3.4');
    const a3 = limiter.acquire('1.2.3.4');
    expect(a1.ok && a2.ok && a3.ok).toBe(true);
    // 4th concurrent attempt is refused while 3 are running, with Retry-After >= 1
    expect(limiter.acquire('1.2.3.4')).toEqual({ ok: false, retryAfter: 1 });
    expect(limiter.retryAfterSeconds('1.2.3.4')).toBe(1);

    // releasing without failure frees a slot immediately
    if (a1.ok) a1.attempt.release();
    if (a1.ok) a1.attempt.release(); // idempotent
    expect(limiter.retryAfterSeconds('1.2.3.4')).toBe(0);
    const a4 = limiter.acquire('1.2.3.4');
    expect(a4.ok).toBe(true);

    // failing converts in-flight to failure atomically; only the 3rd failure returns true
    expect(a2.ok && a2.attempt.fail()).toBe(false);
    expect(a3.ok && a3.attempt.fail()).toBe(false);
    expect(a4.ok && a4.attempt.fail()).toBe(true);
    // release after fail is a no-op
    if (a4.ok) a4.attempt.release();
    expect(limiter.acquire('1.2.3.4')).toEqual({ ok: false, retryAfter: 10 });

    // resetting while another attempt is still running keeps tracking the running one
    now = 20_000;
    const b1 = limiter.acquire('1.2.3.4');
    const b2 = limiter.acquire('1.2.3.4');
    expect(b1.ok && b2.ok).toBe(true);
    if (b1.ok) b1.attempt.reset();
    // b2 is still running, so only 2 more slots fit (not 3)
    const b3 = limiter.acquire('1.2.3.4');
    const b4 = limiter.acquire('1.2.3.4');
    expect(b3.ok && b4.ok).toBe(true);
    expect(limiter.acquire('1.2.3.4')).toEqual({ ok: false, retryAfter: 1 });
    if (b2.ok) b2.attempt.release();
    if (b3.ok) b3.attempt.release();
    if (b4.ok) b4.attempt.release();
    expect(limiter.retryAfterSeconds('1.2.3.4')).toBe(0);
  });

  it('normalizes IPv6 addresses to /64 prefixes and IPv4-mapped IPv6 to IPv4', () => {
    expect(limiterKey('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(limiterKey('2001:0DB8:0001:0002:abcd:ef01:2345:6789')).toBe('2001:db8:1:2::/64');
    expect(limiterKey('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64');
    expect(limiterKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(limiterKey('fe80::99%en0')).toBe('fe80:0:0:0::/64');
    expect(limiterKey('::ffff:192.0.2.10')).toBe('192.0.2.10');
    expect(limiterKey('::FFFF:192.0.2.10')).toBe('192.0.2.10');
    expect(limiterKey('0:0:0:0:0:ffff:c000:020a')).toBe('192.0.2.10');
    expect(limiterKey('192.0.2.10')).toBe('192.0.2.10');
    expect(limiterKey('ip')).toBe('ip');
  });
});

describe('sign-in hardening', () => {
  const TOKEN = 'a-secret-token-123';
  const bearer = { authorization: `Bearer ${TOKEN}` };
  let env: ServerEnv;

  afterEach(async () => {
    await env?.close();
  });

  const cookieOf = (headers: Record<string, unknown>): string => {
    const header = headers['set-cookie'];
    return (Array.isArray(header) ? String(header[0]) : String(header)).split(';')[0] ?? '';
  };

  interface Gate {
    wait(): Promise<void>;
    release(): void;
    entered(): number;
  }
  const createGate = (): Gate => {
    let count = 0;
    let resolveGate!: () => void;
    const promise = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    return {
      wait: () => {
        count++;
        return promise;
      },
      release: () => resolveGate(),
      entered: () => count,
    };
  };

  it('blocks parallel login guesses beyond maxFailures, emits auth.blocked once, and releases on errors', async () => {
    env = await ServerEnv.create({ authToken: TOKEN, authOptions: { refreshMs: 60_000 } });
    const blocked: unknown[] = [];
    env.services.bus.subscribe((event) => {
      if (event.type === 'auth.blocked') blocked.push(event);
    });

    const gate = createGate();
    const realVerify = env.services.auth.verifyLogin.bind(env.services.auth);
    env.services.auth.verifyLogin = async (candidate: string): Promise<boolean> => {
      await gate.wait();
      return realVerify(candidate);
    };

    // launch 5 slow wrong logins concurrently
    const running = Array.from({ length: 5 }, (_, i) => env.call<ErrorBody>('POST', '/api/auth/login', { password: `wrong-${i}` }));
    await waitFor(() => gate.entered() === 5 || undefined);

    // while the 5 checks are still in progress, a 6th request is refused immediately without emitting auth.blocked yet
    const sixth = await env.call<ErrorBody>('POST', '/api/auth/login', { password: TOKEN });
    expect(sixth.status).toBe(429);
    expect(sixth.body.error.code).toBe('TOO_MANY_ATTEMPTS');
    expect(Number(sixth.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(blocked).toEqual([]);

    gate.release();
    const settled = await Promise.all(running);
    expect(settled.every((res) => res.status === 401)).toBe(true);
    expect(blocked).toEqual([{ type: 'auth.blocked', ip: '127.0.0.1', minutes: 5 }]);

    // unexpected errors inside a check must still release the in-flight slot
    env.services.auth.limiter.reset('127.0.0.1');
    env.services.auth.verifyLogin = async () => {
      throw new Error('boom');
    };
    const boom = await env.call('POST', '/api/auth/login', { password: 'any' });
    expect(boom.status).toBe(500);
    expect(env.services.auth.limiter.retryAfterSeconds('127.0.0.1')).toBe(0);
    env.services.auth.verifyLogin = realVerify;
    expect((await env.call('POST', '/api/auth/login', { password: TOKEN })).status).toBe(200);
  });

  it('caps parallel real scrypt logins at maxFailures and emits auth.blocked once', async () => {
    env = await ServerEnv.create({ authToken: TOKEN, authOptions: { cost: { N: 8192, r: 8, p: 1 }, refreshMs: 0 } });
    const blocked: unknown[] = [];
    env.services.bus.subscribe((event) => {
      if (event.type === 'auth.blocked') blocked.push(event);
    });
    expect((await env.call('POST', '/api/auth/password', { currentPassword: TOKEN, newPassword: 'owner-password-1' }, bearer)).status).toBe(200);

    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => env.call<ErrorBody>('POST', '/api/auth/login', { password: `wrong-guess-${i}` })));
    const unauthorized = results.filter((res) => res.status === 401);
    const limited = results.filter((res) => res.status === 429);
    expect(unauthorized).toHaveLength(5);
    expect(limited).toHaveLength(5);
    for (const res of limited) {
      expect(res.body.error.code).toBe('TOO_MANY_ATTEMPTS');
      expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    }
    expect(blocked).toEqual([{ type: 'auth.blocked', ip: '127.0.0.1', minutes: 5 }]);
  });

  it('counts in-flight attempts on login code, password change, TOTP setup/enable/disable and me/password', async () => {
    env = await ServerEnv.create({ authToken: TOKEN, authOptions: { refreshMs: 60_000 } });
    const auth = env.services.auth;
    await env.call('POST', '/api/auth/users', { name: 'Ann', password: 'ann-password-1', role: 'operator' }, bearer);
    const annCookie = { cookie: cookieOf((await env.call('POST', '/api/auth/login', { username: 'Ann', password: 'ann-password-1' })).headers) };

    const assertInFlightCap = async (
      run: () => Promise<{ status: number; body: ErrorBody; headers: Record<string, unknown> }>,
      gate: Gate,
      expectedStatus: number,
    ): Promise<void> => {
      auth.limiter.reset('127.0.0.1');
      const running = Array.from({ length: 5 }, () => run());
      await waitFor(() => gate.entered() === 5 || undefined);
      const refused = await run();
      expect(refused.status).toBe(429);
      expect(refused.body.error.code).toBe('TOO_MANY_ATTEMPTS');
      expect(Number(refused.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      gate.release();
      const finished = await Promise.all(running);
      expect(finished.every((res) => res.status === expectedStatus)).toBe(true);
    };

    // 1. POST /api/auth/password
    {
      const gate = createGate();
      const real = auth.verifyLogin.bind(auth);
      auth.verifyLogin = async (c) => {
        await gate.wait();
        return real(c);
      };
      await assertInFlightCap(() => env.call<ErrorBody>('POST', '/api/auth/password', { currentPassword: 'wrong', newPassword: 'new-password-123' }, bearer), gate, 403);
      auth.verifyLogin = real;
    }

    // 2. POST /api/auth/totp/setup
    {
      const gate = createGate();
      const real = auth.verifyLogin.bind(auth);
      auth.verifyLogin = async (c) => {
        await gate.wait();
        return real(c);
      };
      await assertInFlightCap(() => env.call<ErrorBody>('POST', '/api/auth/totp/setup', { currentPassword: 'wrong' }, bearer), gate, 403);
      auth.verifyLogin = real;
    }

    // 3. POST /api/auth/totp/enable
    auth.limiter.reset('127.0.0.1');
    const setup = await env.call<{ secret: string }>('POST', '/api/auth/totp/setup', { currentPassword: TOKEN }, bearer);
    expect(setup.status).toBe(200);
    {
      const gate = createGate();
      const real = auth.enableTotp.bind(auth);
      auth.enableTotp = async (code) => {
        await gate.wait();
        return real(code);
      };
      await assertInFlightCap(() => env.call<ErrorBody>('POST', '/api/auth/totp/enable', { code: 'abcdef' }, bearer), gate, 422);
      auth.enableTotp = real;
    }

    // enable TOTP for login-code and disable checks
    auth.limiter.reset('127.0.0.1');
    expect((await env.call('POST', '/api/auth/totp/enable', { code: totpCode(setup.body.secret, stepAt(Date.now())) }, bearer)).status).toBe(200);

    // 4. POST /api/auth/login (TOTP code step)
    {
      const gate = createGate();
      const real = auth.verifyTotp.bind(auth);
      auth.verifyTotp = async (code) => {
        await gate.wait();
        return real(code);
      };
      await assertInFlightCap(() => env.call<ErrorBody>('POST', '/api/auth/login', { password: TOKEN, code: 'abcdef' }), gate, 401);
      auth.verifyTotp = real;
    }

    // 5. POST /api/auth/totp/disable
    {
      const gate = createGate();
      const real = auth.verifyTotp.bind(auth);
      auth.verifyTotp = async (code) => {
        await gate.wait();
        return real(code);
      };
      await assertInFlightCap(() => env.call<ErrorBody>('POST', '/api/auth/totp/disable', { currentPassword: TOKEN, code: 'abcdef' }, bearer), gate, 422);
      auth.verifyTotp = real;
    }

    // 6. POST /api/auth/me/password
    {
      const gate = createGate();
      const real = auth.verifyMember.bind(auth);
      auth.verifyMember = async (name, candidate) => {
        await gate.wait();
        return real(name, candidate);
      };
      await assertInFlightCap(
        () => env.call<ErrorBody>('POST', '/api/auth/me/password', { currentPassword: 'wrong', newPassword: 'ann-password-2' }, annCookie),
        gate,
        403,
      );
      auth.verifyMember = real;
    }
  });

  it('resets failures only on owner sign-in or owner password confirmation, never on friend or guest actions', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    await env.call('PUT', '/api/auth/guest', { password: 'guest-pass-123' }, bearer);
    await env.call('POST', '/api/auth/users', { name: 'Ann', password: 'ann-password-1', role: 'operator' }, bearer);

    const failFour = async (): Promise<void> => {
      for (let i = 0; i < 4; i++) {
        expect((await env.call('POST', '/api/auth/login', { password: `wrong-${i}` })).status).toBe(401);
      }
    };

    // friend sign-in must not reset the 4 failures
    await failFour();
    const annLogin = await env.call('POST', '/api/auth/login', { username: 'Ann', password: 'ann-password-1' });
    expect(annLogin.status).toBe(200);
    const ann = { cookie: cookieOf(annLogin.headers) };
    // 5th wrong guess reaches the limit and blocks
    expect((await env.call('POST', '/api/auth/login', { password: 'wrong-5' })).status).toBe(401);
    expect((await env.call('POST', '/api/auth/login', { password: TOKEN })).status).toBe(429);

    // shared guest sign-in must not reset the 4 failures
    env.services.auth.limiter.reset('127.0.0.1');
    await failFour();
    expect((await env.call('POST', '/api/auth/login', { password: 'guest-pass-123' })).status).toBe(200);
    expect((await env.call('POST', '/api/auth/login', { password: 'wrong-5' })).status).toBe(401);
    expect((await env.call('POST', '/api/auth/login', { password: TOKEN })).status).toBe(429);

    // friend changing their own password must not reset the 4 failures
    env.services.auth.limiter.reset('127.0.0.1');
    await failFour();
    expect((await env.call('POST', '/api/auth/me/password', { currentPassword: 'ann-password-1', newPassword: 'ann-password-2' }, ann)).status).toBe(200);
    expect((await env.call('POST', '/api/auth/login', { password: 'wrong-5' })).status).toBe(401);
    expect((await env.call('POST', '/api/auth/login', { password: TOKEN })).status).toBe(429);

    // owner sign-in resets the 4 failures
    env.services.auth.limiter.reset('127.0.0.1');
    await failFour();
    expect((await env.call('POST', '/api/auth/login', { password: TOKEN })).status).toBe(200);
    await failFour();
    expect((await env.call('POST', '/api/auth/login', { password: TOKEN })).status).toBe(200);

    // owner password confirmation (totp/setup) also resets failures
    await failFour();
    expect((await env.call('POST', '/api/auth/totp/setup', { currentPassword: TOKEN }, bearer)).status).toBe(200);
    await failFour();
    expect((await env.call('POST', '/api/auth/login', { password: TOKEN })).status).toBe(200);
  });

  it('groups IPv6 clients by /64 and unwraps IPv4-mapped IPv6 while logging the full client address', async () => {
    env = await ServerEnv.create({ authToken: TOKEN, config: { trustProxy: ['127.0.0.1'] } });
    const blocked: Array<{ ip: string; minutes: number }> = [];
    env.services.bus.subscribe((event) => {
      if (event.type === 'auth.blocked') blocked.push({ ip: event.ip, minutes: event.minutes });
    });

    // 5 failures across 5 distinct hosts in the same /64
    for (let i = 1; i <= 5; i++) {
      const res = await env.call('POST', '/api/auth/login', { password: `wrong-${i}` }, { 'x-forwarded-for': `2001:db8:abcd:12::${i}` });
      expect(res.status).toBe(401);
    }
    // another host in the same /64 is blocked; a host in a different /64 is not
    const sameNet = await env.call<ErrorBody>('POST', '/api/auth/login', { password: TOKEN }, { 'x-forwarded-for': '2001:db8:abcd:12::99' });
    expect([sameNet.status, sameNet.body.error.code]).toEqual([429, 'TOO_MANY_ATTEMPTS']);
    expect((await env.call('POST', '/api/auth/login', { password: TOKEN }, { 'x-forwarded-for': '2001:db8:abcd:13::1' })).status).toBe(200);

    // IPv4 and its IPv4-mapped IPv6 form share one bucket
    for (let i = 0; i < 3; i++) {
      expect((await env.call('POST', '/api/auth/login', { password: 'wrong' }, { 'x-forwarded-for': '203.0.113.5' })).status).toBe(401);
    }
    for (let i = 0; i < 2; i++) {
      expect((await env.call('POST', '/api/auth/login', { password: 'wrong' }, { 'x-forwarded-for': '::ffff:203.0.113.5' })).status).toBe(401);
    }
    expect((await env.call('POST', '/api/auth/login', { password: TOKEN }, { 'x-forwarded-for': '203.0.113.5' })).status).toBe(429);
    expect((await env.call('POST', '/api/auth/login', { password: TOKEN }, { 'x-forwarded-for': '::ffff:203.0.113.5' })).status).toBe(429);

    // both the event and the activity log keep the full address, not the /64 prefix
    expect(blocked).toEqual([
      { ip: '2001:db8:abcd:12::5', minutes: 5 },
      { ip: '::ffff:203.0.113.5', minutes: 5 },
    ]);
    const activity = await env.call<ActivityPage>('GET', '/api/activity', undefined, bearer);
    const failedIps = activity.body.entries
      .filter((entry) => entry.action === 'login.failed')
      .map((entry) => (JSON.parse(entry.detail ?? '{}') as { ip?: string }).ip);
    expect(failedIps).toContain('2001:db8:abcd:12::5');
    expect(failedIps).toContain('::ffff:203.0.113.5');
  });
});
