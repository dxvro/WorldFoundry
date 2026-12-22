import { afterEach, describe, expect, it, vi } from 'vitest';

const blocked = vi.hoisted(() => ({ from: null as RegExp | null, rm: null as RegExp | null, code: 'EIO' }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      if (blocked.from?.test(from) === true) throw Object.assign(new Error('blocked'), { code: blocked.code, path: from });
      return actual.rename(from, to);
    },
    rm: async (target: string, options?: Parameters<typeof actual.rm>[1]) => {
      if (blocked.rm?.test(target) === true) throw Object.assign(new Error('blocked'), { code: blocked.code, path: target });
      return actual.rm(target, options);
    },
    unlink: async (target: Buffer | string) => {
      if (blocked.rm?.test(String(target)) === true) throw Object.assign(new Error('blocked'), { code: blocked.code, path: String(target) });
      return actual.unlink(target);
    },
  };
});

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { BackupDto, BackupListResponse, ImportJobDto, WorldResetResponse } from '../src/contract.js';
import { servers, type Server } from '../src/db/schema.js';
import { GAME_IDS, type GameId } from '../src/games/types.js';
import { AppError } from '../src/http/errors.js';
import { permits } from '../src/http/permissions.js';
import { buildZip } from './archive-builders.js';
import { ServerEnv, waitFor, type EnvOptions } from './server-env.js';
import { worldEntries } from './world-fixtures.js';

type Body = WorldResetResponse & { error: { code: string } };

let env: ServerEnv;
afterEach(async () => {
  blocked.from = null;
  blocked.rm = null;
  await env.close();
});

const put = async (file: string, text = 'x'): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
};
const exists = (file: string): Promise<boolean> =>
  stat(file).then(
    () => true,
    () => false,
  );
const request = (id: string, body?: unknown) => env.call<Body>('POST', `/api/servers/${id}/reset-world`, body);
const reset = (id: string, body = { backup: false }) => request(id, body);
const backupsOf = async (id: string): Promise<BackupDto[]> => (await env.call<BackupListResponse>('GET', `/api/servers/${id}/backups`)).body.backups;
const at = (id: string, ...parts: string[]): string => path.join(env.serverDir(id), ...parts);
const leftovers = async (id: string): Promise<string[]> => (await readdir(env.serverDir(id))).filter((name) => name.startsWith('.reset-'));

async function minecraft(options: EnvOptions = {}): Promise<string> {
  env = await ServerEnv.create(options);
  const { id } = await env.addServer();
  await put(at(id, 'world', 'level.dat'), 'level');
  await put(at(id, 'world_nether', 'DIM-1', 'r.mca'), 'nether');
  await put(at(id, 'world_the_end', 'DIM1', 'r.mca'), 'end');
  await put(at(id, 'mods', 'a.jar'));
  await put(at(id, 'ops.json'), '[]');
  return id;
}
const worldIsThere = async (id: string): Promise<void> => {
  expect(await readFile(at(id, 'world', 'level.dat'), 'utf8')).toBe('level');
  expect(await readFile(at(id, 'world_nether', 'DIM-1', 'r.mca'), 'utf8')).toBe('nether');
  expect(await readFile(at(id, 'world_the_end', 'DIM1', 'r.mca'), 'utf8')).toBe('end');
};

async function steamGame(game: GameId): Promise<Server> {
  const columns = await env.services.games.get(game).createColumns?.({ game, name: 'Original' }, []);
  return env.addServer({ ...columns, game, launchSpec: null });
}

describe('resetting a Minecraft world', () => {
  it('removes the world with its dimensions, after a safety backup that can be restored', async () => {
    const id = await minecraft();
    const res = await reset(id, { backup: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.safety).toMatchObject({ kind: 'safety', status: 'ok', worlds: ['world', 'world_nether', 'world_the_end'], noteRef: { key: 'BACKUP_NOTE_BEFORE_RESET' } });
    expect((await readdir(env.serverDir(id))).sort()).toEqual(['mods', 'ops.json', 'server.jar']);
    expect((await env.call('POST', `/api/servers/${id}/backups/${res.body.safety?.id}/restore`)).status).toBe(200);
    await worldIsThere(id);
  });

  it('makes no backup when none is wanted, and keeps the existing ones', async () => {
    const id = await minecraft();
    await env.services.backups.startAndWait(id, 'manual');
    const res = await reset(id, { backup: false });
    expect(res).toMatchObject({ status: 200, body: { safety: null } });
    expect((await backupsOf(id)).map((backup) => backup.kind)).toEqual(['manual']);
    expect(await exists(at(id, 'world'))).toBe(false);
    expect(await leftovers(id)).toEqual([]);
  });

  it('removes nothing when the backup fails', async () => {
    const id = await minecraft({ freeSpace: async () => 10 });
    const res = await reset(id, { backup: true });
    expect(res).toMatchObject({ status: 507, body: { error: { code: 'DISK_FULL' } } });
    await worldIsThere(id);
    expect(await leftovers(id)).toEqual([]);
  });

  it.each([[undefined], [{}], [{ backup: 'yes' }], [{ backup: null }], [{ backup: false, force: true }]])('refuses the body %j', async (body) => {
    const id = await minecraft();
    expect(await request(id, body)).toMatchObject({ status: 400, body: { error: { code: 'VALIDATION_ERROR' } } });
    await worldIsThere(id);
  });

  it('refuses a running, an unknown and a not installed server', async () => {
    const id = await minecraft();
    expect((await env.call('POST', `/api/servers/${id}/start`)).status).toBeLessThan(300);
    expect(await reset(id, { backup: true })).toMatchObject({ status: 409, body: { error: { code: 'SERVER_RUNNING' } } });
    expect(await backupsOf(id)).toEqual([]);
    await worldIsThere(id);
    expect((await reset(randomUUID())).status).toBe(404);
    expect((await reset((await env.addServer({ installState: 'failed' })).id)).body.error.code).toBe('SERVER_NOT_INSTALLED');
  });

  it('refuses a server without a world, also one with empty folders, and makes no backup', async () => {
    env = await ServerEnv.create();
    const { id } = await env.addServer();
    expect(await reset(id, { backup: true })).toMatchObject({ status: 409, body: { error: { code: 'WORLD_RESET_NO_WORLD' } } });
    await mkdir(at(id, 'world', 'region'), { recursive: true });
    expect((await reset(id, { backup: true })).body.error.code).toBe('WORLD_RESET_NO_WORLD');
    expect(await backupsOf(id)).toEqual([]);
  });

  it.runIf(process.platform !== 'win32')('refuses a world behind a link and removes links inside a world without following them', async () => {
    const id = await minecraft();
    const outside = path.join(env.config.dataDir, 'outside');
    await put(path.join(outside, 'level.dat'));
    await symlink(outside, at(id, 'world', 'linked'));
    expect((await reset(id)).status).toBe(200);
    expect(await exists(path.join(outside, 'level.dat'))).toBe(true);
    await symlink(outside, at(id, 'world'));
    expect(await reset(id)).toMatchObject({ status: 409, body: { error: { code: 'WORLD_RESET_SHARED' } } });
    expect(await exists(at(id, 'world', 'level.dat'))).toBe(true);
  });

  it.runIf(process.platform !== 'win32')('refuses a server whose whole folder is a link', async () => {
    const id = await minecraft();
    const outside = path.join(env.config.dataDir, 'outside');
    await mkdir(env.config.dataDir, { recursive: true });
    await rename(env.serverDir(id), outside);
    await symlink(outside, env.serverDir(id));
    for (const backup of [true, false]) expect(await reset(id, { backup })).toMatchObject({ status: 409, body: { error: { code: 'WORLD_RESET_SHARED' } } });
    await worldIsThere(id);
    expect(await backupsOf(id)).toEqual([]);
  });

  it('is for owners and operators', () => {
    const operator = { role: 'operator', kind: 'member', userId: 'u', name: 'Ann', servers: null } as const;
    expect(permits(operator, 'POST', '/api/servers/:serverId/reset-world')).toBe(true);
    expect(permits({ ...operator, role: 'guest' }, 'POST', '/api/servers/:serverId/reset-world')).toBe(false);
  });
});

describe('a reset that does not get through', () => {
  it.each([['a dimension', /world_the_end$/], ['the finished folder', /\.reset-old-[^\\/]+$/]])('puts everything back when %s cannot be moved', async (_name, from) => {
    const id = await minecraft();
    blocked.from = from;
    expect((await reset(id)).status).toBe(500);
    await worldIsThere(id);
    expect(await leftovers(id)).toEqual([]);
  });

  it('has reset the world even when the old data cannot be deleted, and deletes it at the next start', async () => {
    const id = await minecraft();
    blocked.rm = /\.reset-done-/;
    expect((await reset(id)).status).toBe(200);
    expect(await exists(at(id, 'world'))).toBe(false);
    expect(await leftovers(id)).toEqual([expect.stringMatching(/^\.reset-done-/)]);
    blocked.rm = null;
    expect(await env.services.worldResets.recoverInterrupted()).toBe(0);
    await env.services.leftovers.idle();
    expect(await leftovers(id)).toEqual([]);
  });

  it('puts a half moved world back at the start of WorldFoundry, before a server starts', async () => {
    const id = randomUUID();
    env = await ServerEnv.create({
      prepare: async ({ t, config }) => {
        const now = new Date();
        await t.db.insert(servers).values({ id, name: 'Half', loader: 'vanilla', mcVersion: '1.21.1', installState: 'installed', createdAt: now, updatedAt: now });
        const dir = path.join(config.serversDir, id);
        await put(path.join(dir, '.reset-old-1', 'moves.json'), JSON.stringify(['world', 'world_nether', 'world_the_end']));
        await put(path.join(dir, '.reset-old-1', '0', 'level.dat'), 'level');
        await put(path.join(dir, '.reset-old-1', '1', 'DIM-1', 'r.mca'), 'nether');
        await put(path.join(dir, 'world_the_end', 'DIM1', 'r.mca'), 'end');
        // a crash before the first move
        await put(path.join(dir, '.reset-old-2', 'moves.json'), '["wor');
      },
    });
    await env.services.leftovers.idle();
    await worldIsThere(id);
    expect(await leftovers(id)).toEqual([]);
  });

  it('never overwrites a new world and never deletes or misplaces the old one', async () => {
    const id = await minecraft();
    await put(at(id, '.reset-old-1', 'moves.json'), '["world"]');
    await put(at(id, '.reset-old-1', '0', 'level.dat'), 'older');
    await put(at(id, '.reset-old-2', 'moves.json'), '["../elsewhere"]');
    await put(at(id, '.reset-old-2', '0'), 'x');
    await put(at(id, '.reset-old-3', '0'), 'x');
    expect(await env.services.worldResets.recoverInterrupted()).toBe(0);
    await env.services.leftovers.idle();
    await worldIsThere(id);
    expect(await leftovers(id)).toHaveLength(3);
    expect(await readFile(at(id, '.reset-old-1', '0', 'level.dat'), 'utf8')).toBe('older');
    expect(await exists(path.join(env.config.serversDir, 'elsewhere'))).toBe(false);
  });

  it('counts only worlds that were put back', async () => {
    const id = await minecraft();
    await put(at(id, '.reset-old-1', 'moves.json'), '["elsewhere"]');
    await mkdir(at(id, '.reset-old-2'));
    expect(await env.services.worldResets.recoverInterrupted()).toBe(0);
    await env.services.leftovers.idle();
    expect(await leftovers(id)).toEqual([]);
    await put(at(id, '.reset-old-3', 'moves.json'), '["elsewhere"]');
    await put(at(id, '.reset-old-3', '0', 'a'));
    expect(await env.services.worldResets.recoverInterrupted()).toBe(1);
    expect(await exists(at(id, 'elsewhere', 'a'))).toBe(true);
  });

  it.runIf(process.platform !== 'win32')('does not put a world back into the place of a link, also with a slash at the end', async () => {
    const id = await minecraft();
    await symlink(path.join(env.config.dataDir, 'missing'), at(id, 'linked'));
    await put(at(id, '.reset-old-1', 'moves.json'), '["linked/"]');
    await put(at(id, '.reset-old-1', '0', 'a'));
    expect(await env.services.worldResets.recoverInterrupted()).toBe(0);
    await env.services.leftovers.idle();
    expect(await exists(at(id, '.reset-old-1', '0', 'a'))).toBe(true);
  });
});

describe('what else happens on a server during its reset', () => {
  // a reset that has the lock and is in the middle of its own safety backup
  async function during<T>(id: string, work: () => Promise<T>): Promise<T> {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { backups } = env.services;
    const original = backups.safetyBackupLocked.bind(backups);
    const spy = vi.spyOn(backups, 'safetyBackupLocked').mockImplementationOnce(async (...args) => {
      await gate;
      return original(...args);
    });
    const running = reset(id, { backup: true });
    try {
      await waitFor(() => spy.mock.calls.length > 0);
      return await work();
    } finally {
      release();
      // whatever was tried in between, the reset gets through
      const res = await running;
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.safety?.status).toBe('ok');
      expect(await exists(at(id, 'world'))).toBe(false);
    }
  }

  it('refuses everything that reads or changes the world, and the server works again afterwards', async () => {
    const id = await minecraft();
    const old = await env.services.backups.startAndWait(id, 'manual');
    await during(id, async () => {
      const codes: Record<string, string> = {};
      const calls: Array<[string, 'POST' | 'DELETE', string, unknown?]> = [
        ['reset', 'POST', 'reset-world', { backup: false }],
        ['start', 'POST', 'start'],
        ['backup', 'POST', 'backups', {}],
        ['restore', 'POST', `backups/${old.id}/restore`],
        ['export', 'POST', 'exports', { format: 'zip' }],
        ['copy', 'POST', 'clone', { name: 'Copy' }],
        ['install', 'POST', 'install'],
        ['update', 'POST', 'update', { backup: false }],
        ['version', 'POST', 'version', { mcVersion: '1.20.4', mode: 'in-place' }],
        ['version copy', 'POST', 'version', { mcVersion: '1.20.4', mode: 'copy' }],
        ['modpack', 'POST', 'modpack/update', { versionId: 'v2' }],
        ['delete', 'DELETE', '?confirm=true&backups=delete'],
      ];
      for (const [name, method, route, body] of calls) {
        const url = `/api/servers/${id}${route.startsWith('?') ? '' : '/'}${route}`;
        codes[name] = (await env.call<Body>(method, url, body)).body.error?.code ?? 'accepted';
      }
      expect(codes).toEqual(Object.fromEntries(calls.map(([name]) => [name, 'WORLD_RESET_IN_PROGRESS'])));
    });
    expect((await backupsOf(id)).map((backup) => backup.kind).sort()).toEqual(['manual', 'safety']);
    expect((await env.call('POST', `/api/servers/${id}/backups/${old.id}/restore`)).status).toBe(200);
    await worldIsThere(id);
    expect((await env.call('POST', `/api/servers/${id}/start`)).status).toBeLessThan(300);
  });

  it('refuses replacing the world; the upload stays and can be used afterwards', async () => {
    const id = await minecraft();
    const upload = await env.app.inject({ method: 'POST', url: `/api/imports?serverId=${id}`, headers: { 'content-type': 'application/octet-stream' }, payload: buildZip(worldEntries('World', { versionName: '1.21.1' })) });
    const importId = upload.json<{ import: ImportJobDto }>().import.id;
    const state = async () => (await env.call<{ import: ImportJobDto }>('GET', `/api/imports/${importId}`)).body.import.status;
    await waitFor(async () => (await state()) === 'staged');
    const replace = () => env.call<Body>('POST', `/api/servers/${id}/world/replace`, { importId, acknowledged: [] });
    await during(id, async () => expect((await replace()).body.error.code).toBe('WORLD_RESET_IN_PROGRESS'));
    expect((await replace()).status).toBe(202);
    await waitFor(async () => (await state()) === 'done');
    expect(await exists(at(id, 'world', 'level.dat'))).toBe(true);
  });

  it('refuses the world import, the export and the update of another game', async () => {
    env = await ServerEnv.create();
    const { id } = await steamGame('zomboid');
    await put(at(id, 'data', 'Saves', 'map.bin'));
    const { backups, gameWorlds, exports: exporter, install } = env.services;
    let release = (): void => undefined;
    const held = env.services.lock.run(id, () => new Promise<void>((resolve) => (release = resolve)));
    const running = reset(id);
    await waitFor(() => env.services.worldResets.isBusy(id));
    const refused = { code: 'WORLD_RESET_IN_PROGRESS' };
    await expect(gameWorlds.importUpload(id, Readable.from(['x']), { contentLength: 1, fileName: 'a.zip' })).rejects.toMatchObject(refused);
    await expect(exporter.startServerExport(id, { format: 'zip', mods: 'none', includeConfig: false })).rejects.toMatchObject(refused);
    await expect(install.update(id, { backup: true })).rejects.toMatchObject(refused);
    await expect(backups.start(id, 'manual')).rejects.toMatchObject(refused);
    release();
    await held;
    expect((await running).status).toBe(200);
  });

  it('leaves a scheduled backup due, without a failed one', async () => {
    const id = await minecraft();
    const since = new Date(Date.now() - 2 * 3_600_000);
    await env.t.db.update(servers).set({ backupIntervalHours: 1, backupScheduleSince: since });
    const { backups, lock } = env.services;
    await during(id, async () => expect(await backups.runDue()).toBe(0));
    expect((await env.row(id))?.backupScheduleSince?.getTime()).toBe(since.getTime());
    // a reset that begins after the scheduler has looked
    await put(at(id, 'world', 'level.dat'), 'new');
    const release = lock.claim(id, () => new AppError(409, 'WORLD_RESET_IN_PROGRESS', 'x'));
    const looked = vi.spyOn(lock, 'isClaimed').mockReturnValue(false);
    expect(await backups.runDue()).toBe(0);
    looked.mockRestore();
    release();
    expect((await env.row(id))?.backupScheduleSince?.getTime()).toBe(since.getTime());
    expect((await backupsOf(id)).map((backup) => backup.kind)).toEqual(['safety']);
    expect(await backups.runDue()).toBe(1);
  });

  // a world import holds the server in the same way
  it('leaves a scheduled backup due while another task holds the server', async () => {
    const id = await minecraft();
    const since = new Date(Date.now() - 2 * 3_600_000);
    await env.t.db.update(servers).set({ backupIntervalHours: 1, backupScheduleSince: since });
    const { backups, lock } = env.services;
    const release = lock.claim(id, () => new AppError(409, 'SERVER_BUSY', 'x'));
    const looked = vi.spyOn(lock, 'isClaimed').mockReturnValue(false);
    expect(await backups.runDue()).toBe(0);
    looked.mockRestore();
    release();
    expect((await env.row(id))?.backupScheduleSince?.getTime()).toBe(since.getTime());
    expect(await backupsOf(id)).toEqual([]);
    expect(await backups.runDue()).toBe(1);
  });

  it('lets what was queued before go first, and looks again for other tasks when its turn comes', async () => {
    const id = await minecraft();
    let release = (): void => undefined;
    const held = env.services.lock.run(id, () => new Promise<void>((resolve) => (release = resolve)));
    const running = reset(id);
    await waitFor(() => env.services.worldResets.isBusy(id));
    const busy = vi.spyOn(env.services.clones, 'isBusy').mockReturnValue(true);
    release();
    await held;
    expect((await running).body.error.code).toBe('SERVER_BUSY');
    await worldIsThere(id);
    busy.mockRestore();
    // a refused reset shuts nobody out
    expect((await env.call('POST', `/api/servers/${id}/backups`, {})).status).toBe(202);
    await env.services.backups.idle();
  });

  it('is refused while a backup runs', async () => {
    const id = await minecraft();
    let release = (): void => undefined;
    const held = env.services.lock.run(id, () => new Promise<void>((resolve) => (release = resolve)));
    await env.services.backups.start(id, 'manual');
    expect((await reset(id)).body.error.code).toBe('BACKUP_IN_PROGRESS');
    release();
    await held;
    await env.services.backups.idle();
    await worldIsThere(id);
  });
});

describe('resetting the world of other games', () => {
  it.each(GAME_IDS.filter((game) => game !== 'minecraft' && (game !== 'satisfactory' || process.platform !== 'win32')))('removes the world of a %s server and keeps its configuration', async (game) => {
    env = await ServerEnv.create();
    const server = await steamGame(game);
    const adapter = env.services.games.get(game);
    const layout = await adapter.backupLayout(server, env.serverDir(server.id));
    const worlds = layout.worlds(layout.levelName).filter((name) => name !== 'Server');
    const config = [...layout.configFiles, ...layout.configDirs.map((name) => path.join(name, 'a.ini'))].map((name) => path.join(layout.root, name));
    for (const name of worlds) await put(path.join(layout.root, name, 'deep', 'save'));
    for (const file of config) await put(file);
    const res = await reset(server.id, { backup: true });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.safety?.worlds).toEqual(worlds);
    for (const name of worlds) expect(await exists(path.join(layout.root, name, 'deep')), name).toBe(false);
    for (const file of config) expect(await exists(file), file).toBe(true);
    expect((await reset(server.id)).body.error.code).toBe('WORLD_RESET_NO_WORLD');
  });

  it('loses SavedArks of ARK and keeps Config', async () => {
    env = await ServerEnv.create();
    const { id } = await steamGame('ark');
    const saved = ['server', 'ShooterGame', 'Saved'];
    await put(at(id, ...saved, 'SavedArks', 'TheIsland.ark'));
    await put(at(id, ...saved, 'Config', 'LinuxServer', 'Game.ini'));
    expect((await reset(id)).status).toBe(200);
    expect(await readdir(at(id, ...saved))).toEqual(['Config']);
  });

  it('keeps the settings of Project Zomboid', async () => {
    env = await ServerEnv.create();
    const { id } = await steamGame('zomboid');
    await put(at(id, 'data', 'Server', 'servertest.ini'), 'Mods=x');
    expect((await reset(id)).body.error.code).toBe('WORLD_RESET_NO_WORLD');
    await put(at(id, 'data', 'Saves', 'map.bin'));
    await put(at(id, 'data', 'db', 'servertest.db'));
    expect((await reset(id)).status).toBe(200);
    expect(await readdir(at(id, 'data'))).toEqual(['Server']);
    expect(await readFile(at(id, 'data', 'Server', 'servertest.ini'), 'utf8')).toBe('Mods=x');
  });

  it('gives Project Zomboid new ids, so the clients do not take the new world for the old; a restore brings the old ones back', async () => {
    env = await ServerEnv.create();
    const { id } = await steamGame('zomboid');
    const ini = at(id, 'data', 'Server', 'servertest.ini');
    const text = 'Mods=x\nServerPlayerID=42\nResetID=43\n';
    await put(ini, text);
    await put(at(id, 'data', 'Saves', 'map.bin'));
    const { safety } = (await reset(id, { backup: true })).body;
    const now = await readFile(ini, 'utf8');
    expect(now).toMatch(/^Mods=x\nServerPlayerID=\d+\nResetID=\d+\n$/);
    expect(now).not.toContain('ServerPlayerID=42\n');
    expect(now).not.toContain('ResetID=43\n');
    expect((await env.call('POST', `/api/servers/${id}/backups/${safety?.id}/restore`)).status).toBe(200);
    expect(await readFile(ini, 'utf8')).toBe(text);
  });

  it('keeps the admins and the chosen map of 7 Days to Die, which it would not create again', async () => {
    env = await ServerEnv.create();
    const server = await steamGame('sevendays');
    const { id } = server;
    const gameSettings = JSON.stringify({ ...(JSON.parse(server.gameSettings) as object), world: 'Old Valley' });
    await env.t.db.update(servers).set({ gameSettings });
    const data = at(id, 'data');
    await put(path.join(data, 'Saves', 'serveradmin.xml'), '<admins/>');
    await put(path.join(data, 'GeneratedWorlds', 'Old Valley', 'dtm.raw'));
    expect((await reset(id)).body.error.code).toBe('WORLD_RESET_NO_WORLD');
    await put(path.join(data, 'Saves', 'Old Valley', 'MyGame', 'main.ttw'));
    await put(path.join(data, 'GeneratedWorlds', 'Other', 'dtm.raw'));
    // the admins are not even moved for a moment
    blocked.from = /serveradmin\.xml$/;
    expect((await reset(id)).status).toBe(200);
    expect(await readdir(path.join(data, 'Saves'))).toEqual(['serveradmin.xml']);
    expect(await readdir(path.join(data, 'GeneratedWorlds'))).toEqual(['Old Valley']);
    expect(await readdir(path.join(data, 'GeneratedWorlds', 'Old Valley'))).toEqual(['dtm.raw']);
  });

  it('refuses Satisfactory on Windows, where all servers share the save games', async () => {
    env = await ServerEnv.create();
    const { id } = await steamGame('satisfactory');
    const localAppData = path.join(env.config.dataDir, 'local');
    const adapter = env.services.games.get('satisfactory');
    Object.assign(adapter, { platform: 'win32', options: { localAppData } });
    const save = path.join(localAppData, 'FactoryGame', 'Saved', 'SaveGames', 'server', 'a.sav');
    await put(save);
    for (const backup of [true, false]) expect(await reset(id, { backup })).toMatchObject({ status: 409, body: { error: { code: 'WORLD_RESET_SHARED' } } });
    expect(await exists(save)).toBe(true);
    expect(await backupsOf(id)).toEqual([]);
  });
});
