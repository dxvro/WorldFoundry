import { afterEach, describe, expect, it } from 'vitest';
import type { AccountView, ActivityPage, AuthStatus } from '../src/contract.js';
import { permits, seesServer, type Principal } from '../src/http/permissions.js';
import { ServerEnv } from './server-env.js';

const TOKEN = 'machine-token-123';
const owner = { authorization: `Bearer ${TOKEN}` };

const cookieOf = (headers: Record<string, unknown>): string => {
  const header = headers['set-cookie'];
  return (Array.isArray(header) ? String(header[0]) : String(header)).split(';')[0] ?? '';
};

describe('permissions', () => {
  const operator = (servers: string[] | null): Principal => ({ role: 'operator', kind: 'member', userId: 'u1', name: 'Ann', servers });
  const memberGuest: Principal = { role: 'guest', kind: 'member', userId: 'u2', name: 'Bob', servers: null };

  it('lets operators manage servers but not WorldFoundry itself', () => {
    const all = operator(null);
    expect(permits(all, 'GET', '/api/servers')).toBe(true);
    expect(permits(all, 'POST', '/api/servers/:serverId/start')).toBe(true);
    expect(permits(all, 'PUT', '/api/servers/:serverId/properties')).toBe(true);
    expect(permits(all, 'DELETE', '/api/servers/:serverId/mods/:modId')).toBe(true);
    expect(permits(all, 'HEAD', '/api/system/usage')).toBe(true);
    for (const [method, url] of [
      ['POST', '/api/servers'],
      ['DELETE', '/api/servers/:serverId'],
      ['PUT', '/api/system/network'],
      ['POST', '/api/system/update/apply'],
      ['PUT', '/api/system/curseforge'],
      ['GET', '/api/auth/users'],
      ['PUT', '/api/auth/guest'],
      ['POST', '/api/auth/password'],
      ['POST', '/api/auth/logout-all'],
      ['POST', '/api/imports/:importId/create-server'],
    ] as const) {
      expect(permits(all, method, url), `${method} ${url}`).toBe(false);
    }
    // the load of the whole machine tells of servers outside the list
    expect(permits(operator(['a']), 'GET', '/api/system/usage')).toBe(false);
    expect(permits(all, 'POST', '/api/auth/me/password')).toBe(true);
  });

  it('keeps guests to start, stop and restart', () => {
    expect(permits(memberGuest, 'POST', '/api/servers/:serverId/start')).toBe(true);
    expect(permits(memberGuest, 'GET', '/api/guest/servers')).toBe(true);
    expect(permits(memberGuest, 'GET', '/api/servers')).toBe(false);
    expect(permits(memberGuest, 'POST', '/api/servers/:serverId/command')).toBe(false);
    expect(permits(memberGuest, 'POST', '/api/auth/me/password')).toBe(true);
    expect(permits({ ...memberGuest, kind: 'guest', userId: null, name: null }, 'POST', '/api/auth/me/password')).toBe(false);
  });

  it('limits accounts to their servers', () => {
    expect(seesServer(operator(['a', 'b']), 'a')).toBe(true);
    expect(seesServer(operator(['a', 'b']), 'c')).toBe(false);
    expect(seesServer(operator(null), 'c')).toBe(true);
    expect(seesServer(null, 'a')).toBe(false);
  });
});

describe('accounts', () => {
  let env: ServerEnv;
  afterEach(async () => {
    await env?.close();
  });

  const login = async (username: string, password: string): Promise<{ cookie: string }> => {
    const response = await env.call<AuthStatus>('POST', '/api/auth/login', { username, password });
    expect(response.status, `login ${username}`).toBe(200);
    return { cookie: cookieOf(response.headers) };
  };

  it('are managed by the owner and need a login of the owner', async () => {
    env = await ServerEnv.create();
    expect((await env.call('POST', '/api/auth/users', { name: 'Ann', password: 'ann-password-1', role: 'operator' })).body).toMatchObject({
      error: { code: 'ACCOUNTS_NEED_LOGIN' },
    });
  });

  it('sign in with name and password and see only their servers', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    const a = await env.addServer({ name: 'Alpha' });
    const b = await env.addServer({ name: 'Beta' });

    expect((await env.call('POST', '/api/auth/users', { name: 'Ann', password: 'short', role: 'operator' }, owner)).status).toBe(422);
    expect((await env.call('POST', '/api/auth/users', { name: 'Ann', password: TOKEN, role: 'operator' }, owner)).body).toMatchObject({
      error: { code: 'ACCOUNT_PASSWORD_SAME' },
    });
    const created = await env.call<AccountView>('POST', '/api/auth/users', { name: 'Ann', password: 'ann-password-1', role: 'operator', servers: [a.id] }, owner);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: 'Ann', role: 'operator', servers: [a.id], lastLoginAt: null });
    expect(JSON.stringify(created.body)).not.toContain('password');
    expect((await env.call('POST', '/api/auth/users', { name: 'ann', password: 'ann-password-2', role: 'guest' }, owner)).body).toMatchObject({
      error: { code: 'USER_NAME_TAKEN' },
    });

    // a wrong password and an unknown name fail alike
    for (const [username, password] of [
      ['Ann', 'wrong-password'],
      ['Nobody', 'ann-password-1'],
    ] as const) {
      const failed = await env.call('POST', '/api/auth/login', { username, password });
      expect(failed.status).toBe(401);
      expect(failed.body).toMatchObject({ error: { code: 'INVALID_LOGIN' } });
    }

    const ann = await login('ann', 'ann-password-1');
    expect((await env.call<AuthStatus>('GET', '/api/auth/status', undefined, ann)).body).toMatchObject({ role: 'operator', name: 'Ann', servers: [a.id] });
    const list = await env.call<{ servers: Array<{ id: string }> }>('GET', '/api/servers', undefined, ann);
    expect(list.body.servers.map((server) => server.id)).toEqual([a.id]);
    expect((await env.call('GET', `/api/servers/${a.id}`, undefined, ann)).status).toBe(200);
    expect((await env.call('GET', `/api/servers/${b.id}`, undefined, ann)).body).toMatchObject({ error: { code: 'SERVER_FORBIDDEN' } });
    expect((await env.call('PATCH', `/api/servers/${a.id}`, { name: 'Alpha 2' }, ann)).status).toBe(200);
    // what decides which program runs stays with the owner
    expect((await env.call('PATCH', `/api/servers/${a.id}`, { extraJvmArgs: '-XX:OnOutOfMemoryError=calc' }, ann)).body).toMatchObject({ error: { code: 'OWNER_ONLY_SETTING' } });
    expect((await env.call('PATCH', `/api/servers/${a.id}`, { javaPath: '/bin/java' }, ann)).body).toMatchObject({ error: { code: 'OWNER_ONLY_SETTING' } });
    expect((await env.call('POST', `/api/servers/${a.id}/custom-mods`, undefined, ann)).body).toMatchObject({ error: { code: 'ACCOUNT_FORBIDDEN' } });
    expect((await env.call('DELETE', `/api/servers/${a.id}?confirm=true`, undefined, ann)).body).toMatchObject({ error: { code: 'ACCOUNT_FORBIDDEN' } });
    expect((await env.call('GET', '/api/auth/users', undefined, ann)).status).toBe(403);
    expect((await env.call('GET', '/api/system/usage', undefined, ann)).status).toBe(403);

    // the owner widens the list: the session follows at once
    const changed = await env.call<AccountView>('PATCH', `/api/auth/users/${created.body.id}`, { servers: null }, owner);
    expect(changed.body.servers).toBeNull();
    expect((await env.call('GET', `/api/servers/${b.id}`, undefined, ann)).status).toBe(200);

    // the activity log names who did what; Ann sees only entries of servers she may see
    const activity = await env.call<ActivityPage>('GET', '/api/activity', undefined, owner);
    const actions = activity.body.entries.map((entry) => `${entry.actorName ?? entry.actorKind} ${entry.action}`);
    expect(actions).toContain('Ann PATCH /api/servers/:serverId');
    expect(actions).toContain('Ann login');
    expect(actions).toContain('owner account.created');
    expect(activity.body.entries.some((entry) => entry.action === 'login.failed' && entry.detail?.includes('Nobody') === true)).toBe(true);
    const own = await env.call<ActivityPage>('GET', `/api/activity?serverId=${a.id}`, undefined, ann);
    expect(own.body.entries.every((entry) => entry.serverId === a.id)).toBe(true);
    expect(own.body.entries.length).toBeGreaterThan(0);

    // a new password from the owner ends the account's sessions
    await env.call('PATCH', `/api/auth/users/${created.body.id}`, { password: 'ann-password-9' }, owner);
    expect((await env.call('GET', '/api/servers', undefined, ann)).status).toBe(401);
    const again = await login('Ann', 'ann-password-9');

    // the account changes its own password and stays signed in with the new cookie
    expect((await env.call('POST', '/api/auth/me/password', { currentPassword: 'nope-nope-1', newPassword: 'ann-password-10' }, again)).status).toBe(403);
    const changedOwn = await env.call<AuthStatus>('POST', '/api/auth/me/password', { currentPassword: 'ann-password-9', newPassword: 'ann-password-10' }, again);
    expect(changedOwn.status).toBe(200);
    const fresh = { cookie: cookieOf(changedOwn.headers) };
    expect((await env.call('GET', '/api/servers', undefined, again)).status).toBe(401);
    expect((await env.call('GET', '/api/servers', undefined, fresh)).status).toBe(200);
    expect((await env.call('POST', '/api/auth/me/password', { currentPassword: 'x', newPassword: 'y' }, owner)).status).toBe(403);

    // deleting the account ends it everywhere
    expect((await env.call('DELETE', `/api/auth/users/${created.body.id}`, undefined, owner)).status).toBe(204);
    expect((await env.call('GET', '/api/servers', undefined, fresh)).status).toBe(401);
    expect((await env.call('DELETE', `/api/auth/users/${created.body.id}`, undefined, owner)).status).toBe(404);
  });

  it('guest accounts may only start, stop and restart their servers', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    const a = await env.addServer({ name: 'Alpha' });
    const b = await env.addServer({ name: 'Beta' });
    await env.call('POST', '/api/auth/users', { name: 'Bob', password: 'bob-password-1', role: 'guest', servers: [b.id] }, owner);
    const bob = await login('Bob', 'bob-password-1');
    const list = await env.call<{ servers: Array<{ id: string }> }>('GET', '/api/guest/servers', undefined, bob);
    expect(list.body.servers.map((server) => server.id)).toEqual([b.id]);
    expect((await env.call('GET', '/api/servers', undefined, bob)).body).toMatchObject({ error: { code: 'GUEST_FORBIDDEN' } });
    expect((await env.call('POST', `/api/servers/${a.id}/start`, undefined, bob)).body).toMatchObject({ error: { code: 'SERVER_FORBIDDEN' } });
    expect((await env.call('GET', '/api/activity', undefined, bob)).status).toBe(403);
  });

  it('leave the list of a deleted server', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    const a = await env.addServer({ name: 'Alpha' });
    const created = await env.call<AccountView>('POST', '/api/auth/users', { name: 'Cleo', password: 'cleo-password-1', role: 'operator', servers: [a.id] }, owner);
    expect((await env.call('DELETE', `/api/servers/${a.id}?confirm=true`, undefined, owner)).status).toBe(200);
    const users = await env.call<AccountView[]>('GET', '/api/auth/users', undefined, owner);
    expect(users.body.find((user) => user.id === created.body.id)?.servers).toEqual([]);
  });
});
