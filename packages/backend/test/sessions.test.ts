import { afterEach, describe, expect, it } from 'vitest';
import type { AccountView, SessionView } from '../src/contract.js';
import { MAX_SESSIONS, SESSION_COOKIE } from '../src/http/sessions.js';
import { OWNER, SHARED_GUEST, type Principal } from '../src/http/permissions.js';
import { ServerEnv } from './server-env.js';

const TOKEN = 'machine-token-123';
const owner = { authorization: `Bearer ${TOKEN}` };
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0';

const cookieOf = (headers: Record<string, unknown>): string => {
  const header = headers['set-cookie'];
  return (Array.isArray(header) ? String(header[0]) : String(header)).split(';')[0] ?? '';
};

describe('signed-in browsers', () => {
  let env: ServerEnv;
  afterEach(async () => {
    await env?.close();
  });

  it('are listed for the owner with who, browser and address, and can be signed out one by one', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    await env.call('POST', '/api/auth/users', { name: 'Ann', password: 'ann-password-1', role: 'operator' }, owner);
    const mine = { cookie: cookieOf((await env.call('POST', '/api/auth/login', { password: TOKEN }, { 'user-agent': FIREFOX })).headers) };
    const ann = { cookie: cookieOf((await env.call('POST', '/api/auth/login', { username: 'Ann', password: 'ann-password-1' })).headers) };

    const list = await env.call<{ sessions: SessionView[] }>('GET', '/api/auth/sessions', undefined, mine);
    expect(list.status).toBe(200);
    expect(list.body.sessions).toHaveLength(2);
    const own = list.body.sessions.find((entry) => entry.current);
    expect(own).toMatchObject({ kind: 'owner', role: 'owner', name: null, userAgent: FIREFOX, ip: '127.0.0.1' });
    const other = list.body.sessions.find((entry) => !entry.current);
    expect(other).toMatchObject({ kind: 'member', role: 'operator', name: 'Ann' });
    expect(JSON.stringify(list.body)).not.toContain(mine.cookie.split('=')[1]);

    // friends see no list
    expect((await env.call('GET', '/api/auth/sessions', undefined, ann)).status).toBe(403);
    expect((await env.call('GET', '/api/servers', undefined, ann)).status).toBe(200);
    expect((await env.call('DELETE', `/api/auth/sessions/${other?.id}`, undefined, mine)).status).toBe(204);
    expect((await env.call('GET', '/api/servers', undefined, ann)).status).toBe(401);
    expect((await env.call('DELETE', `/api/auth/sessions/${other?.id}`, undefined, mine)).body).toMatchObject({ error: { code: 'SESSION_NOT_FOUND' } });
    expect((await env.call('DELETE', '/api/auth/sessions/not-an-id', undefined, mine)).status).toBe(400);
    // the owner's own session lives on
    expect((await env.call('GET', '/api/servers', undefined, mine)).status).toBe(200);
  });

  it('caps the 200-session limit per credential so guests or friends cannot push out the owner', async () => {
    let now = 1_000_000;
    env = await ServerEnv.create({ authToken: TOKEN, authOptions: { now: () => now } });
    await env.call('PUT', '/api/auth/guest', { password: 'guest-pass-123' }, owner);
    const created = await env.call<AccountView>('POST', '/api/auth/users', { name: 'Ann', password: 'ann-password-1', role: 'operator' }, owner);
    const annPrincipal: Principal = { role: 'operator', kind: 'member', userId: created.body.id, name: 'Ann', servers: null };

    const ownerCookie = `${SESSION_COOKIE}=${await env.services.auth.createSession(OWNER)}`;
    const guestCookies: string[] = [];
    for (let i = 0; i < MAX_SESSIONS + 5; i++) {
      now += 10;
      guestCookies.push(`${SESSION_COOKIE}=${await env.services.auth.createSession(SHARED_GUEST)}`);
    }
    const annCookies: string[] = [];
    for (let i = 0; i < MAX_SESSIONS + 5; i++) {
      now += 10;
      annCookies.push(`${SESSION_COOKIE}=${await env.services.auth.createSession(annPrincipal)}`);
    }

    // the owner's session survived both floods
    expect((await env.call('GET', '/api/servers', undefined, { cookie: ownerCookie })).status).toBe(200);
    // each other credential kept its newest MAX_SESSIONS and dropped its oldest 5
    expect((await env.call('GET', '/api/guest/servers', undefined, { cookie: guestCookies[0] ?? '' })).status).toBe(401);
    expect((await env.call('GET', '/api/guest/servers', undefined, { cookie: guestCookies[4] ?? '' })).status).toBe(401);
    expect((await env.call('GET', '/api/guest/servers', undefined, { cookie: guestCookies[5] ?? '' })).status).toBe(200);
    expect((await env.call('GET', '/api/guest/servers', undefined, { cookie: guestCookies[guestCookies.length - 1] ?? '' })).status).toBe(200);

    expect((await env.call('GET', '/api/servers', undefined, { cookie: annCookies[0] ?? '' })).status).toBe(401);
    expect((await env.call('GET', '/api/servers', undefined, { cookie: annCookies[4] ?? '' })).status).toBe(401);
    expect((await env.call('GET', '/api/servers', undefined, { cookie: annCookies[5] ?? '' })).status).toBe(200);
    expect((await env.call('GET', '/api/servers', undefined, { cookie: annCookies[annCookies.length - 1] ?? '' })).status).toBe(200);

    const listed = await env.services.auth.listSessions();
    expect(listed.filter((entry) => entry.principal.kind === 'owner')).toHaveLength(1);
    expect(listed.filter((entry) => entry.principal.kind === 'guest')).toHaveLength(MAX_SESSIONS);
    expect(listed.filter((entry) => entry.principal.kind === 'member')).toHaveLength(MAX_SESSIONS);
  });
});
