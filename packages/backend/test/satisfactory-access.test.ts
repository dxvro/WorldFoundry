import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SatisfactoryAccessService } from '../src/games/satisfactory/access.js';
import { parseSatisfactorySettings, SatisfactoryAdapter } from '../src/games/satisfactory/adapter.js';
import { healthCheck, passwordlessLogin, SatisfactoryClients, SatisfactoryNoAnswer } from '../src/games/satisfactory/api.js';
import { permits, SHARED_GUEST, type Principal } from '../src/http/permissions.js';
import type { SteamCmd } from '../src/steam/steamcmd.js';
import type { ServerState } from '../src/process/types.js';
import { FakeSatisfactoryApi } from './fake-satisfactory-api.js';
import { ServerEnv } from './server-env.js';

const ADMIN = 'the-admin-secret';
const PLAYERS = 'the player password';
const SETTINGS = { branch: 'public', reliablePort: 8888 };

let env: ServerEnv;
let game: FakeSatisfactoryApi;
let id: string;
let state: ServerState;
const logs: string[] = [];
const answers: string[] = [];

beforeEach(async () => {
  logs.length = 0;
  answers.length = 0;
  env = await ServerEnv.create({ logStream: { write: (chunk) => logs.push(chunk) }, config: { logLevel: 'trace' }, portProbe: async () => 'free' });
  game = await FakeSatisfactoryApi.start();
  id = (await env.addServer({ game: 'satisfactory', name: 'Factory', mcVersion: '', port: game.port, gameSettings: JSON.stringify(SETTINGS) })).id;
  state = 'online';
  const status = env.services.manager.status.bind(env.services.manager);
  vi.spyOn(env.services.manager, 'status').mockImplementation((serverId) => ({ ...status(serverId), state }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await game.close();
  await env.close();
});

const call = async (method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown) => {
  const res = await env.call<Record<string, unknown> & { error?: { code: string; message: string } }>(method, `/api/servers/${id}/satisfactory/${path}`, body);
  answers.push(JSON.stringify(res.body));
  return res;
};
const view = async () => (await call('GET', 'access')).body;
const settings = async () => JSON.parse((await env.row(id))?.gameSettings ?? '') as Record<string, unknown>;
const claimed = (clientPassword = ''): void => {
  game.adminPassword = ADMIN;
  game.clientPassword = clientPassword;
};
const adapter = (): SatisfactoryAdapter => new SatisfactoryAdapter({ steam: {} as SteamCmd });

// nothing of the admin password or the texts of the game may be left anywhere
const expectNoLeak = async (): Promise<void> => {
  const activity = JSON.stringify((await env.call('GET', '/api/activity')).body);
  const server = JSON.stringify((await env.call('GET', `/api/servers/${id}`)).body);
  const consoleLines = JSON.stringify(env.services.manager.history(id));
  for (const text of [logs.join(''), answers.join(''), activity, server, consoleLines, JSON.stringify(await env.row(id))]) {
    expect(text).not.toContain(ADMIN);
    expect(text).not.toContain('text of the game');
  }
  expect(logs.join('')).not.toContain(PLAYERS);
  expect(activity).not.toContain(PLAYERS);
};

describe('the state of a Satisfactory server', () => {
  it('asks nothing while the server is not online', async () => {
    for (const next of ['offline', 'starting'] as const) {
      state = next;
      expect(await view()).toEqual({ online: false, claimed: null, hasPassword: null, passwordKnown: null });
      expect((await call('PUT', 'password', { adminPassword: ADMIN, password: PLAYERS })).body.error?.code).toBe('SATISFACTORY_NOT_ONLINE');
    }
    expect(game.calls).toEqual([]);
  });

  it('tells apart not claimed, no password, a password that is not known and one that is', async () => {
    expect(await view()).toEqual({ online: true, claimed: false, hasPassword: false, passwordKnown: null });
    claimed();
    expect(await view()).toEqual({ online: true, claimed: true, hasPassword: false, passwordKnown: null });
    claimed(PLAYERS);
    expect(await view()).toEqual({ online: true, claimed: true, hasPassword: true, passwordKnown: false });
    expect((await call('POST', 'password/check', { password: PLAYERS })).body).toEqual({ online: true, claimed: true, hasPassword: true, passwordKnown: true });
    expect(await view()).toEqual({ online: true, claimed: true, hasPassword: true, passwordKnown: true });
  });

  it('is refused for another game', async () => {
    id = (await env.addServer()).id;
    expect((await call('GET', 'access')).body.error?.code).toBe('GAME_FEATURE_UNSUPPORTED');
  });
});

describe('the player password', () => {
  it('is set and removed with the admin password, and stored only after the game accepted it', async () => {
    claimed();
    const set = await call('PUT', 'password', { adminPassword: ADMIN, password: PLAYERS });
    expect(set).toMatchObject({ status: 200, body: { claimed: true, hasPassword: true, passwordKnown: true } });
    expect(game.clientPassword).toBe(PLAYERS);
    expect(await settings()).toEqual({ ...SETTINGS, password: PLAYERS });

    expect((await call('PUT', 'password', { adminPassword: 'not-the-one', password: 'another' })).body.error?.code).toBe('SATISFACTORY_ADMIN_PASSWORD_WRONG');
    // the player password is no admin password
    expect((await call('PUT', 'password', { adminPassword: PLAYERS, password: 'another' })).body.error?.code).toBe('SATISFACTORY_ADMIN_PASSWORD_WRONG');
    expect(await settings()).toEqual({ ...SETTINGS, password: PLAYERS });

    expect((await call('PUT', 'password', { adminPassword: ADMIN, password: null })).body).toMatchObject({ hasPassword: false, passwordKnown: null });
    expect(game.clientPassword).toBe('');
    expect(await settings()).toEqual(SETTINGS);
    await expectNoLeak();
  });

  it('has an error of its own for each refusal of the game', async () => {
    expect((await call('PUT', 'password', { adminPassword: ADMIN, password: PLAYERS })).body.error?.code).toBe('SATISFACTORY_NOT_CLAIMED');
    claimed();
    expect((await call('PUT', 'password', { adminPassword: ADMIN, password: ADMIN })).body.error?.code).toBe('SATISFACTORY_PASSWORD_IN_USE');
    for (const [trouble, code] of [['garbage', 'SATISFACTORY_NO_ANSWER'], ['huge', 'SATISFACTORY_NO_ANSWER'], ['unauthorized', 'SATISFACTORY_REFUSED'], ['odd-error', 'SATISFACTORY_REFUSED']] as const) {
      game.trouble.set('SetClientPassword', trouble);
      expect((await call('PUT', 'password', { adminPassword: ADMIN, password: PLAYERS })).body.error?.code, trouble).toBe(code);
    }
    expect(await settings()).toEqual(SETTINGS);
    await expectNoLeak();
  });

  it('tells a player password from the admin password, however the game refuses it', async () => {
    for (const answer of ['wrong_password', 'insufficient_scope', 401, 403] as const) {
      claimed(PLAYERS);
      game.playerAsAdmin = answer;
      expect((await call('PUT', 'password', { adminPassword: PLAYERS, password: 'another' })).body.error?.code, String(answer)).toBe('SATISFACTORY_ADMIN_PASSWORD_WRONG');
      expect((await call('POST', 'password/check', { password: PLAYERS })).status, String(answer)).toBe(200);
    }
    expect(game.clientPassword).toBe(PLAYERS);
  });

  it('cannot be checked on a server that is not claimed', async () => {
    expect((await call('POST', 'password/check', { password: PLAYERS })).body.error?.code).toBe('SATISFACTORY_NOT_CLAIMED');
    expect(await settings()).toEqual(SETTINGS);
  });

  it('gives up on a game that hangs or never finishes its answer', async () => {
    claimed();
    const access = new SatisfactoryAccessService({ db: env.t.db, lock: env.services.lock, bus: env.services.bus, manager: env.services.manager, clients: new SatisfactoryClients(), timeoutMs: 300 });
    for (const trouble of ['hang', 'drip'] as const) {
      game.trouble.set('SetClientPassword', trouble);
      await expect(access.setPassword(id, { adminPassword: ADMIN, password: PLAYERS })).rejects.toMatchObject({ code: 'SATISFACTORY_NO_ANSWER', statusCode: 504 });
      game.trouble.set('PasswordlessLogin', trouble);
      await expect(access.view(id)).rejects.toMatchObject({ code: 'SATISFACTORY_STATE_UNKNOWN', statusCode: 504 });
    }
    expect(await settings()).toEqual(SETTINGS);
  });

  it('takes 1 to 64 characters without control characters, exactly as typed', async () => {
    claimed();
    for (const password of ['', 'x'.repeat(65), 'a\nb', 'a\u0085b']) expect((await call('PUT', 'password', { adminPassword: ADMIN, password })).status, JSON.stringify(password)).toBe(400);
    expect(game.calls).toEqual([]);
    expect((await call('PUT', 'password', { adminPassword: ADMIN, password: ' "ä ' })).status).toBe(200);
    expect(game.clientPassword).toBe(' "ä ');
    expect((await settings())['password']).toBe(' "ä ');
  });

  it('makes one change at a time', async () => {
    claimed();
    await Promise.all([call('PUT', 'password', { adminPassword: ADMIN, password: 'first' }), call('PUT', 'password', { adminPassword: ADMIN, password: 'second' })]);
    expect(game.calls.map(({ fn }) => fn)).toEqual(['PasswordLogin', 'SetClientPassword', 'PasswordLogin', 'SetClientPassword']);
    expect((await settings())['password']).toBe(game.clientPassword);
  });

  it('that was set in the game is stored only when it is right, and never when it is the admin password', async () => {
    claimed(PLAYERS);
    expect((await call('POST', 'password/check', { password: 'wrong' })).body.error?.code).toBe('SATISFACTORY_PASSWORD_WRONG');
    expect((await call('POST', 'password/check', { password: ADMIN })).body.error?.code).toBe('SATISFACTORY_PASSWORD_IN_USE');
    // whose password it is stays open here
    game.trouble.set('PasswordLogin', 'odd-error');
    expect((await call('POST', 'password/check', { password: ADMIN })).body.error?.code).toBe('SATISFACTORY_REFUSED');
    expect(await settings()).toEqual(SETTINGS);
    game.trouble.clear();
    expect((await call('POST', 'password/check', { password: PLAYERS })).status).toBe(200);
    expect(await settings()).toEqual({ ...SETTINGS, password: PLAYERS });
    await expectNoLeak();
  });
});

describe('claiming', () => {
  it('sets the name, the admin password and the player password', async () => {
    const res = await call('POST', 'claim', { adminPassword: ADMIN, password: PLAYERS });
    expect(res).toMatchObject({ status: 200, body: { access: { claimed: true, hasPassword: true, passwordKnown: true }, passwordError: null } });
    expect([game.serverName, game.adminPassword, game.clientPassword]).toEqual(['Factory', ADMIN, PLAYERS]);
    expect(await settings()).toEqual({ ...SETTINGS, password: PLAYERS });
    expect((await call('POST', 'claim', { adminPassword: 'another-admin' })).body.error?.code).toBe('SATISFACTORY_ALREADY_CLAIMED');
    await expectNoLeak();
  });

  it('works without a player password', async () => {
    expect((await call('POST', 'claim', { adminPassword: ADMIN })).body).toEqual({ access: { online: true, claimed: true, hasPassword: false, passwordKnown: null }, passwordError: null });
    expect(game.countOf('SetClientPassword')).toBe(0);
    expect(await settings()).toEqual(SETTINGS);
  });

  it('without a player password forgets the one from before', async () => {
    claimed();
    await call('PUT', 'password', { adminPassword: ADMIN, password: PLAYERS });
    game.adminPassword = null;
    game.clientPassword = '';
    expect((await call('POST', 'claim', { adminPassword: ADMIN })).status).toBe(200);
    expect(await settings()).toEqual(SETTINGS);
  });

  it('changes nothing with an admin password that is too short or the same as the player password', async () => {
    expect((await call('POST', 'claim', { adminPassword: '1234567' })).status).toBe(400);
    expect((await call('POST', 'claim', { adminPassword: ADMIN, password: ADMIN })).body.error?.code).toBe('SATISFACTORY_PASSWORD_IN_USE');
    expect(game.calls).toEqual([]);
  });

  it('says so when the server is claimed but the player password could not be set', async () => {
    game.trouble.set('SetClientPassword', 'odd-error');
    const res = await call('POST', 'claim', { adminPassword: ADMIN, password: PLAYERS });
    expect(res).toMatchObject({ status: 200, body: { access: { claimed: true, hasPassword: null }, passwordError: { code: 'SATISFACTORY_REFUSED' } } });
    expect(await settings()).toEqual(SETTINGS);
    expect(await view()).toMatchObject({ claimed: true, hasPassword: false });
    await expectNoLeak();
  });

  it('notices that somebody claimed the server meanwhile', async () => {
    game.trouble.set('ClaimServer', 'odd-error');
    expect((await call('POST', 'claim', { adminPassword: ADMIN })).body.error?.code).toBe('SATISFACTORY_REFUSED');
    game.trouble.clear();
    claimed();
    expect((await call('POST', 'claim', { adminPassword: 'another-admin' })).body.error?.code).toBe('SATISFACTORY_ALREADY_CLAIMED');
    expect(game.adminPassword).toBe(ADMIN);
  });
});

describe('the number of players', () => {
  const count = async (from: SatisfactoryAdapter) => (await from.playerList((await env.row(id)) as NonNullable<Awaited<ReturnType<ServerEnv['row']>>>)).count;

  it('comes with and without a player password, and is unknown with one that is not known', async () => {
    const satisfactory = adapter();
    expect(await count(satisfactory)).toBe(2);
    claimed(PLAYERS);
    expect(await count(satisfactory)).toBeNull();
    await call('POST', 'password/check', { password: PLAYERS });
    expect(await count(satisfactory)).toBe(2);
    game.trouble.set('QueryServerState', 'garbage');
    await expect(count(satisfactory)).rejects.toBeInstanceOf(SatisfactoryNoAnswer);
  });

  it('does not try a wrong password again and again', async () => {
    let now = 0;
    const clients = new SatisfactoryClients(() => now);
    claimed('changed in the game');
    for (let i = 0; i < 3; i++) expect(await clients.playerCount(id, game.port, PLAYERS)).toBeNull();
    expect(game.countOf('PasswordLogin')).toBe(1);
    // another password, a start of the server and some minutes later are new chances
    expect(await clients.playerCount(id, game.port, 'changed in the game')).toBe(2);
    expect(await clients.playerCount(id, game.port, PLAYERS)).toBeNull();
    clients.forget(id);
    expect(await clients.playerCount(id, game.port, PLAYERS)).toBeNull();
    expect(game.countOf('PasswordLogin')).toBe(4);
    now += 5 * 60_000;
    game.clientPassword = PLAYERS;
    expect(await clients.playerCount(id, game.port, PLAYERS)).toBe(2);
  });

  it('is asked with the new password without a restart of the server', async () => {
    const program = adapter().executable(env.serverDir(id));
    await mkdir(path.dirname(program), { recursive: true });
    await writeFile(program, '', { mode: 0o755 });
    state = 'offline';
    vi.restoreAllMocks();
    claimed(PLAYERS);
    const { manager } = env.services;
    await manager.start(id);
    await vi.waitFor(() => expect(manager.status(id).state).toBe('online'), 15_000);
    expect(await manager.confirmPlayerCount(id)).toBeNull();
    expect((await call('POST', 'password/check', { password: PLAYERS })).status).toBe(200);
    expect(await manager.confirmPlayerCount(id)).toBe(2);
    await manager.kill(id);
  }, 30_000);
});

describe('around it', () => {
  it('reads the settings of servers from before', () => {
    expect(parseSatisfactorySettings({ gameSettings: JSON.stringify(SETTINGS) })).toEqual(SETTINGS);
  });

  it('answers the health check, and null for a login that needs a password', async () => {
    expect(await healthCheck(game.port)).toBe(true);
    game.trouble.set('HealthCheck', 'garbage');
    expect(await healthCheck(game.port)).toBe(false);
    game.trouble.set('HealthCheck', 'hang');
    expect(await healthCheck(game.port, 100)).toBe(false);
    claimed();
    expect(await passwordlessLogin(game.port, 'InitialAdmin')).toBeNull();
  });

  it('is open to operators of the server and closed to guests', async () => {
    const operator: Principal = { role: 'operator', kind: 'member', userId: 'u', name: 'u', servers: [id] };
    for (const [method, path] of [['GET', 'access'], ['POST', 'claim'], ['PUT', 'password'], ['POST', 'password/check']] as const) {
      const route = `/api/servers/:serverId/satisfactory/${path}`;
      expect(permits(operator, method, route)).toBe(true);
      expect(permits(SHARED_GUEST, method, route)).toBe(false);
    }
  });

  it('copies the password with the server', async () => {
    claimed();
    await call('PUT', 'password', { adminPassword: ADMIN, password: PLAYERS });
    state = 'offline';
    const res = await env.call<{ job: { cloneId: string; status: string } }>('POST', `/api/servers/${id}/clone`, { name: 'Copy', world: true });
    expect(res.status).toBe(202);
    expect(JSON.parse((await env.row(res.body.job.cloneId))?.gameSettings ?? '')).toMatchObject({ password: PLAYERS });
    await vi.waitFor(async () => expect((await env.row(res.body.job.cloneId))?.installState).toBe('installed'));
  });
});
