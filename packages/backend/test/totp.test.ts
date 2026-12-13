import { afterEach, describe, expect, it } from 'vitest';
import { base32Decode, base32Encode, matchTotp, otpauthUri, stepAt, totpCode, TotpStore } from '../src/auth/totp.js';
import type { ActivityPage, AuthStatus } from '../src/contract.js';
import { SecretBox } from '../src/settings/secrets.js';
import { ServerEnv } from './server-env.js';

const TOKEN = 'machine-token-123';
const owner = { authorization: `Bearer ${TOKEN}` };

const cookieOf = (headers: Record<string, unknown>): string => {
  const header = headers['set-cookie'];
  return (Array.isArray(header) ? String(header[0]) : String(header)).split(';')[0] ?? '';
};

describe('one-time codes', () => {
  // RFC 6238, appendix B (SHA-1 key "12345678901234567890"), last six digits
  const secret = base32Encode(Buffer.from('12345678901234567890'));

  it('match the test vectors of RFC 6238', () => {
    expect(totpCode(secret, stepAt(59_000))).toBe('287082');
    expect(totpCode(secret, stepAt(1_111_111_109_000))).toBe('081804');
    expect(totpCode(secret, stepAt(1_234_567_890_000))).toBe('005924');
    expect(totpCode(secret, stepAt(20_000_000_000_000))).toBe('353130');
  });

  it('accept the neighbouring steps, each code only once, and nothing else', () => {
    const now = 1_234_567_890_000;
    const step = stepAt(now);
    expect(matchTotp(secret, totpCode(secret, step), now, null)).toBe(step);
    expect(matchTotp(secret, totpCode(secret, step - 1), now, null)).toBe(step - 1);
    expect(matchTotp(secret, totpCode(secret, step + 1), now, null)).toBe(step + 1);
    expect(matchTotp(secret, totpCode(secret, step - 2), now, null)).toBeNull();
    expect(matchTotp(secret, totpCode(secret, step), now, step)).toBeNull();
    expect(matchTotp(secret, '12345', now, null)).toBeNull();
    expect(matchTotp(secret, 'abcdef', now, null)).toBeNull();
    expect(matchTotp(secret, ` ${totpCode(secret, step).slice(0, 3)} ${totpCode(secret, step).slice(3)} `, now, null)).toBe(step);
  });

  it('round-trip base32 and name the account in the link', () => {
    const bytes = Buffer.from([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    expect(base32Decode(base32Encode(bytes))).toEqual(bytes);
    expect(otpauthUri('ABC', 'owner')).toBe('otpauth://totp/WorldFoundry%3Aowner?secret=ABC&issuer=WorldFoundry&algorithm=SHA1&digits=6&period=30');
  });
});

describe('two-step login of the owner', () => {
  let env: ServerEnv;
  afterEach(async () => {
    await env?.close();
  });

  const codeNow = (secret: string, offset = 0): string => totpCode(secret, stepAt(Date.now()) + offset);

  it('is set up with the password and a code, then asks for a code at every login', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    expect((await env.call('GET', '/api/auth/totp', undefined, owner)).body).toEqual({ enabled: false, available: true });
    expect((await env.call('POST', '/api/auth/totp/setup', { currentPassword: 'wrong' }, owner)).body).toMatchObject({ error: { code: 'CURRENT_PASSWORD_WRONG' } });
    const setup = await env.call<{ secret: string; uri: string }>('POST', '/api/auth/totp/setup', { currentPassword: TOKEN }, owner);
    expect(setup.status).toBe(200);
    expect(setup.body.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(setup.body.uri).toContain(`secret=${setup.body.secret}`);
    const { secret } = setup.body;

    expect((await env.call('POST', '/api/auth/totp/enable', { code: '000000' }, owner)).body).toMatchObject({ error: { code: 'TOTP_INVALID' } });
    expect((await env.call('GET', '/api/auth/totp', undefined, owner)).body).toMatchObject({ enabled: false });
    expect((await env.call('POST', '/api/auth/totp/enable', { code: codeNow(secret) }, owner)).body).toEqual({ enabled: true, available: true });

    // the password alone is not enough any more, and it does not count as a failure
    const first = await env.call('POST', '/api/auth/login', { password: TOKEN });
    expect(first.status).toBe(401);
    expect(first.body).toMatchObject({ error: { code: 'TOTP_REQUIRED' } });
    expect(first.headers['set-cookie']).toBeUndefined();
    // the code that enabled it is used up already
    expect((await env.call('POST', '/api/auth/login', { password: TOKEN, code: codeNow(secret) })).body).toMatchObject({ error: { code: 'TOTP_INVALID' } });
    // a wrong password never reaches the code
    expect((await env.call('POST', '/api/auth/login', { password: 'wrong', code: codeNow(secret, 1) })).body).toMatchObject({ error: { code: 'INVALID_TOKEN' } });

    const ok = await env.call<AuthStatus>('POST', '/api/auth/login', { password: TOKEN, code: codeNow(secret, 1) });
    expect(ok.status).toBe(200);
    const session = { cookie: cookieOf(ok.headers) };
    expect((await env.call<AuthStatus>('GET', '/api/auth/status', undefined, session)).body).toMatchObject({ authenticated: true, role: 'owner' });
    // a code works once
    expect((await env.call('POST', '/api/auth/login', { password: TOKEN, code: codeNow(secret, 1) })).body).toMatchObject({ error: { code: 'TOTP_INVALID' } });

    // the API with the machine token keeps working
    expect((await env.call('GET', '/api/servers', undefined, owner)).status).toBe(200);

    const log = await env.call<ActivityPage>('GET', '/api/activity', undefined, owner);
    expect(log.body.entries.map((entry) => entry.action)).toEqual(expect.arrayContaining(['totp.enabled', 'login', 'login.failed']));

    // switching off needs the password and a fresh code
    expect((await env.call('POST', '/api/auth/totp/disable', { currentPassword: TOKEN, code: '123456' }, session)).body).toMatchObject({ error: { code: 'TOTP_INVALID' } });
    expect((await env.call('POST', '/api/auth/totp/disable', { currentPassword: TOKEN, code: codeNow(secret, 1) }, session)).body).toMatchObject({ error: { code: 'TOTP_INVALID' } });
    // half a minute later (here: the record of the used code moved back) the next code works
    const store = new TotpStore(env.t.db, SecretBox.inDataDir(env.config.dataDir));
    await store.save({ ...(await store.load())!, usedStep: stepAt(Date.now()) - 2 });
    expect((await env.call('POST', '/api/auth/totp/disable', { currentPassword: TOKEN, code: codeNow(secret) }, session)).body).toEqual({ enabled: false, available: true });
    expect((await env.call('POST', '/api/auth/login', { password: TOKEN })).status).toBe(200);
  });

  it('is gone after the password was reset on the machine', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    const { secret } = (await env.call<{ secret: string }>('POST', '/api/auth/totp/setup', { currentPassword: TOKEN }, owner)).body;
    await env.call('POST', '/api/auth/totp/enable', { code: codeNow(secret) }, owner);
    const store = new TotpStore(env.t.db, SecretBox.inDataDir(env.config.dataDir));
    expect(await store.load()).toMatchObject({ secret });
    // what `worldfoundry reset-password` does besides the new password
    await store.save(null);
    await env.services.auth.refresh();
    expect((await env.call('GET', '/api/auth/totp', undefined, owner)).body).toMatchObject({ enabled: false });
  });

  it('needs a login and is only for the owner', async () => {
    env = await ServerEnv.create();
    expect((await env.call('POST', '/api/auth/totp/setup', { currentPassword: 'x' })).body).toMatchObject({ error: { code: 'TOTP_NEEDS_LOGIN' } });
    await env.close();

    env = await ServerEnv.create({ authToken: TOKEN });
    await env.call('POST', '/api/auth/users', { name: 'Ann', password: 'ann-password-1', role: 'operator' }, owner);
    const ann = { cookie: cookieOf((await env.call('POST', '/api/auth/login', { username: 'Ann', password: 'ann-password-1' })).headers) };
    expect((await env.call('POST', '/api/auth/totp/setup', { currentPassword: 'ann-password-1' }, ann)).status).toBe(403);
  });

  it('refuses setup and enable with 409 TOTP_ALREADY_ENABLED while already on, reloading state first', async () => {
    // long refreshMs so stale in-memory state would miss external writes unless each route reloads first
    env = await ServerEnv.create({ authToken: TOKEN, authOptions: { refreshMs: 60_000 } });
    const store = new TotpStore(env.t.db, SecretBox.inDataDir(env.config.dataDir));
    const activeSecret = base32Encode(Buffer.from('12345678901234567890'));

    // 1. /totp/setup reloads state first and refuses before generating a key
    await store.save({ secret: activeSecret, usedStep: null, enabledAt: Date.now() });
    let createdKey = false;
    const realBegin = env.services.auth.beginTotp.bind(env.services.auth);
    env.services.auth.beginTotp = (account: string) => {
      createdKey = true;
      return realBegin(account);
    };
    const setupAgain = await env.call<{ secret?: string; error?: { code: string } }>('POST', '/api/auth/totp/setup', { currentPassword: TOKEN }, owner);
    env.services.auth.beginTotp = realBegin;
    expect(setupAgain.status).toBe(409);
    expect(setupAgain.body).toMatchObject({ error: { code: 'TOTP_ALREADY_ENABLED' } });
    expect(setupAgain.body.secret).toBeUndefined();
    expect(createdKey).toBe(false);

    // 2. /totp/enable also reloads state first and refuses to overwrite an externally enabled key
    await store.save(null);
    await env.services.auth.refresh();
    const initial = await env.call<{ secret: string }>('POST', '/api/auth/totp/setup', { currentPassword: TOKEN }, owner);
    expect(initial.status).toBe(200);
    await store.save({ secret: activeSecret, usedStep: null, enabledAt: Date.now() });

    const enableAgain = await env.call('POST', '/api/auth/totp/enable', { code: codeNow(initial.body.secret) }, owner);
    expect(enableAgain.status).toBe(409);
    expect(enableAgain.body).toMatchObject({ error: { code: 'TOTP_ALREADY_ENABLED' } });
    expect((await store.load())?.secret).toBe(activeSecret);
  });

  it('rate limits wrong codes on POST /api/auth/totp/enable', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    const setup = await env.call<{ secret: string }>('POST', '/api/auth/totp/setup', { currentPassword: TOKEN }, owner);
    expect(setup.status).toBe(200);
    for (let i = 0; i < 5; i++) {
      const bad = await env.call('POST', '/api/auth/totp/enable', { code: 'abcdef' }, owner);
      expect(bad.status).toBe(422);
    }
    const blocked = await env.call('POST', '/api/auth/totp/enable', { code: codeNow(setup.body.secret) }, owner);
    expect(blocked.status).toBe(429);
    expect(blocked.body).toMatchObject({ error: { code: 'TOO_MANY_ATTEMPTS' } });
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);
  });
});
