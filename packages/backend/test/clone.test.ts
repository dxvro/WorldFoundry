import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, readlink, realpath, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import type { CloneJob, ClonePreview } from '../src/contract.js';
import { modDependencies, mods, servers, type Server } from '../src/db/schema.js';
import { portsOf } from '../src/games/ports.js';
import { GAME_IDS, type GameId } from '../src/games/types.js';
import { readIniValues } from '../src/games/zomboid/ini.js';
import { permits } from '../src/http/permissions.js';
import { copyFolder } from '../src/servers/clone.js';
import { ServerEnv, scratchDir, waitFor } from './server-env.js';
import { levelDat } from './world-fixtures.js';

let env: ServerEnv;
afterEach(async () => {
  await env.close();
});

const put = async (file: string, text: string | Buffer): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
};
const exists = (file: string): Promise<boolean> =>
  stat(file).then(
    () => true,
    () => false,
  );
const clone = (id: string, body: Record<string, unknown> = { name: 'Copy' }) => env.call<{ job: CloneJob; error: { code: string } }>('POST', `/api/servers/${id}/clone`, body);
const finished = (id: string): Promise<CloneJob> =>
  waitFor(async () => {
    const { job } = (await env.call<{ job: CloneJob | null }>('GET', `/api/servers/${id}/clone/job`)).body;
    return job !== null && job.status !== 'running' ? job : undefined;
  });
const cloned = async (id: string, body?: Record<string, unknown>): Promise<{ job: CloneJob; row: Server; dir: string }> => {
  const res = await clone(id, body);
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  const job = await finished(id);
  expect(job.status, job.error ?? '').toBe('done');
  return { job, row: (await env.row(job.cloneId)) as Server, dir: env.serverDir(job.cloneId) };
};

async function minecraft(overrides: Partial<Server> = {}): Promise<Server> {
  const server = await env.addServer({ name: 'Survival', port: 25565, ...overrides });
  const dir = env.serverDir(server.id);
  await put(path.join(dir, 'world', 'level.dat'), levelDat({ versionName: '1.21.1', dataVersion: 3955 }));
  await put(path.join(dir, 'world', 'session.lock'), '');
  await put(path.join(dir, 'world_nether', 'DIM-1', 'r.mca'), 'nether');
  await put(path.join(dir, 'libraries', 'a.jar'), 'library');
  await put(path.join(dir, 'logs', 'latest.log'), 'log');
  await put(path.join(dir, 'crash-reports', 'crash.txt'), 'crash');
  await put(path.join(dir, '.import-x', 'half'), 'half');
  await put(path.join(dir, 'mods', 'a.jar'), 'mod a');
  await put(path.join(dir, 'server.properties'), 'server-port=25565\nquery.port=25565\nrcon.port=25575\nmotd=Hello\n');
  return server;
}

// a server of any game as a new one would be created, with every port of its own
async function anyGame(game: GameId): Promise<Server> {
  if (game === 'minecraft') return minecraft();
  const others = await env.t.db.select().from(servers);
  const columns = await env.services.games.get(game).createColumns?.({ game, name: 'Original' }, others);
  return env.addServer({ ...columns, game, launchSpec: null });
}

describe('cloning a Minecraft server', () => {
  it('copies files and settings, moves the ports and switches the automatic tasks off', async () => {
    env = await ServerEnv.create();
    const source = await minecraft({
      maxRamMb: 3072,
      memoryLimitMb: 4096,
      extraJvmArgs: '-Dx=1',
      modpack: JSON.stringify({ projectId: 'p', versionId: 'v' }),
      autoStart: true,
      idleStopMinutes: 10,
      restartSchedule: '{}',
      backupIntervalHours: 6,
      backupKeepLast: 3,
    });
    const program = path.join(env.serverDir(source.id), 'run.sh');
    await writeFile(program, '#!/bin/sh\n', { mode: 0o755 });
    const past = new Date(Date.now() - 86_400_000);
    await utimes(program, past, past);

    const { row, dir, job } = await cloned(source.id, { name: 'Survival 2' });
    expect(row).toMatchObject({
      name: 'Survival 2',
      installState: 'installed',
      port: 25566,
      maxRamMb: 3072,
      memoryLimitMb: 4096,
      extraJvmArgs: '-Dx=1',
      modpack: source.modpack,
      launchSpec: source.launchSpec,
      backupKeepLast: 3,
      autoStart: false,
      idleStopMinutes: null,
      restartSchedule: null,
      backupIntervalHours: null,
      lastStartedAt: null,
    });
    expect((await readdir(dir)).sort()).toEqual(['libraries', 'mods', 'run.sh', 'server.jar', 'server.properties', 'world', 'world_nether']);
    expect(await exists(path.join(dir, 'world', 'session.lock'))).toBe(false);
    expect(await readFile(path.join(dir, 'server.properties'), 'utf8')).toBe('server-port=25566\nquery.port=25566\nrcon.port=25576\nmotd=Hello\n');
    const copied = await stat(path.join(dir, 'run.sh'));
    if (process.platform !== 'win32') expect(copied.mode & 0o777).toBe(0o755);
    expect(Math.abs(copied.mtimeMs - past.getTime())).toBeLessThan(2000);
    expect(job).toMatchObject({ warnings: [], error: null });
    expect(job.copiedBytes).toBe(job.totalBytes);
    // the original is untouched
    expect(await env.row(source.id)).toEqual(source);
    expect(await readFile(path.join(env.serverDir(source.id), 'server.properties'), 'utf8')).toContain('server-port=25565');
  });

  it('leaves the world out on request and tells its share beforehand', async () => {
    env = await ServerEnv.create();
    const source = await minecraft();
    const { preview } = (await env.call<{ preview: ClonePreview }>('GET', `/api/servers/${source.id}/clone/preview`)).body;
    expect(preview.worldBytes).toBeGreaterThan(0);
    expect(preview.totalBytes).toBeGreaterThan(preview.worldBytes);
    const { dir, job } = await cloned(source.id, { name: 'Empty', world: false });
    expect(job.totalBytes).toBe(preview.totalBytes - preview.worldBytes);
    const root = await readdir(dir);
    expect(root).toEqual(expect.arrayContaining(['mods', 'server.properties', 'libraries']));
    expect(root).not.toContain('world');
    expect(root).not.toContain('world_nether');
  });

  it('gives the mods new ids and keeps what depends on what', async () => {
    env = await ServerEnv.create();
    const source = await minecraft({ loader: 'fabric' });
    const now = new Date();
    const mod = (name: string, enabled: boolean) => ({ id: randomUUID(), serverId: source.id, source: 'modrinth' as const, projectId: name, versionId: 'v', versionNumber: '1', name, fileName: `${name}.jar`, sha512: name, sizeBytes: 5, enabled, installedAt: now, updatedAt: now });
    const [a, b] = [mod('a', true), mod('b', false)];
    await env.t.db.insert(mods).values([a, b]);
    await env.t.db.insert(modDependencies).values({ modId: a.id, dependencyType: 'required', projectId: 'b', dependsOnModId: b.id });

    const { row } = await cloned(source.id);
    const copies = await env.t.db.select().from(mods).where(eq(mods.serverId, row.id));
    expect(copies.map(({ name, enabled }) => [name, enabled]).sort()).toEqual([
      ['a', true],
      ['b', false],
    ]);
    const idOf = (name: string): string => copies.find((entry) => entry.name === name)?.id ?? '';
    expect([a.id, b.id]).not.toContain(idOf('a'));
    const dependencies = await env.t.db.select().from(modDependencies).where(eq(modDependencies.modId, idOf('a')));
    expect(dependencies).toHaveLength(1);
    expect(dependencies[0]).toMatchObject({ dependsOnModId: idOf('b'), projectId: 'b' });
    expect(await env.t.db.select().from(mods).where(eq(mods.serverId, source.id))).toHaveLength(2);
  });

  it.runIf(process.platform !== 'win32')('keeps links inside the folder and leaves out those that lead out of it', async () => {
    env = await ServerEnv.create();
    const source = await minecraft();
    const dir = env.serverDir(source.id);
    const outside = path.join(env.t.dir, 'shared-world');
    await put(path.join(outside, 'file'), 'shared');
    await symlink('mods/a.jar', path.join(dir, 'relative'));
    await symlink(path.join(dir, 'mods'), path.join(dir, 'absolute'));
    await symlink(outside, path.join(dir, 'shared'));
    await symlink('../../shared-world', path.join(dir, 'shared-relative'));
    const copy = await cloned(source.id);
    expect(await readlink(path.join(copy.dir, 'relative'))).toBe('mods/a.jar');
    expect(await readlink(path.join(copy.dir, 'absolute'))).toBe(path.join(copy.dir, 'mods'));
    expect(await readdir(copy.dir)).not.toEqual(expect.arrayContaining(['shared']));
    expect(await readdir(copy.dir)).not.toEqual(expect.arrayContaining(['shared-relative']));
    expect(copy.job.warningRefs).toEqual([expect.objectContaining({ key: 'CLONE_WARN_LINKS', params: { count: 2 } })]);
  });
});

describe('cloning servers of every game', () => {
  it.each(GAME_IDS)('gives the copy of a %s server ports no other server has', async (game) => {
    env = await ServerEnv.create();
    const source = await anyGame(game);
    const first = await cloned(source.id, { name: 'First' });
    const second = await cloned(source.id, { name: 'Second' });
    const all = [source, first.row, second.row].flatMap((server) => portsOf(server));
    expect(all.length % 3).toBe(0);
    expect(new Set(all).size).toBe(all.length);
    // everything else of the settings is the same, passwords included
    const withoutPorts = (server: Server) => Object.fromEntries(Object.entries(JSON.parse(server.gameSettings) as Record<string, unknown>).filter(([key]) => !/ports?$/i.test(key)));
    expect(withoutPorts(first.row)).toEqual(withoutPorts(source));
    await expect(env.services.games.forServer(first.row).backupLayout(first.row, first.dir)).resolves.toBeDefined();
  });

  it('writes ports and identity of a Project Zomboid server anew and keeps its settings without the world', async () => {
    env = await ServerEnv.create();
    const source = await anyGame('zomboid');
    const { profile } = JSON.parse(source.gameSettings) as { profile: string };
    const data = path.join(env.serverDir(source.id), 'data');
    await put(path.join(data, 'Server', `${profile}.ini`), `DefaultPort=${source.port}\nUDPPort=${source.port + 1}\nServerPlayerID=42\nResetID=43\nMods=x\n`);
    await put(path.join(data, 'Saves', 'map.bin'), 'map');
    await put(path.join(data, 'db', `${profile}.db`), 'players');
    await put(path.join(data, 'server-console.txt'), 'log');
    const full = await cloned(source.id, { name: 'Full' });
    expect(await exists(path.join(full.dir, 'data', 'Saves', 'map.bin'))).toBe(true);
    expect(await exists(path.join(full.dir, 'data', 'server-console.txt'))).toBe(false);
    const { dir, row } = await cloned(source.id, { name: 'Empty', world: false });
    const values = readIniValues(await readFile(path.join(dir, 'data', 'Server', `${profile}.ini`), 'utf8'));
    const { udpPort } = JSON.parse(row.gameSettings) as { udpPort: number };
    expect(values.get('DefaultPort')).toBe(String(row.port));
    expect(values.get('UDPPort')).toBe(String(udpPort));
    expect(values.get('Mods')).toBe('x');
    expect(values.get('ServerPlayerID')).not.toBe('42');
    expect(values.get('ResetID')).not.toBe('43');
    expect(await readdir(path.join(dir, 'data'))).toEqual(['Server']);
  });

  it('keeps the admins of a 7 Days to Die server without its world', async () => {
    env = await ServerEnv.create();
    const source = await anyGame('sevendays');
    const data = path.join(env.serverDir(source.id), 'data');
    await put(path.join(data, 'Saves', 'serveradmin.xml'), '<admins/>');
    await put(path.join(data, 'Saves', 'Navezgane', 'main.ttw'), 'world');
    await put(path.join(data, 'GeneratedWorlds', 'x', 'y'), 'world');
    const { dir } = await cloned(source.id, { name: 'Empty', world: false });
    expect(await readdir(path.join(dir, 'data'))).toEqual(['Saves']);
    expect(await readdir(path.join(dir, 'data', 'Saves'))).toEqual(['serveradmin.xml']);
  });

  it('keeps the map a 7 Days to Die server is set to, which it would not create again', async () => {
    env = await ServerEnv.create();
    const source = await anyGame('sevendays');
    const gameSettings = JSON.stringify({ ...(JSON.parse(source.gameSettings) as object), world: 'Old Valley' });
    await env.t.db.update(servers).set({ gameSettings });
    const generated = path.join(env.serverDir(source.id), 'data', 'GeneratedWorlds');
    await put(path.join(generated, 'Old Valley', 'dtm.raw'), 'map');
    await put(path.join(generated, 'Other', 'dtm.raw'), 'map');
    const { dir } = await cloned(source.id, { name: 'Empty', world: false });
    expect(await readdir(path.join(dir, 'data', 'GeneratedWorlds'), { recursive: true })).toEqual(['Old Valley', path.join('Old Valley', 'dtm.raw')]);
  });

  it('gives the copy of a Palworld, 7 Days to Die or Terraria server its own ports and paths in the settings files', async () => {
    env = await ServerEnv.create();
    const config = ['Config', process.platform === 'win32' ? 'WindowsServer' : 'LinuxServer'];
    const palworld = await anyGame('palworld');
    const saved = (dir: string, ...parts: string[]): string => path.join(dir, 'server', 'Pal', 'Saved', ...parts);
    const world = 'A'.repeat(32);
    await put(saved(env.serverDir(palworld.id), ...config, 'PalWorldSettings.ini'), `[/Script/Pal.PalGameWorldSettings]\nOptionSettings=(ServerName="Original",PublicPort=${palworld.port},ExpRate=2)\n`);
    await put(saved(env.serverDir(palworld.id), ...config, 'GameUserSettings.ini'), `[/Script/Pal.PalGameLocalSettings]\nDedicatedServerName=${world}\nOther=1\n`);
    await put(saved(env.serverDir(palworld.id), 'SaveGames', '0', world, 'Level.sav'), 'world');
    const full = await cloned(palworld.id, { name: 'Full' });
    const settings = await readFile(saved(full.dir, ...config, 'PalWorldSettings.ini'), 'utf8');
    expect(settings).toContain('ServerName="Full"');
    expect(settings).toContain(`PublicPort=${full.row.port}`);
    expect(settings).toContain('ExpRate=2');
    // the copied world is found by this name
    expect(await readFile(saved(full.dir, ...config, 'GameUserSettings.ini'), 'utf8')).toContain(`DedicatedServerName=${world}\n`);
    const empty = await cloned(palworld.id, { name: 'Empty', world: false });
    const fresh = await readFile(saved(empty.dir, ...config, 'GameUserSettings.ini'), 'utf8');
    expect(fresh).toMatch(/DedicatedServerName=[0-9A-F]{32}\nOther=1/);
    expect(fresh).not.toContain(world);

    const sevendays = await anyGame('sevendays');
    const source = env.serverDir(sevendays.id);
    await put(path.join(source, 'data', 'serverconfig.xml'), `<?xml version="1.0"?>\n<ServerSettings>\n<property name="ServerPort" value="${sevendays.port}"/>\n<property name="UserDataFolder" value="${path.join(source, 'data')}"/>\n<property name="LootAbundance" value="50"/>\n</ServerSettings>\n`);
    const days = await cloned(sevendays.id);
    const xml = await readFile(path.join(days.dir, 'data', 'serverconfig.xml'), 'utf8');
    expect(xml).toContain(`name="ServerPort" value="${days.row.port}"`);
    expect(xml).toContain(path.join(days.dir, 'data'));
    expect(xml).not.toContain(source);
    expect(xml).toContain('name="LootAbundance" value="50"');

    const terraria = await anyGame('terraria');
    await put(path.join(env.serverDir(terraria.id), 'serverconfig.txt'), `port=${terraria.port}\nworldpath=${path.join(env.serverDir(terraria.id), 'worlds')}\nmotd=Hi\n`);
    const land = await cloned(terraria.id);
    const text = await readFile(path.join(land.dir, 'serverconfig.txt'), 'utf8');
    expect(text).toContain(`port=${land.row.port}`);
    expect(text).not.toContain(env.serverDir(terraria.id));
    expect(text).toContain('motd=Hi');
  });

  it('does not give the copy of an Astroneer server the id of the original', async () => {
    env = await ServerEnv.create();
    const astroneer = await anyGame('astroneer');
    const saved = (dir: string, ...parts: string[]): string => path.join(dir, 'server', 'Astro', 'Saved', ...parts);
    const ini = (dir: string): string => saved(dir, 'Config', 'WindowsServer', 'AstroServerSettings.ini');
    const text = '[/Script/Astro.AstroServerSettings]\nServerGuid=0123ABCD\nserverguid=4567\nOwnerName=Bob\nAutoSaveGameInterval=900\n';
    await put(ini(env.serverDir(astroneer.id)), text);
    await put(saved(env.serverDir(astroneer.id), 'SaveGames', 'SAVE_1$2026.12.24-18.30.00.savegame'), 'world');
    const full = await cloned(astroneer.id, { name: 'Full' });
    expect(await readFile(ini(full.dir), 'utf8')).toBe('[/Script/Astro.AstroServerSettings]\nOwnerName=Bob\nAutoSaveGameInterval=900\n');
    expect(await readdir(saved(full.dir, 'SaveGames'))).toEqual(['SAVE_1$2026.12.24-18.30.00.savegame']);
    expect(await readFile(ini(env.serverDir(astroneer.id)), 'utf8')).toBe(text);
    const empty = await cloned(astroneer.id, { name: 'Empty', world: false });
    expect(await exists(saved(empty.dir, 'SaveGames'))).toBe(false);
  });

  it.runIf(process.platform === 'linux')('renames the settings file of a Satisfactory server to the new port', async () => {
    env = await ServerEnv.create();
    const source = await anyGame('satisfactory');
    const layout = await env.services.games.forServer(source).backupLayout(source, env.serverDir(source.id));
    await put(path.join(layout.root, `ServerSettings.${source.port}.sav`), 'settings');
    await put(path.join(layout.root, 'server', 'a.sav'), 'world');
    const { dir, row } = await cloned(source.id, { name: 'Empty', world: false });
    const copy = await env.services.games.forServer(row).backupLayout(row, dir);
    expect(await readdir(copy.root)).toEqual([`ServerSettings.${row.port}.sav`]);
  });

  it('leaves the Windows environment of ARK: Survival Ascended out', async () => {
    env = await ServerEnv.create();
    const source = await anyGame('asa');
    await put(path.join(env.serverDir(source.id), 'proton-prefix', 'pfx', 'system.reg'), 'x');
    await put(path.join(env.serverDir(source.id), 'proton-home', 'x'), 'x');
    const { dir } = await cloned(source.id);
    expect(await readdir(dir)).toEqual(['server.jar']);
  });
});

describe('what stands in the way', () => {
  it('refuses a running and a not installed server, an unknown one and a wrong name', async () => {
    env = await ServerEnv.create();
    const source = await minecraft({ port: 25570 });
    const pending = await env.addServer({ installState: 'failed' });
    expect((await clone(pending.id)).body.error.code).toBe('SERVER_NOT_INSTALLED');
    expect((await clone(randomUUID())).status).toBe(404);
    expect((await clone(source.id, { name: '' })).status).toBe(400);
    const ark = await anyGame('ark');
    expect((await clone(ark.id, { name: 'What?' })).body.error.code).toBe('VALUE_INVALID');
    await env.call('POST', `/api/servers/${source.id}/start`);
    await env.waitState(source.id, 'online');
    expect((await clone(source.id)).body.error.code).toBe('SERVER_RUNNING');
    expect(await env.t.db.select().from(servers)).toHaveLength(3);
    expect(await readdir(env.config.serversDir)).toHaveLength(3);
  });

  it('can neither be started nor deleted while it is copied, and is copied once at a time', async () => {
    env = await ServerEnv.create();
    const source = await minecraft();
    let release = (): void => undefined;
    const held = env.services.lock.run(source.id, () => new Promise<void>((resolve) => (release = resolve)));
    const { job } = (await clone(source.id)).body;
    expect((await env.call<{ error: { code: string } }>('POST', `/api/servers/${job.cloneId}/start`)).body.error.code).toBe('SERVER_NOT_INSTALLED');
    expect((await env.call<{ error: { code: string } }>('DELETE', `/api/servers/${job.cloneId}?confirm=true`)).body.error.code).toBe('INSTALL_IN_PROGRESS');
    expect((await clone(source.id)).body.error.code).toBe('CLONE_IN_PROGRESS');
    // a change of the new server waits until the copy is complete
    let changed = false;
    const change = env.services.lock.run(job.cloneId, async () => {
      changed = true;
      expect((await env.row(job.cloneId))?.installState).toBe('installed');
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(changed).toBe(false);
    release();
    await change;
    await held;
    expect((await finished(source.id)).status).toBe('done');
  });

  it('leaves nothing behind when the disk is too full', async () => {
    env = await ServerEnv.create({ freeSpace: async () => 10 });
    const source = await minecraft();
    expect((await clone(source.id)).status).toBe(202);
    const job = await finished(source.id);
    expect(job).toMatchObject({ status: 'failed', errorRef: { key: 'DISK_FULL' } });
    expect((await env.t.db.select().from(servers)).map((server) => server.id)).toEqual([source.id]);
    expect(await readdir(env.config.serversDir)).toEqual([source.id]);
  });

  it('removes half a copy after a restart, and only that', async () => {
    const [half, complete, orphan] = [randomUUID(), randomUUID(), randomUUID()];
    env = await ServerEnv.create({
      prepare: async ({ t, config }) => {
        const now = new Date();
        for (const [id, installState] of [[half, 'installing'], [complete, 'installed']] as const) {
          await t.db.insert(servers).values({ id, name: id, loader: 'vanilla', mcVersion: '1.21.1', installState, createdAt: now, updatedAt: now });
        }
        for (const id of [half, complete, orphan]) {
          await put(path.join(config.serversDir, id, '.worldfoundry-clone'), 'x');
          await put(path.join(config.serversDir, id, 'world', 'a'), 'x');
        }
      },
    });
    expect((await env.t.db.select().from(servers)).map((server) => server.id)).toEqual([complete]);
    await env.services.leftovers.idle();
    expect(await readdir(env.config.serversDir)).toEqual([complete]);
    expect(await readdir(env.serverDir(complete))).toEqual(['world']);
  });

  it('is for the owner only', () => {
    const operator = { role: 'operator', kind: 'member', userId: 'u', name: 'Ann', servers: null } as const;
    expect(permits(operator, 'POST', '/api/servers/:serverId/clone')).toBe(false);
    expect(permits(operator, 'GET', '/api/servers/:serverId/clone/job')).toBe(false);
    expect(permits(operator, 'GET', '/api/servers/:serverId/clone/preview')).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')('a folder of all servers behind a link', () => {
  it('keeps an absolute link that names the real path of the server folder', async () => {
    env = await ServerEnv.create();
    const base = await realpath(await scratchDir('wf-clone-link-'));
    await put(path.join(base, 'disk', 'a', 'mods', 'a.jar'), 'mod');
    await symlink(path.join(base, 'disk', 'a', 'mods'), path.join(base, 'disk', 'a', 'same'));
    await symlink(path.join(base, 'disk'), path.join(base, 'servers'));
    const root = path.join(base, 'servers', 'a');
    const targetRoot = path.join(base, 'servers', 'b');
    const entriesOf = async (folder: string) => (await readdir(folder, { withFileTypes: true })).map((entry) => ({ abs: path.join(folder, entry.name), entry }));
    expect(await copyFolder({ root, targetRoot, entriesOf }, root, targetRoot)).toBe(0);
    expect(await readlink(path.join(targetRoot, 'same'))).toBe(path.join(targetRoot, 'mods'));
  });
});
