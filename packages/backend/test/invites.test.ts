import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { InviteStore } from '../src/auth/invites.js';
import { UserStore } from '../src/auth/users.js';
import type { AccountView, ActivityPage, AuthStatus, InviteCreated, InvitePreview, InviteView } from '../src/contract.js';
import { invites, users } from '../src/db/schema.js';
import { createTestDb, type TestDb } from './helpers.js';
import { ServerEnv } from './server-env.js';

const TOKEN = 'machine-token-123';
const owner = { authorization: `Bearer ${TOKEN}` };
const PASSWORD = 'friend-password-1';
const cheap = { N: 1024, r: 8, p: 1 };
const cookieOf = (headers: Record<string, unknown>): string => String([headers['set-cookie']].flat()[0]).split(';')[0] ?? '';
const invitation = { name: 'Alex', role: 'operator' as const, servers: null, hours: 24 };

describe('invitations (store)', () => {
  let t: TestDb;
  afterEach(async () => {
    await t.cleanup();
  });

  it('stores only a hash of the link and makes exactly one account of it', async () => {
    t = await createTestDb();
    const store = new InviteStore(t.db, cheap);
    const { token, invite } = await store.create({ ...invitation, servers: ['a', 'a', 'b'] });
    expect(JSON.stringify(await t.db.select().from(invites))).not.toContain(token);
    expect(invite.servers).toEqual(['a', 'b']);

    const results = await Promise.allSettled([store.accept(token, PASSWORD), store.accept(token, 'another-password-2')]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const rows = await new UserStore(t.db, cheap).members();
    expect(rows).toMatchObject([{ name: 'Alex', role: 'operator', servers: ['a', 'b'] }]);
    await expect(store.accept(token, PASSWORD)).rejects.toMatchObject({ code: 'INVITE_INVALID' });
    expect(await store.list()).toEqual([]);
  });

  it('ends after its time and frees the name again', async () => {
    t = await createTestDb();
    let now = 1_000_000;
    const store = new InviteStore(t.db, cheap, () => now);
    const { token } = await store.create({ ...invitation, hours: 1 });
    await expect(store.create({ ...invitation, name: 'ALEX' })).rejects.toMatchObject({ code: 'INVITE_EXISTS' });
    now += 3_600_000 - 1;
    expect((await store.check(token)).name).toBe('Alex');
    now += 1;
    await expect(store.check(token)).rejects.toMatchObject({ code: 'INVITE_INVALID' });
    await expect(store.accept(token, PASSWORD)).rejects.toMatchObject({ code: 'INVITE_INVALID' });
    await store.create(invitation);
    expect(await store.list()).toHaveLength(1);
  });

  it('keeps the link valid after a weak password and when the name was taken in the meantime', async () => {
    t = await createTestDb();
    const store = new InviteStore(t.db, cheap);
    const accounts = new UserStore(t.db, cheap);
    const { token } = await store.create(invitation);
    await expect(store.accept(token, 'short')).rejects.toMatchObject({ code: 'PASSWORD_TOO_WEAK' });
    const taken = await accounts.create({ name: 'alex', password: PASSWORD, role: 'guest', servers: null });
    await expect(store.accept(token, PASSWORD)).rejects.toMatchObject({ code: 'USER_NAME_TAKEN' });
    await accounts.remove(taken.id);
    expect((await store.accept(token, PASSWORD)).name).toBe('Alex');
    await expect(store.create(invitation)).rejects.toMatchObject({ code: 'USER_NAME_TAKEN' });
  });

  it('forgets a deleted server', async () => {
    t = await createTestDb();
    const store = new InviteStore(t.db, cheap);
    const { token } = await store.create({ ...invitation, servers: ['a', 'b'] });
    await store.create({ ...invitation, name: 'Bea' });
    await store.forgetServer('a');
    expect((await store.accept(token, PASSWORD)).servers).toEqual(['b']);
    expect((await store.list())[0]?.servers).toBeNull();
  });
});

describe('invitations (API)', () => {
  let env: ServerEnv;
  afterEach(async () => {
    await env.close();
  });

  it('lets a friend choose a password and signs them in with the invited role', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    const server = await env.addServer();
    const other = await env.addServer();
    const created = await env.call<InviteCreated>('POST', '/api/auth/invites', { name: 'Alex', role: 'operator', servers: [server.id] }, owner);
    expect(created.status).toBe(201);
    const list = await env.call<InviteView[]>('GET', '/api/auth/invites', undefined, owner);
    expect(list.body).toEqual([created.body.invite]);
    expect(created.body.invite.expiresAt - created.body.invite.createdAt).toBe(72 * 3_600_000);

    const { token } = created.body;
    const preview = await env.call<InvitePreview>('POST', '/api/auth/invites/check', { token });
    expect(preview.body).toEqual({ name: 'Alex', role: 'operator', expiresAt: created.body.invite.expiresAt });

    const accepted = await env.call<AuthStatus>('POST', '/api/auth/invites/accept', { token, password: PASSWORD });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ authenticated: true, role: 'operator', name: 'Alex', servers: [server.id] });
    const friend = { cookie: cookieOf(accepted.headers) };
    expect((await env.call('GET', `/api/servers/${server.id}`, undefined, friend)).status).toBe(200);
    expect((await env.call('GET', `/api/servers/${other.id}`, undefined, friend)).status).toBe(403);
    for (const [method, url] of [['GET', '/api/auth/invites'], ['POST', '/api/auth/invites'], ['DELETE', '/api/auth/invites/x'], ['GET', '/api/system/tailscale'], ['PUT', '/api/system/tailscale/public-link'], ['POST', '/api/auth/users/x/logout']] as const) {
      expect((await env.call(method, url, method === 'GET' ? undefined : {}, friend)).status, `${method} ${url}`).toBe(403);
      expect((await env.call(method, url, method === 'GET' ? undefined : {})).status, `${method} ${url}`).toBe(401);
    }

    expect((await env.call('POST', '/api/auth/login', { username: 'alex', password: PASSWORD })).status).toBe(200);
    expect((await env.call('POST', '/api/auth/invites/accept', { token, password: PASSWORD })).body).toMatchObject({ error: { code: 'INVITE_INVALID' } });
    const log = await env.call<ActivityPage>('GET', '/api/activity', undefined, owner);
    expect(log.body.entries.map((entry) => entry.action)).toEqual(expect.arrayContaining(['invite.created', 'invite.accepted']));
    expect(JSON.stringify(log.body)).not.toContain(token);
  });

  it('does not tell whether a password is the one of the owner', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    const { body } = await env.call<InviteCreated>('POST', '/api/auth/invites', { name: 'Alex', role: 'guest' }, owner);
    expect((await env.call('POST', '/api/auth/invites/accept', { token: body.token, password: TOKEN })).status).toBe(200);
  });

  it('can be taken back, and refuses other input', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    const { body } = await env.call<InviteCreated>('POST', '/api/auth/invites', { name: 'Alex', role: 'guest' }, owner);
    expect((await env.call('DELETE', `/api/auth/invites/${body.invite.id}`, undefined, owner)).status).toBe(204);
    expect((await env.call('DELETE', `/api/auth/invites/${body.invite.id}`, undefined, owner)).status).toBe(404);
    expect((await env.call('POST', '/api/auth/invites/check', { token: body.token })).status).toBe(404);
    expect((await env.call('POST', '/api/auth/invites/check', { token: 'x' })).status).toBe(400);
    expect((await env.call('POST', '/api/auth/invites', { name: 'Bea', role: 'owner' }, owner)).status).toBe(400);
    expect((await env.call('POST', '/api/auth/invites', { name: 'Bea', role: 'guest', hours: 721 }, owner)).status).toBe(400);
  });

  it('makes an address with many wrong links wait, without blocking the sign-in', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    const { body } = await env.call<InviteCreated>('POST', '/api/auth/invites', { name: 'Alex', role: 'guest' }, owner);
    const wrong = 'A'.repeat(43);
    // a refused password is no wrong link
    for (let i = 0; i < 12; i++) expect((await env.call('POST', '/api/auth/invites/accept', { token: body.token, password: 'short' })).status).toBe(422);
    for (let i = 0; i < 5; i++) {
      expect((await env.call('POST', '/api/auth/invites/check', { token: wrong })).status).toBe(404);
      expect((await env.call('POST', '/api/auth/invites/accept', { token: wrong, password: PASSWORD })).status).toBe(404);
    }
    const blocked = await env.call('POST', '/api/auth/invites/check', { token: body.token });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect((await env.call('POST', '/api/auth/invites/accept', { token: body.token, password: PASSWORD })).status).toBe(429);
    expect((await env.call('POST', '/api/auth/login', { password: TOKEN })).status).toBe(200);
  });

  it('needs a login of the owner', async () => {
    env = await ServerEnv.create();
    expect((await env.call('POST', '/api/auth/invites', { name: 'Alex', role: 'guest' })).body).toMatchObject({ error: { code: 'ACCOUNTS_NEED_LOGIN' } });
  });

  it('signs an account out everywhere', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    const make = async (name: string): Promise<{ id: string; cookie: string }> => {
      const account = await env.call<AccountView>('POST', '/api/auth/users', { name, password: PASSWORD, role: 'operator' }, owner);
      const login = await env.call('POST', '/api/auth/login', { username: name, password: PASSWORD });
      return { id: account.body.id, cookie: cookieOf(login.headers) };
    };
    const alex = await make('Alex');
    const bea = await make('Bea');
    expect((await env.call('POST', `/api/auth/users/${alex.id}/logout`, undefined, owner)).body).toEqual({ ended: 1 });
    expect((await env.call('GET', '/api/servers', undefined, { cookie: alex.cookie })).status).toBe(401);
    expect((await env.call('GET', '/api/servers', undefined, { cookie: bea.cookie })).status).toBe(200);
    expect((await env.call('POST', '/api/auth/login', { username: 'Alex', password: PASSWORD })).status).toBe(200);
    expect((await env.call('POST', '/api/auth/users/nobody/logout', undefined, owner)).status).toBe(404);
    expect(await env.t.db.select().from(users).where(eq(users.name, 'Alex'))).toHaveLength(1);
  });
});
