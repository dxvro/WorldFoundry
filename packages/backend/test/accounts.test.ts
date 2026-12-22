import { eq } from 'drizzle-orm';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ActivityLog } from '../src/activity/log.js';
import { UserStore } from '../src/auth/users.js';
import type { AccountView, ActivityPage, AuthStatus, DiskInfo, ExportJobDto, ManagedJavaDto, SystemInfo, VersionJob } from '../src/contract.js';
import { appSettings, users } from '../src/db/schema.js';
import { permits, seesServer, type Principal } from '../src/http/permissions.js';
import { temurinTarget } from '../src/java/adoptium.js';
import { FakeAdoptium, managedKit } from './fake-adoptium.js';
import { createTestDb } from './helpers.js';
import { ServerEnv, waitFor } from './server-env.js';
import { levelDat, writeWorld } from './world-fixtures.js';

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
    expect((await env.call('PATCH', `/api/servers/${a.id}`, { sandbox: false }, ann)).body).toMatchObject({ error: { code: 'OWNER_ONLY_SANDBOX' } });
    expect((await env.call('PUT', '/api/system/sandbox', { enabled: false }, ann)).status).toBe(403);
    // updating the program of a server: for its operators only
    expect((await env.call('GET', `/api/servers/${a.id}/update`)).status).toBe(401);
    expect((await env.call('POST', `/api/servers/${a.id}/update`, {})).status).toBe(401);
    expect((await env.call('GET', `/api/servers/${a.id}/update`, undefined, ann)).status).toBe(200);
    expect((await env.call('POST', `/api/servers/${a.id}/update`, {}, ann)).body).toMatchObject({ error: { code: 'UPDATE_NOT_SUPPORTED' } });
    expect((await env.call('GET', `/api/servers/${b.id}/update`, undefined, ann)).body).toMatchObject({ error: { code: 'SERVER_FORBIDDEN' } });
    expect((await env.call('POST', `/api/servers/${b.id}/update`, {}, ann)).body).toMatchObject({ error: { code: 'SERVER_FORBIDDEN' } });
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

  it('keeps memory and CPU limits to the owner while operators can still change other settings', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    const a = await env.addServer({ name: 'Alpha', minRamMb: 1024, maxRamMb: 2048 });
    await env.call<AccountView>('POST', '/api/auth/users', { name: 'Ann', password: 'ann-password-1', role: 'operator', servers: [a.id] }, owner);
    const ann = await login('Ann', 'ann-password-1');

    const setByOwner = await env.call<{ server: { memoryLimitMb: number | null; cpuLimitPercent: number | null } }>(
      'PATCH',
      `/api/servers/${a.id}`,
      { memoryLimitMb: 4096, cpuLimitPercent: 200 },
      owner,
    );
    expect(setByOwner.status).toBe(200);
    expect(setByOwner.body.server).toMatchObject({ memoryLimitMb: 4096, cpuLimitPercent: 200 });

    // operator is refused for each limit field, for both, and even when sending unchanged or null values
    for (const payload of [
      { memoryLimitMb: 8192 },
      { cpuLimitPercent: 400 },
      { memoryLimitMb: 8192, cpuLimitPercent: 400 },
      { memoryLimitMb: 4096 },
      { cpuLimitPercent: 200 },
      { memoryLimitMb: null },
      { cpuLimitPercent: null },
    ]) {
      const refused = await env.call('PATCH', `/api/servers/${a.id}`, payload, ann);
      expect(refused.status, JSON.stringify(payload)).toBe(403);
      expect(refused.body, JSON.stringify(payload)).toMatchObject({ error: { code: 'OWNER_ONLY_LIMITS' } });
    }

    // operator can still change other settings such as name and maxRamMb, while limits stay untouched
    const updated = await env.call<{ server: { name: string; maxRamMb: number; memoryLimitMb: number | null; cpuLimitPercent: number | null } }>(
      'PATCH',
      `/api/servers/${a.id}`,
      { name: 'Alpha 2', maxRamMb: 3072 },
      ann,
    );
    expect(updated.status).toBe(200);
    expect(updated.body.server).toMatchObject({ name: 'Alpha 2', maxRamMb: 3072, memoryLimitMb: 4096, cpuLimitPercent: 200 });

    const cleared = await env.call<{ server: { memoryLimitMb: number | null; cpuLimitPercent: number | null } }>(
      'PATCH',
      `/api/servers/${a.id}`,
      { memoryLimitMb: null, cpuLimitPercent: null },
      owner,
    );
    expect(cleared.status).toBe(200);
    expect(cleared.body.server).toMatchObject({ memoryLimitMb: null, cpuLimitPercent: null });
  });

  it('allows setting memory and CPU limits when no login is configured', async () => {
    env = await ServerEnv.create();
    const a = await env.addServer({ name: 'Alpha', minRamMb: 1024, maxRamMb: 2048 });
    const res = await env.call<{ server: { memoryLimitMb: number | null; cpuLimitPercent: number | null } }>(
      'PATCH',
      `/api/servers/${a.id}`,
      { memoryLimitMb: 4096, cpuLimitPercent: 200 },
    );
    expect(res.status).toBe(200);
    expect(res.body.server).toMatchObject({ memoryLimitMb: 4096, cpuLimitPercent: 200 });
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

  it('refuses version change mode copy for operators while keeping in-place allowed', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    const a = await env.addServer({ name: 'Alpha', mcVersion: '1.20.4' });
    const dir = env.serverDir(a.id);
    await mkdir(path.join(dir, 'world', 'region'), { recursive: true });
    await writeFile(path.join(dir, 'world', 'level.dat'), levelDat({ versionName: '1.20.4', versionId: 3700, dataVersion: 3700 }));
    await writeFile(path.join(dir, 'world', 'region', 'r.0.0.mca'), 'region');

    await env.call<AccountView>('POST', '/api/auth/users', { name: 'Ann', password: 'ann-password-1', role: 'operator', servers: null }, owner);
    const ann = await login('Ann', 'ann-password-1');

    // copy creates a new server: refused before any work starts, even for an operator with access to all servers
    const copyRes = await env.call('POST', `/api/servers/${a.id}/version`, { mcVersion: '1.21.1', mode: 'copy' }, ann);
    expect(copyRes.status).toBe(403);
    expect(copyRes.body).toMatchObject({ error: { code: 'ACCOUNT_FORBIDDEN' } });
    expect((await env.call<{ job: VersionJob | null }>('GET', `/api/servers/${a.id}/version/job`, undefined, owner)).body.job).toBeNull();
    expect((await env.call<{ servers: Array<{ id: string }> }>('GET', '/api/servers', undefined, owner)).body.servers).toHaveLength(1);

    // in-place stays allowed for operators
    const inPlace = await env.call<{ job: VersionJob }>('POST', `/api/servers/${a.id}/version`, { mcVersion: '1.21.1', mode: 'in-place' }, ann);
    expect(inPlace.status).toBe(202);
    const done = await waitFor(async () => {
      const job = (await env.call<{ job: VersionJob | null }>('GET', `/api/servers/${a.id}/version/job`, undefined, ann)).body.job;
      return job !== null && job.status !== 'running' ? job : undefined;
    });
    expect(done).toMatchObject({ status: 'done', result: { mode: 'in-place', serverId: a.id } });
    await env.services.install.idle();
    expect((await env.row(a.id))?.mcVersion).toBe('1.21.1');

    // the owner can still copy the server
    const ownerCopy = await env.call<{ job: VersionJob }>('POST', `/api/servers/${a.id}/version`, { mcVersion: '1.21.1', mode: 'copy' }, owner);
    expect(ownerCopy.status).toBe(202);
    const copyDone = await waitFor(async () => {
      const job = (await env.call<{ job: VersionJob | null }>('GET', `/api/servers/${a.id}/version/job`, undefined, owner)).body.job;
      return job !== null && job.mode === 'copy' && job.status !== 'running' ? job : undefined;
    });
    expect(copyDone.status).toBe('done');
    expect(copyDone.result?.serverId).not.toBe(a.id);
    await env.services.install.idle();
  });

  it('hides global activity entries from operators and keeps paging accurate', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    const a = await env.addServer({ name: 'Alpha' });
    const b = await env.addServer({ name: 'Beta' });
    await env.call<AccountView>('POST', '/api/auth/users', { name: 'Ann', password: 'ann-password-1', role: 'operator', servers: null }, owner);
    await env.call<AccountView>('POST', '/api/auth/users', { name: 'Bea', password: 'bea-password-1', role: 'operator', servers: [a.id] }, owner);
    const ann = await login('Ann', 'ann-password-1');
    const bea = await login('Bea', 'bea-password-1');
    await env.call('POST', '/api/auth/login', { username: 'Nobody', password: 'wrong-password' });

    // interleave global entries with server entries so paging has to skip null serverId rows
    await env.services.activity.record({ actorKind: 'owner', action: 'test.global.1' });
    await env.services.activity.record({ actorKind: 'owner', action: 'test.server.a1', serverId: a.id });
    await env.services.activity.record({ actorKind: 'owner', action: 'test.global.2' });
    await env.services.activity.record({ actorKind: 'owner', action: 'test.server.b1', serverId: b.id });
    await env.services.activity.record({ actorKind: 'owner', action: 'test.global.3' });
    await env.services.activity.record({ actorKind: 'owner', action: 'test.server.a2', serverId: a.id });
    await env.services.activity.record({ actorKind: 'owner', action: 'test.global.4' });
    await env.services.activity.record({ actorKind: 'owner', action: 'test.server.b2', serverId: b.id });
    await env.services.activity.record({ actorKind: 'owner', action: 'test.global.5' });

    const ownerAll = await env.call<ActivityPage>('GET', '/api/activity', undefined, owner);
    expect(ownerAll.body.entries.some((entry) => entry.serverId === null && entry.action === 'login.failed')).toBe(true);
    expect(ownerAll.body.entries.some((entry) => entry.action === 'test.global.5')).toBe(true);

    // operator with access to all servers (servers: null) still sees only server entries
    const annAll = await env.call<ActivityPage>('GET', '/api/activity', undefined, ann);
    expect(annAll.body.entries.every((entry) => entry.serverId !== null)).toBe(true);
    expect(annAll.body.entries.map((entry) => entry.action)).toEqual(['test.server.b2', 'test.server.a2', 'test.server.b1', 'test.server.a1']);

    // paging over server entries must not leave a trailing page for older global entries
    const page1 = await env.call<ActivityPage>('GET', '/api/activity?limit=2', undefined, ann);
    expect(page1.body.entries.map((entry) => entry.action)).toEqual(['test.server.b2', 'test.server.a2']);
    expect(page1.body.nextBefore).toBe(page1.body.entries[1]?.id);
    const page2 = await env.call<ActivityPage>('GET', `/api/activity?limit=2&before=${page1.body.nextBefore}`, undefined, ann);
    expect(page2.body.entries.map((entry) => entry.action)).toEqual(['test.server.b1', 'test.server.a1']);
    expect(page2.body.nextBefore).toBeNull();

    // operator limited to a server list sees only its servers, with accurate paging
    const beaPage1 = await env.call<ActivityPage>('GET', '/api/activity?limit=1', undefined, bea);
    expect(beaPage1.body.entries.map((entry) => entry.action)).toEqual(['test.server.a2']);
    expect(beaPage1.body.nextBefore).toBe(beaPage1.body.entries[0]?.id);
    const beaPage2 = await env.call<ActivityPage>('GET', `/api/activity?limit=1&before=${beaPage1.body.nextBefore}`, undefined, bea);
    expect(beaPage2.body.entries.map((entry) => entry.action)).toEqual(['test.server.a1']);
    expect(beaPage2.body.nextBefore).toBeNull();
    expect((await env.call<ActivityPage>('GET', `/api/activity?serverId=${b.id}`, undefined, bea)).body).toEqual({ entries: [], nextBefore: null });
  });

  it('checks server access on export routes while keeping 404 for unknown ids', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    const a = await env.addServer({ name: 'Alpha' });
    const b = await env.addServer({ name: 'Beta' });
    await writeWorld(env.serverDir(a.id), 'world');
    await writeWorld(env.serverDir(b.id), 'world');
    const created = await env.call<AccountView>('POST', '/api/auth/users', { name: 'Ann', password: 'ann-password-1', role: 'operator', servers: [a.id] }, owner);
    const ann = await login('Ann', 'ann-password-1');

    const expB = await env.call<{ export: ExportJobDto }>('POST', `/api/servers/${b.id}/exports`, { format: 'zip' }, owner);
    expect(expB.status).toBe(202);
    await env.services.exports.idle();
    const idB = expB.body.export.id;

    // Ann cannot inspect, download or delete an export of a server she may not see
    for (const [method, url] of [
      ['GET', `/api/exports/${idB}`],
      ['GET', `/api/exports/${idB}/download`],
      ['DELETE', `/api/exports/${idB}`],
    ] as const) {
      const res = await env.call(method, url, undefined, ann);
      expect(res.status, `${method} ${url}`).toBe(403);
      expect(res.body).toMatchObject({ error: { code: 'SERVER_FORBIDDEN' } });
    }
    expect((await env.call<{ export: ExportJobDto }>('GET', `/api/exports/${idB}`, undefined, owner)).body.export.status).toBe('ready');

    // unknown ids stay 404
    for (const [method, url] of [
      ['GET', '/api/exports/does-not-exist'],
      ['GET', '/api/exports/does-not-exist/download'],
      ['DELETE', '/api/exports/does-not-exist'],
    ] as const) {
      const res = await env.call(method, url, undefined, ann);
      expect(res.status, `${method} ${url}`).toBe(404);
      expect(res.body).toMatchObject({ error: { code: 'EXPORT_NOT_FOUND' } });
    }

    // Ann can use her own server's export until access to that server is revoked
    const expA = await env.call<{ export: ExportJobDto }>('POST', `/api/servers/${a.id}/exports`, { format: 'zip' }, ann);
    expect(expA.status).toBe(202);
    await env.services.exports.idle();
    const idA = expA.body.export.id;
    expect((await env.call('GET', `/api/exports/${idA}`, undefined, ann)).status).toBe(200);
    expect((await env.app.inject({ method: 'GET', url: `/api/exports/${idA}/download`, headers: ann })).statusCode).toBe(200);

    await env.call('PATCH', `/api/auth/users/${created.body.id}`, { servers: [] }, owner);
    for (const [method, url] of [
      ['GET', `/api/exports/${idA}`],
      ['GET', `/api/exports/${idA}/download`],
      ['DELETE', `/api/exports/${idA}`],
    ] as const) {
      const res = await env.call(method, url, undefined, ann);
      expect(res.status, `revoked ${method} ${url}`).toBe(403);
      expect(res.body).toMatchObject({ error: { code: 'SERVER_FORBIDDEN' } });
    }

    await env.call('PATCH', `/api/auth/users/${created.body.id}`, { servers: [a.id] }, owner);
    expect((await env.call('DELETE', `/api/exports/${idA}`, undefined, ann)).status).toBe(200);
  });

  it('hides unseen servers in disk and Java runtime views while DELETE runtime still checks all servers', async () => {
    const target = temurinTarget(process.platform, process.arch);
    const adoptium = new FakeAdoptium();
    adoptium.add({ major: 21, os: target.os, arch: target.arch, image: 'jre' });
    env = await ServerEnv.create({
      authToken: TOKEN,
      javaService: (dataDir) => managedKit(dataDir, { adoptium, platform: process.platform, arch: process.arch }).java,
    });
    await env.services.java.ensureManaged(21);

    const a = await env.addServer({ name: 'Alpha', requiredJavaMajor: 21 });
    const b = await env.addServer({ name: 'Beta', requiredJavaMajor: 21 });
    await writeWorld(env.serverDir(a.id), 'world');
    await writeWorld(env.serverDir(b.id), 'world');
    expect((await env.call('POST', `/api/servers/${a.id}/backups`, {}, owner)).status).toBe(202);
    expect((await env.call('POST', `/api/servers/${b.id}/backups`, {}, owner)).status).toBe(202);
    await env.services.backups.idle();

    expect((await env.call('POST', `/api/servers/${a.id}/start`, undefined, owner)).status).toBe(200);
    expect((await env.call('POST', `/api/servers/${b.id}/start`, undefined, owner)).status).toBe(200);
    await env.waitState(a.id, 'online');
    await env.waitState(b.id, 'online');

    await env.call<AccountView>('POST', '/api/auth/users', { name: 'Ann', password: 'ann-password-1', role: 'operator', servers: [a.id] }, owner);
    await env.call<AccountView>('POST', '/api/auth/users', { name: 'Cleo', password: 'cleo-password-1', role: 'operator', servers: [] }, owner);
    const ann = await login('Ann', 'ann-password-1');
    const cleo = await login('Cleo', 'cleo-password-1');

    // GET /api/system/disk: backups only list servers the principal may see
    const ownerDisk = await env.call<DiskInfo>('GET', '/api/system/disk', undefined, owner);
    expect(ownerDisk.body.backups.map((entry) => entry.serverId).sort()).toEqual([a.id, b.id].sort());
    const annDisk = await env.call<DiskInfo>('GET', '/api/system/disk', undefined, ann);
    expect(annDisk.body.backups.map((entry) => entry.serverId)).toEqual([a.id]);
    const cleoDisk = await env.call<DiskInfo>('GET', '/api/system/disk', undefined, cleo);
    expect(cleoDisk.body.backups).toEqual([]);

    // GET /api/system and GET /api/java/runtimes: managed inUseBy only lists servers the principal may see
    const ownerSys = await env.call<SystemInfo>('GET', '/api/system', undefined, owner);
    expect(ownerSys.body.managedJava[0]?.inUseBy.slice().sort()).toEqual([a.id, b.id].sort());
    const annSys = await env.call<SystemInfo>('GET', '/api/system', undefined, ann);
    expect(annSys.body.managedJava[0]?.inUseBy).toEqual([a.id]);
    const cleoSys = await env.call<SystemInfo>('GET', '/api/system', undefined, cleo);
    expect(cleoSys.body.managedJava[0]?.inUseBy).toEqual([]);

    const ownerJava = await env.call<{ managed: ManagedJavaDto[] }>('GET', '/api/java/runtimes', undefined, owner);
    expect(ownerJava.body.managed[0]?.inUseBy.slice().sort()).toEqual([a.id, b.id].sort());
    const annJava = await env.call<{ managed: ManagedJavaDto[] }>('GET', '/api/java/runtimes', undefined, ann);
    expect(annJava.body.managed[0]?.inUseBy).toEqual([a.id]);
    const cleoJava = await env.call<{ managed: ManagedJavaDto[] }>('GET', '/api/java/runtimes', undefined, cleo);
    expect(cleoJava.body.managed[0]?.inUseBy).toEqual([]);

    // DELETE of a runtime is owner-only and keeps considering every running server
    expect((await env.call('DELETE', '/api/java/runtimes/21', undefined, ann)).body).toMatchObject({ error: { code: 'ACCOUNT_FORBIDDEN' } });
    await env.call('POST', `/api/servers/${a.id}/stop`, undefined, owner);
    await env.waitState(a.id, 'offline');
    expect((await env.call<SystemInfo>('GET', '/api/system', undefined, ann)).body.managedJava[0]?.inUseBy).toEqual([]);
    expect((await env.call<{ managed: ManagedJavaDto[] }>('GET', '/api/java/runtimes', undefined, ann)).body.managed[0]?.inUseBy).toEqual([]);
    const inUse = await env.call('DELETE', '/api/java/runtimes/21', undefined, owner);
    expect(inUse.status).toBe(409);
    expect(inUse.body).toMatchObject({ error: { code: 'JAVA_IN_USE' } });

    await env.call('POST', `/api/servers/${b.id}/stop`, undefined, owner);
    await env.waitState(b.id, 'offline');
    expect((await env.call('DELETE', '/api/java/runtimes/21', undefined, owner)).status).toBe(200);
  });

  it('do not reveal the owner password through POST /api/auth/me/password, while owner routes still reject it', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    const created = await env.call<AccountView>('POST', '/api/auth/users', { name: 'Dana', password: 'dana-password-1', role: 'operator' }, owner);
    expect(created.status).toBe(201);
    const dana = await login('Dana', 'dana-password-1');

    // changing own password to the owner's must succeed instead of acting as an oracle
    const sameAsOwner = await env.call<AuthStatus>('POST', '/api/auth/me/password', { currentPassword: 'dana-password-1', newPassword: TOKEN }, dana);
    expect(sameAsOwner.status).toBe(200);
    expect((await login('Dana', TOKEN)).cookie).toMatch(/^cm_session=/);

    // owner-only routes still refuse reusing the owner password
    expect((await env.call('PATCH', `/api/auth/users/${created.body.id}`, { password: TOKEN }, owner)).body).toMatchObject({
      error: { code: 'ACCOUNT_PASSWORD_SAME' },
    });
    expect((await env.call('POST', '/api/auth/users', { name: 'Eve', password: TOKEN, role: 'operator' }, owner)).body).toMatchObject({
      error: { code: 'ACCOUNT_PASSWORD_SAME' },
    });
    expect((await env.call('PUT', '/api/auth/guest', { password: TOKEN }, owner)).body).toMatchObject({
      error: { code: 'GUEST_PASSWORD_SAME' },
    });
  });

  it('hides the holding server on PORT_IN_USE from users without access to it', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    const secret = await env.addServer({ name: 'Secret Base' });
    const shared = await env.addServer({ name: 'Public Hub', port: secret.port });
    expect((await env.call('POST', `/api/servers/${secret.id}/start`, undefined, owner)).status).toBe(200);
    await env.waitState(secret.id, 'online');

    await env.call<AccountView>('POST', '/api/auth/users', { name: 'Ann', password: 'ann-password-1', role: 'operator', servers: [shared.id] }, owner);
    await env.call<AccountView>('POST', '/api/auth/users', { name: 'Bea', password: 'bea-password-1', role: 'operator', servers: [shared.id, secret.id] }, owner);
    await env.call<AccountView>('POST', '/api/auth/users', { name: 'Gus', password: 'gus-password-1', role: 'guest', servers: [shared.id] }, owner);
    const ann = await login('Ann', 'ann-password-1');
    const bea = await login('Bea', 'bea-password-1');
    const gus = await login('Gus', 'gus-password-1');

    // an operator or guest without access to the holding server gets neither its name nor its id anywhere in the response
    for (const [label, method, url, headers] of [
      ['operator start', 'POST', `/api/servers/${shared.id}/start`, ann],
      ['operator restart', 'POST', `/api/servers/${shared.id}/restart`, ann],
      ['guest start', 'POST', `/api/servers/${shared.id}/start`, gus],
    ] as const) {
      const res = await env.call<{ error: { code: string; message: string; details?: Record<string, unknown> } }>(method, url, undefined, headers);
      expect(res.status, label).toBe(409);
      expect(res.body.error.code, label).toBe('PORT_IN_USE');
      expect(res.body.error.message, label).toContain(`Port ${secret.port} is already used by another server.`);
      expect(res.body.error.details, label).toEqual({ port: secret.port });
      const raw = JSON.stringify(res.body);
      expect(raw, label).not.toContain(secret.name);
      expect(raw, label).not.toContain(secret.id);
    }

    // the owner and an operator with access to the holding server still see its name and id
    for (const [label, headers] of [
      ['owner', owner],
      ['operator with access', bea],
    ] as const) {
      const res = await env.call<{ error: { code: string; message: string; details?: Record<string, unknown> } }>('POST', `/api/servers/${shared.id}/start`, undefined, headers);
      expect(res.status, label).toBe(409);
      expect(res.body.error.code, label).toBe('PORT_IN_USE');
      expect(res.body.error.message, label).toContain(secret.name);
      expect(res.body.error.details, label).toMatchObject({ port: secret.port, serverId: secret.id, serverName: secret.name });
    }
  });

  describe('the diagnosis of a crash', () => {
    // a server that failed before and is starting: its status still carries the diagnosis
    const diagnosed = async (): Promise<{ id: string; guest: { cookie: string } }> => {
      env = await ServerEnv.create({ authToken: TOKEN });
      env.spawner.mode = 'silent';
      const server = await env.addServer();
      await env.call('POST', '/api/auth/users', { name: 'Gus', password: 'gus-password-1', role: 'guest', servers: null }, owner);
      env.services.manager.markStartFailed(server.id, { text: 'The disk is full.', ref: { key: 'DISK_FULL', params: {} } });
      return { id: server.id, guest: await login('Gus', 'gus-password-1') };
    };
    type Answer = { status: Record<string, unknown> };

    it.each(['start', 'stop', 'restart'])('is not in the answer of %s for a guest, but for the owner', async (route) => {
      const { id, guest } = await diagnosed();
      // stop needs a server that runs
      if (route === 'stop') await env.call('POST', `/api/servers/${id}/start`, undefined, owner);
      const forGuest = await env.call<Answer>('POST', `/api/servers/${id}/${route}`, undefined, guest);
      expect(forGuest.status).toBe(200);
      expect(forGuest.body.status).toHaveProperty('state');
      expect(forGuest.body.status).not.toHaveProperty('diagnosis');
      await env.call('POST', `/api/servers/${id}/kill`, undefined, owner);
      await env.waitState(id, 'offline');

      if (route === 'stop') await env.call('POST', `/api/servers/${id}/start`, undefined, owner);
      const forOwner = await env.call<Answer>('POST', `/api/servers/${id}/${route}`, undefined, owner);
      expect(forOwner.body.status).toMatchObject({ diagnosis: { causes: [{ code: 'disk-full' }] } });
    });

    it('reaches a guest on no other way', async () => {
      const { id, guest } = await diagnosed();
      const list = await env.call('GET', '/api/guest/servers', undefined, guest);
      expect(list.status).toBe(200);
      expect(JSON.stringify(list.body)).not.toContain('diagnosis');
      for (const [method, url] of [
        ['GET', '/api/servers'],
        ['GET', `/api/servers/${id}`],
        ['GET', '/api/events'],
        ['GET', `/api/servers/${id}/console`],
        ['GET', `/api/servers/${id}/console/history`],
        ['POST', `/api/servers/${id}/command`],
        ['POST', `/api/servers/${id}/kill`],
      ] as const) {
        expect((await env.call(method, url, method === 'POST' ? {} : undefined, guest)).status, url).toBe(403);
      }
    });
  });
});

describe('activity paging and write serialization', () => {
  it('pages server activity with the (server_id, id) index', async () => {
    const t = await createTestDb();
    try {
      const log = new ActivityLog(t.db);
      for (let i = 1; i <= 5; i++) {
        await log.record({ actorKind: 'owner', action: `a.${i}`, serverId: 's-a' });
        await log.record({ actorKind: 'owner', action: `b.${i}`, serverId: 's-b' });
      }
      const plan = await t.client.execute("EXPLAIN QUERY PLAN SELECT * FROM activity WHERE server_id = 's-a' AND id < 100 ORDER BY id DESC LIMIT 3");
      const detail = plan.rows.map((row) => String(row['detail'] ?? '')).join(' ');
      expect(detail).toContain('activity_server_id_idx');

      const p1 = await log.list({ serverId: 's-a', limit: 2 });
      expect(p1.entries.map((entry) => entry.action)).toEqual(['a.5', 'a.4']);
      expect(p1.nextBefore).toBe(p1.entries[1]?.id);
      const p2 = await log.list({ serverId: 's-a', limit: 2, before: p1.nextBefore ?? undefined });
      expect(p2.entries.map((entry) => entry.action)).toEqual(['a.3', 'a.2']);
      const p3 = await log.list({ serverId: 's-a', limit: 2, before: p2.nextBefore ?? undefined });
      expect(p3.entries.map((entry) => entry.action)).toEqual(['a.1']);
      expect(p3.nextBefore).toBeNull();
    } finally {
      await t.cleanup();
    }
  });

  it('queues activity and user writes behind an open transaction without SQLITE_BUSY or deadlock', async () => {
    const t = await createTestDb();
    try {
      let now = Date.parse('2026-12-07T10:00:00Z');
      const warnings: unknown[] = [];
      const log = new ActivityLog(t.db, { warn: (obj, msg) => warnings.push([obj, msg]) }, () => now);
      const userStore = new UserStore(t.db, { N: 1024, r: 8, p: 1 }, () => now);
      const member = await userStore.create({ name: 'Alex', password: 'alex-password-1', role: 'operator', servers: ['s1', 's2'] });
      // seed an old activity entry so record() also triggers prune()
      await log.record({ actorKind: 'owner', action: 'old.entry', serverId: 's1' });
      now += 100 * 24 * 3600 * 1000;

      let entered!: () => void;
      const inTx = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      // hold SQLite's write lock open in a transaction while concurrent writes arrive
      const holder = t.db.transaction(async (tx) => {
        await tx.insert(appSettings).values({ key: 'test.lock', value: '1', updatedAt: new Date(now) });
        entered();
        await gate;
      });
      await inTx;

      const recorded = log.record({ actorKind: 'owner', action: 'during.tx', serverId: 's1' });
      const touched = userStore.touchLogin(member.id);
      const forgot = userStore.forgetServer('s1');

      release();
      await Promise.all([holder, recorded, touched, forgot]);

      expect(warnings).toEqual([]);
      const page = await log.list({ serverId: 's1' });
      expect(page.entries.map((entry) => entry.action)).toEqual(['during.tx']);
      const row = (await t.db.select().from(users).where(eq(users.id, member.id)))[0];
      expect(row?.lastLoginAt?.getTime()).toBe(now);
      expect(JSON.parse(row?.servers ?? '[]')).toEqual(['s2']);
    } finally {
      await t.cleanup();
    }
  });
});
