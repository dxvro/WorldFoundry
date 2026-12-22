import type { ActivityPage, AuthStatus } from '../src/contract.js';
import { buildApp } from '../src/app.js';
import { afterEach, describe, expect, it } from 'vitest';
import { LoginLimiter } from '../src/http/login-limiter.js';
import type { ErrorBody } from '../src/http/errors.js';
import { isLocalAddress } from '../src/lib/network.js';
import { TotpStore, stepAt, totpCode } from '../src/auth/totp.js';
import { SecretBox } from '../src/settings/secrets.js';
import { FakeModrinth } from './fake-modrinth.js';
import { createTestDb, testConfig } from './helpers.js';
import { ServerEnv } from './server-env.js';

const TOKEN = 'a-secret-token-123';
const owner = { authorization: `Bearer ${TOKEN}` };
const MINUTE = 60_000;
const from = (ip: string): Record<string, string> => ({ 'x-forwarded-for': ip });
const cookieOf = (headers: Record<string, unknown>): string => String([headers['set-cookie']].flat()[0]).split(';')[0] ?? '';

describe('isLocalAddress', () => {
  it('knows loopback, private, link-local, unique-local and CGNAT addresses, also as IPv4-mapped IPv6 and with a zone', () => {
    for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.178.20', '169.254.1.1', '100.64.0.1', '100.127.255.255', '::1', 'fe80::1', 'fe80::1%eth0', 'fd7a:115c:a1e0::1', '::ffff:192.168.1.5', '::ffff:c0a8:105']) {
      expect(isLocalAddress(address), address).toBe(true);
    }
    for (const address of ['203.0.113.7', '172.32.0.1', '100.63.255.255', '100.128.0.1', '192.169.0.1', '2001:db8::1', '::ffff:203.0.113.7', 'unknown', '']) {
      expect(isLocalAddress(address), address).toBe(false);
    }
  });
});

describe('a limiter with a bounded number of keys', () => {
  it('forgets the keys with the fewest failures first, so filling it does not free a blocked key', () => {
    const limiter = new LoginLimiter({ maxFailures: 3, windowMs: 1000, maxKeys: 5, now: () => 0 });
    for (let i = 0; i < 3; i++) limiter.recordFailure('target');
    for (let i = 0; i < 50; i++) limiter.recordFailure(`other-${i}`);
    expect(limiter.retryAfterSeconds('target')).toBeGreaterThan(0);
    expect(limiter.size).toBe(5);
    for (let i = 0; i < 50; i++) {
      const result = limiter.acquire(`more-${i}`);
      if (result.ok) result.attempt.fail();
    }
    expect(limiter.retryAfterSeconds('target')).toBeGreaterThan(0);
    expect(limiter.size).toBe(5);
  });
});

describe('the sign-in limit of an account across addresses', () => {
  let env: ServerEnv;
  let now: number;
  let next: number;
  afterEach(async () => {
    await env?.close();
  });

  const create = async (): Promise<void> => {
    now = Date.now();
    next = 0;
    env = await ServerEnv.create({ authToken: TOKEN, config: { trustProxy: ['127.0.0.1'] }, authOptions: { now: () => now } });
  };
  // every guess from another public network
  const stranger = (): Record<string, string> => from(`2001:db8:${(++next).toString(16)}::1`);
  const login = (body: Record<string, string>, headers: Record<string, string>) => env.call<ErrorBody>('POST', '/api/auth/login', body, headers);
  const guess = async (count: number, body: Record<string, string> = { password: 'wrong' }): Promise<void> => {
    for (let i = 0; i < count; i++) expect((await login(body, stranger())).status).toBe(401);
  };

  it('refuses public addresses after 30 failures until 15 minutes are over, the right password included', async () => {
    await create();
    await guess(29);
    expect((await login({ password: TOKEN }, stranger())).status).toBe(200);
    // the success of the owner gives the guesses no fresh start
    await guess(1);
    const refused = await login({ password: TOKEN }, stranger());
    expect([refused.status, refused.body.error.code]).toEqual([429, 'TOO_MANY_ATTEMPTS']);
    expect(refused.headers['retry-after']).toBe('900');
    now += 15 * MINUTE;
    expect((await login({ password: TOKEN }, stranger())).status).toBe(200);
  });

  it('never applies to the own network, to Tailscale, or to an address where the account is signed in', async () => {
    await create();
    const home = from('198.51.100.20');
    expect((await login({ password: TOKEN }, home)).status).toBe(200);
    await guess(30);
    for (const ip of ['127.0.0.1', '192.168.178.20', '10.0.0.5', '172.20.0.1', '169.254.3.4', '100.101.102.103', '::1', 'fe80::5', 'fd00::5', '::ffff:192.168.1.9']) {
      expect((await login({ password: TOKEN }, from(ip))).status, ip).toBe(200);
    }
    expect((await login({ password: TOKEN }, home)).status).toBe(200);
    expect((await login({ password: TOKEN }, from('198.51.100.21'))).status).toBe(429);
    // after signing out everywhere the address is one like any other
    await env.call('POST', '/api/auth/logout-all', undefined, owner);
    expect((await login({ password: TOKEN }, home)).status).toBe(429);
  });

  it('does not take the address of a guest for one of the owner', async () => {
    await create();
    await env.call('PUT', '/api/auth/guest', { password: 'guest-pass-123' }, owner);
    const guest = from('198.51.100.50');
    expect((await login({ password: 'guest-pass-123' }, guest)).status).toBe(200);
    await guess(30);
    expect((await login({ password: TOKEN }, guest)).status).toBe(429);
    expect((await login({ password: 'guest-pass-123' }, guest)).status).toBe(429);
  });

  it('counts each name for itself, whatever its spelling, and names nobody has just the same', async () => {
    await create();
    await env.call('POST', '/api/auth/users', { name: 'Ann', password: 'ann-password-1', role: 'operator' }, owner);
    await env.call('POST', '/api/auth/users', { name: 'Bob', password: 'bob-password-1', role: 'operator' }, owner);
    const bobsHome = from('198.51.100.30');
    expect((await login({ username: 'Bob', password: 'bob-password-1' }, bobsHome)).status).toBe(200);
    await guess(15, { username: 'Ann', password: 'wrong' });
    await guess(15, { username: ' aNN ', password: 'wrong' });
    await guess(30, { username: 'Nobody', password: 'wrong' });
    const known = await login({ username: 'ann', password: 'ann-password-1' }, stranger());
    const unknown = await login({ username: 'nobody', password: 'wrong' }, stranger());
    expect(known.status).toBe(429);
    expect(unknown.status).toBe(429);
    expect(unknown.body).toEqual(known.body);
    // the session of another account opens nothing, and other accounts are not affected
    expect((await login({ username: 'ann', password: 'ann-password-1' }, bobsHome)).status).toBe(429);
    expect((await login({ username: 'bob', password: 'bob-password-1' }, stranger())).status).toBe(200);
    expect((await login({ password: TOKEN }, stranger())).status).toBe(200);
  });

  it('counts wrong codes of the authenticator app, and does not count a missing one', async () => {
    await create();
    const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    await new TotpStore(env.t.db, SecretBox.inDataDir(env.config.dataDir)).save({ secret, usedStep: 0, enabledAt: now });
    for (let i = 0; i < 31; i++) expect((await login({ password: TOKEN }, stranger())).body.error.code).toBe('TOTP_REQUIRED');
    for (let i = 0; i < 30; i++) expect((await login({ password: TOKEN, code: 'abcdef' }, stranger())).body.error.code).toBe('TOTP_INVALID');
    const code = totpCode(secret, stepAt(now));
    expect((await login({ password: TOKEN, code }, stranger())).status).toBe(429);
    expect((await login({ password: TOKEN, code }, from('192.168.1.5'))).status).toBe(200);
  });

  it('treats a visitor from the internet as public, whatever address the request shows', async () => {
    await create();
    // signed in on this computer, whose address such a visitor could seem to have
    expect((await login({ password: TOKEN }, {})).status).toBe(200);
    await guess(30);
    env.services.auth.isFromInternet = () => true;
    for (const ip of ['127.0.0.1', '192.168.1.5', '100.64.0.9']) expect((await login({ password: TOKEN }, from(ip))).status, ip).toBe(429);
  });

  it('bounds how often a password can be compared with the one of the owner, wherever it comes from', async () => {
    await create();
    const ann = await env.call<{ id: string }>('POST', '/api/auth/users', { name: 'Ann', password: 'ann-password-1', role: 'guest' }, owner);
    const change = (password: string) => env.call<ErrorBody>('PATCH', `/api/auth/users/${ann.body.id}`, { password }, owner);
    for (let i = 0; i < 14; i++) expect((await change(`some-password-${i}`)).status).toBe(200);
    for (let i = 0; i < 15; i++) expect((await env.call('PUT', '/api/auth/guest', { password: `guest-password-${i}` }, owner)).status).toBe(200);
    for (const [method, url, body] of [
      ['PATCH', `/api/auth/users/${ann.body.id}`, { password: TOKEN }],
      ['PUT', '/api/auth/guest', { password: TOKEN }],
      ['POST', '/api/auth/users', { name: 'Bob', password: TOKEN, role: 'guest' }],
    ] as const) {
      const refused = await env.call<ErrorBody>(method, url, body, owner);
      expect([refused.status, refused.body.error.code], url).toEqual([429, 'TOO_MANY_ATTEMPTS']);
      expect(refused.headers['retry-after']).toBe('900');
    }
    // what compares nothing still works, and so does the sign-in
    expect((await env.call('PATCH', `/api/auth/users/${ann.body.id}`, { role: 'operator' }, owner)).status).toBe(200);
    expect((await env.call('PUT', '/api/auth/guest', { password: null }, owner)).status).toBe(200);
    expect((await login({ password: TOKEN }, stranger())).status).toBe(200);
    now += 15 * MINUTE;
    expect((await change(TOKEN)).body.error.code).toBe('ACCOUNT_PASSWORD_SAME');
  });

  it('limits guesses of the current password with a stolen session, without touching the sign-in', async () => {
    await create();
    const { headers } = await login({ password: TOKEN }, from('198.51.100.40'));
    const session = { cookie: cookieOf(headers) };
    const setup = (currentPassword: string, address: Record<string, string>) => env.call<ErrorBody>('POST', '/api/auth/totp/setup', { currentPassword }, { ...session, ...address });
    for (let i = 0; i < 30; i++) expect((await setup('wrong', stranger())).status).toBe(403);
    expect((await setup(TOKEN, stranger())).status).toBe(429);
    expect((await setup(TOKEN, from('198.51.100.40'))).status).toBe(200);
    expect((await login({ password: TOKEN }, stranger())).status).toBe(200);
  });
});

describe('the limit of wrong access tokens', () => {
  let env: ServerEnv;
  let now: number;
  let blocked: string[];
  afterEach(async () => {
    await env?.close();
  });
  const create = async (trustProxy: string[] = ['127.0.0.1']): Promise<void> => {
    now = Date.now();
    blocked = [];
    env = await ServerEnv.create({ authToken: TOKEN, config: { trustProxy }, authOptions: { now: () => now } });
    env.services.bus.subscribe((event) => {
      if (event.type === 'auth.blocked') blocked.push(event.ip);
    });
  };
  const wrong = { authorization: 'Bearer not-the-token-1' };
  const A = from('203.0.113.60');
  const servers = (headers: Record<string, string>) => env.call<ErrorBody>('GET', '/api/servers', undefined, headers);
  const fill = async (headers: Record<string, string>): Promise<void> => {
    for (let i = 0; i < 5; i++) expect((await servers({ ...headers, ...wrong })).status).toBe(401);
  };

  it('refuses the address after five, with one entry and one event, and the right token as well', async () => {
    await create();
    await fill(A);
    for (const token of [wrong, owner]) {
      const refused = await servers({ ...A, ...token });
      expect([refused.status, refused.body.error.code, refused.headers['retry-after']]).toEqual([429, 'TOO_MANY_ATTEMPTS', '300']);
    }
    expect(blocked).toEqual(['203.0.113.60']);
    const log = (await env.call<ActivityPage>('GET', '/api/activity', undefined, owner)).body.entries.filter((entry) => entry.action === 'login.failed');
    expect(log.map((entry) => JSON.parse(entry.detail ?? '{}') as unknown)).toEqual([{ ip: '203.0.113.60', step: 'token' }]);
    expect((await servers({ ...from('203.0.113.61'), ...owner })).status).toBe(200);
    now += 5 * MINUTE;
    expect((await servers({ ...A, ...owner })).status).toBe(200);
  });

  it('gives no hint on public routes either: they answer as if no token was sent', async () => {
    await create();
    const status = async (token: Record<string, string>): Promise<boolean> => (await env.call<AuthStatus>('GET', '/api/auth/status', undefined, { ...A, ...token })).body.authenticated;
    expect(await status(owner)).toBe(true);
    for (let i = 0; i < 5; i++) expect(await status(wrong)).toBe(false);
    expect(await status(owner)).toBe(false);
    expect((await env.call('GET', '/api/health', undefined, { ...A, ...owner })).status).toBe(200);
    expect((await servers({ ...A, ...owner })).status).toBe(429);
  });

  it('is apart from the sign-in with the password, both ways', async () => {
    await create();
    await fill(A);
    const signedIn = await env.call('POST', '/api/auth/login', { password: TOKEN }, A);
    expect(signedIn.status).toBe(200);
    // a browser is not affected, whatever else its address or its request carries
    const cookie = { cookie: cookieOf(signedIn.headers) };
    expect((await servers({ ...A, ...cookie })).status).toBe(200);
    expect((await servers({ ...A, ...cookie, ...wrong })).status).toBe(200);

    const B = from('203.0.113.70');
    for (let i = 0; i < 4; i++) await env.call('POST', '/api/auth/login', { password: 'wrong' }, B);
    // the right token clears neither the failed sign-ins nor the wrong tokens of the address
    for (let i = 0; i < 4; i++) await servers({ ...B, ...wrong });
    expect((await servers({ ...B, ...owner })).status).toBe(200);
    expect((await servers({ ...B, ...wrong })).status).toBe(401);
    expect((await servers({ ...B, ...owner })).status).toBe(429);
    expect((await env.call('POST', '/api/auth/login', { password: 'wrong' }, B)).status).toBe(401);
    expect((await env.call('POST', '/api/auth/login', { password: TOKEN }, B)).status).toBe(429);
  });

  it('never locks out programs on this computer, also when a proxy hides who is guessing', async () => {
    await create([]);
    await fill({});
    expect((await servers(owner)).status).toBe(200);
    expect(blocked).toEqual([]);
    // through a proxy that is not in TRUST_PROXY everybody has the address of this computer
    const proxied = { 'x-forwarded-for': '203.0.113.80' };
    await fill(proxied);
    expect((await servers({ ...proxied, ...owner })).status).toBe(429);
    expect((await servers(owner)).status).toBe(200);
  });

  it('warns about a short token at the start without naming it', async () => {
    for (const [token, warns] of [['short-token-12', true], ['a-token-of-16-ch', false]] as const) {
      const t = await createTestDb();
      const lines: string[] = [];
      const app = buildApp({ db: t.db, config: { ...testConfig(t.dir), logLevel: 'info', authToken: token }, modrinth: new FakeModrinth().api(), javaStandardRoots: [], logStream: { write: (line) => lines.push(line) } });
      try {
        await app.ready();
        expect(lines.some((line) => line.includes('AUTH_TOKEN')), token).toBe(warns);
        expect(lines.join('')).not.toContain(token);
      } finally {
        await app.close();
        await t.cleanup();
      }
    }
  });
});
