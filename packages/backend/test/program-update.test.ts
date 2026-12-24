import { mkdir, readFile, readdir, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import type { TarSource } from '../src/archive/tar.js';
import { writeZip } from '../src/archive/zip-writer.js';
import type { ProgramUpdateInfo } from '../src/contract.js';
import { servers, type Server } from '../src/db/schema.js';
import { parseSteamManifest } from '../src/games/program-update.js';
import { TERRARIA_LIST_URL, terrariaDownloadUrl } from '../src/games/terraria/adapter.js';
import { createInstallerRunner } from '../src/installer/runner.js';
import { realSpawner } from '../src/process/spawner.js';
import { SteamCmd } from '../src/steam/steamcmd.js';
import { FakeModrinth } from './fake-modrinth.js';
import { createTestDb, testConfig, type TestDb } from './helpers.js';
import { scratchDir, waitFor } from './server-env.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

describe('the app manifest of SteamCMD', () => {
  const manifest = (flags: number, build = '123'): string => `"AppState"\n{\n\t"appid"\t\t"1"\n\t"StateFlags"\t\t"${flags}"\n\t"LastUpdated"\t\t"1790000000"\n\t"buildid"\t\t"${build}"\n\t"TargetBuildID"\t\t"9"\n}\n`;
  it('gives the build, the date and whether the files are complete', () => {
    expect(parseSteamManifest(manifest(4))).toEqual({ buildId: '123', updatedAt: new Date(1_790_000_000_000), complete: true });
    expect(parseSteamManifest(manifest(6))?.complete).toBe(true);
    expect(parseSteamManifest(manifest(1026))?.complete).toBe(false);
    expect(parseSteamManifest(manifest(4, 'x'))).toBeNull();
    expect(parseSteamManifest('')).toBeNull();
  });
});

describe.runIf(process.platform === 'linux')('updating the program of a server', () => {
  let t: TestDb;
  let app: FastifyInstance;
  let terrariaVersion = '1458';
  let terrariaZips: Record<string, Buffer>;

  const terrariaZip = async (version: string, withProgram = true): Promise<Buffer> => {
    const now = Date.now();
    const file = path.join(t.dir, `terraria-${version}.zip`);
    const sources: TarSource[] = [
      { kind: 'dir', name: version, mtimeMs: now, mode: 0o755 },
      { kind: 'dir', name: `${version}/Linux`, mtimeMs: now, mode: 0o755 },
      { kind: 'bytes', name: `${version}/Linux/${withProgram ? 'TerrariaServer.bin.x86_64' : 'readme.txt'}`, data: Buffer.from(`version ${version}`), mtimeMs: now, mode: 0o755 },
    ];
    await writeZip(file, sources);
    return readFile(file);
  };

  beforeEach(async () => {
    t = await createTestDb();
    const steamScript = path.join(t.dir, 'steamcmd.sh');
    await writeFile(steamScript, `#!/bin/bash\nexec "${process.execPath}" "${path.join(HERE, 'fake-steamcmd.mjs')}" "$@"\n`);
    // a Proton that is already in place, so nothing is downloaded from GitHub
    const proton = path.join(t.dir, 'data', 'runtimes', 'proton', 'GE-Proton10-1');
    await mkdir(proton, { recursive: true });
    await writeFile(path.join(proton, 'proton'), '', { mode: 0o755 });
    await writeFile(path.join(proton, 'version'), 'GE-Proton10-1');
    terrariaVersion = '1458';
    terrariaZips = { '1458': await terrariaZip('1458'), '1460': await terrariaZip('1460'), '1461': await terrariaZip('1461', false) };
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === TERRARIA_LIST_URL) return new Response(JSON.stringify([`terraria-server-${terrariaVersion}.zip`]));
      const zip = terrariaZips[terrariaVersion];
      if (zip !== undefined && url === terrariaDownloadUrl(`terraria-server-${terrariaVersion}.zip`)) return new Response(new Uint8Array(zip), { headers: { 'content-length': String(zip.length) } });
      return new Response('not found', { status: 404 });
    }) as typeof fetch;
    app = buildApp({
      db: t.db,
      config: testConfig(t.dir),
      modrinth: new FakeModrinth().api(),
      javaStandardRoots: [],
      portProbe: async () => 'free',
      udpProbe: async () => true,
      fetch: fakeFetch,
      steamCmd: new SteamCmd({ dir: path.join(t.dir, 'steamcmd'), runner: createInstallerRunner(realSpawner), configuredPath: steamScript }),
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    await t.cleanup();
  });

  const call = async <T = Record<string, unknown>>(method: 'GET' | 'POST', url: string, body?: unknown) => {
    const res = await app.inject({ method, url, ...(body === undefined ? {} : { payload: body as object }) });
    return { status: res.statusCode, body: res.json<T>() };
  };
  const row = async (id: string): Promise<Server> => {
    const found = (await t.db.select().from(servers).where(eq(servers.id, id)))[0];
    if (found === undefined) throw new Error('no such server');
    return found;
  };
  const dir = (id: string, ...parts: string[]): string => path.join(t.dir, 'servers', id, ...parts);
  const settled = async (id: string): Promise<Server> => {
    await app.services.install.idle();
    return row(id);
  };
  const create = async (body: Record<string, unknown>): Promise<string> => {
    const created = await call<{ server: { id: string } }>('POST', '/api/servers', body);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const { id } = created.body.server;
    expect((await settled(id)).installState, await readFile(dir(id, 'install.log'), 'utf8')).toBe('installed');
    return id;
  };
  const update = (id: string, body: Record<string, unknown> = {}) => call('POST', `/api/servers/${id}/update`, body);
  const info = async (id: string, check = false) => (await call<{ update: ProgramUpdateInfo }>('GET', `/api/servers/${id}/update${check ? '?check=true' : ''}`)).body.update;
  const backupRows = async (id: string) => (await call<{ backups: Array<{ kind: string; note: string; includesConfig: boolean; status: string }> }>('GET', `/api/servers/${id}/backups`)).body.backups;

  const GAMES: Array<{ body: Record<string, unknown>; mod: string[] }> = [
    { body: { game: 'zomboid', name: 'Knox' }, mod: ['data', 'mods', 'own', 'mod.info'] },
    { body: { game: 'satisfactory', name: 'Factory' }, mod: ['server', 'FactoryGame', 'Mods', 'Own', 'Own.uplugin'] },
    { body: { game: 'ark', name: 'Dino' }, mod: ['server', 'ShooterGame', 'Content', 'Mods', '123.mod'] },
    { body: { game: 'asa', name: 'Dino', password: 'goodpass' }, mod: ['server', 'ShooterGame', 'Binaries', 'Win64', 'ArkApi', 'config.json'] },
    { body: { game: 'valheim', name: 'Midgard', world: 'Yggdrasil', password: 'odin-rules' }, mod: ['server', 'BepInEx', 'core', 'BepInEx.Preloader.dll'] },
    { body: { game: 'sevendays', name: 'Navez' }, mod: ['server', 'Mods', 'Own', 'ModInfo.xml'] },
    { body: { game: 'palworld', name: 'Pals' }, mod: ['server', 'Pal', 'Content', 'Paks', '~mods', 'own.pak'] },
    { body: { game: 'vrising', name: 'Castle' }, mod: ['server', 'BepInEx', 'plugins', 'own.dll'] },
    { body: { game: 'astroneer', name: 'Sylva', password: 'space-pw', ownerName: 'Explorer' }, mod: ['server', 'Astro', 'Saved', 'SaveGames', 'SAVE_1$2026.12.24-18.30.00.savegame'] },
    { body: { game: 'terraria', name: 'Land' }, mod: ['worlds', 'World.wld'] },
  ];
  it.each(GAMES)('$body.game: keeps settings, mods, ports and passwords, and starts with the new program', async ({ body, mod }) => {
    const id = await create(body);
    const before = await row(id);
    const firstVersion = (await info(id)).version;
    expect(firstVersion).not.toBeNull();
    const files = app.services.games.forServer(before).configFiles?.(before, dir(id)) ?? [];
    expect(files.length).toBeGreaterThan(0);
    for (const { key, file } of files) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, `mine ${key}`);
    }
    await mkdir(path.dirname(dir(id, ...mod)), { recursive: true });
    await writeFile(dir(id, ...mod), 'own');
    terrariaVersion = '1460';

    expect((await update(id, { backup: false })).status).toBe(202);
    const after = await settled(id);
    expect(after).toMatchObject({ installState: 'installed', installError: null, port: before.port, name: before.name });
    const settings = JSON.parse(after.gameSettings) as Record<string, unknown>;
    expect(settings).toEqual({ ...(JSON.parse(before.gameSettings) as Record<string, unknown>), ...(after.game === 'terraria' ? { version: '1460' } : {}) });
    for (const { key, file } of files) expect(await readFile(file, 'utf8')).toBe(`mine ${key}`);
    expect(await readFile(dir(id, ...mod), 'utf8')).toBe('own');
    expect((await info(id)).version).not.toBe(firstVersion);
    expect((await readdir(dir(id))).filter((name) => /\.(new|old|part)$/.test(name))).toEqual([]);
  });

  const valheim = { game: 'valheim', name: 'Midgard', world: 'Yggdrasil', password: 'odin-rules' };
  const withWorld = async (): Promise<string> => {
    const id = await create(valheim);
    await mkdir(dir(id, 'data', 'worlds_local'), { recursive: true });
    await writeFile(dir(id, 'data', 'worlds_local', 'Yggdrasil.db'), 'world');
    return id;
  };

  it('creates a backup with the settings first, and does not begin when the backup fails', async () => {
    const id = await withWorld();
    expect((await update(id)).status).toBe(202);
    expect((await settled(id)).installError).toBeNull();
    expect(await backupRows(id)).toMatchObject([{ kind: 'safety', status: 'ok', includesConfig: true, note: 'Created automatically before the server program was updated.' }]);

    const { version } = await info(id);
    // a file where the backup folder should be
    const folder = path.join(app.services.backups.directory, id);
    await rm(folder, { recursive: true });
    await writeFile(folder, 'x');
    expect((await update(id)).status).toBe(202);
    const after = await settled(id);
    expect(after.installState).toBe('installed');
    expect(after.installError).not.toBeNull();
    expect((await info(id)).version).toBe(version);
  });

  it('a failed update leaves a server that can be started, or one that can be installed again', async () => {
    const id = await withWorld();
    // Steam failed before it changed anything
    await writeFile(dir(id, 'steam-fail'), '6');
    expect((await update(id, { backup: false })).status).toBe(202);
    expect(await settled(id)).toMatchObject({ installState: 'installed', installError: expect.stringContaining('SteamCMD') as string });
    // the files are a mix of two versions: not startable, but "try again" repairs it
    await writeFile(dir(id, 'steam-fail'), '1026');
    expect((await update(id, { backup: false })).status).toBe(202);
    expect((await settled(id)).installState).toBe('failed');
    expect((await update(id)).body).toMatchObject({ error: { code: 'SERVER_NOT_INSTALLED' } });
    await rm(dir(id, 'steam-fail'));
    expect((await call('POST', `/api/servers/${id}/install`)).status).toBe(202);
    expect(await settled(id)).toMatchObject({ installState: 'installed', installError: null });
    expect(await readFile(dir(id, 'data', 'worlds_local', 'Yggdrasil.db'), 'utf8')).toBe('world');
  });

  it('Terraria: tells the newest version and keeps the old program when the new one is unusable', async () => {
    const id = await create({ game: 'terraria', name: 'Land' });
    terrariaVersion = '1461';
    expect(await info(id, true)).toMatchObject({ supported: true, canCheck: true, version: '1458', latest: '1461' });
    expect((await update(id)).status).toBe(202);
    const after = await settled(id);
    expect(after.installState).toBe('installed');
    expect(after.installError).not.toBeNull();
    expect(await readFile(dir(id, 'server', 'TerrariaServer.bin.x86_64'), 'utf8')).toBe('version 1458');
  });

  // SteamCMD follows links: the program must not land in the folder of another server
  const refused = { installError: expect.stringContaining('move the whole folder of all servers') as string, installErrorRef: expect.stringContaining('SERVER_FILE_OUTSIDE') as string };

  it.each(GAMES)('$body.game: neither updates nor installs into a folder that leads out of the server folder', async ({ body }) => {
    const id = await create(body);
    const outside = await scratchDir('wf-outside-');
    await rename(dir(id, 'server'), path.join(outside, 'server'));
    await symlink(path.join(outside, 'server'), dir(id, 'server'));
    await writeFile(path.join(outside, 'server', 'theirs.txt'), 'theirs');
    const listing = async (): Promise<string[]> => (await readdir(path.join(outside, 'server'), { recursive: true })).sort();
    const before = await listing();
    await rm(dir(id, 'steamcmd-args.json'), { force: true });
    terrariaVersion = '1460';

    expect((await update(id)).status).toBe(202);
    expect(await settled(id)).toMatchObject({ installState: 'installed', ...refused });
    expect(await readFile(dir(id, 'install.log'), 'utf8')).toContain('"server" leads out of the server folder');
    // refused before the backup
    expect(await backupRows(id)).toEqual([]);

    await t.db.update(servers).set({ installState: 'failed' }).where(eq(servers.id, id));
    expect((await call('POST', `/api/servers/${id}/install`)).status).toBe(202);
    expect(await settled(id)).toMatchObject({ installState: 'failed', ...refused });
    expect(await listing()).toEqual(before);
    expect(await readlink(dir(id, 'server'))).toBe(path.join(outside, 'server'));
    expect(await readdir(dir(id))).not.toContain('steamcmd-args.json');

    // nothing stays locked, and a real folder in its place is enough
    await rm(dir(id, 'server'));
    expect((await call('POST', `/api/servers/${id}/install`)).status).toBe(202);
    expect(await settled(id)).toMatchObject({ installState: 'installed', installError: null });
  });

  it('refuses a link deeper in the program, but not one of the world folder or one that stays inside', async () => {
    const id = await create({ game: 'ark', name: 'Dino' });
    const outside = await scratchDir('wf-outside-');
    const { version } = await info(id);
    await mkdir(dir(id, 'server', 'ShooterGame', 'Saved'), { recursive: true });
    await symlink(outside, dir(id, 'server', 'ShooterGame', 'Saved', 'SavedArks'));
    await mkdir(dir(id, 'mods-here'));
    await mkdir(dir(id, 'server', 'ShooterGame', 'Content'), { recursive: true });
    await symlink('../../../mods-here', dir(id, 'server', 'ShooterGame', 'Content', 'Mods'));
    expect((await update(id, { backup: false })).status).toBe(202);
    expect(await settled(id)).toMatchObject({ installState: 'installed', installError: null });
    const updated = (await info(id)).version;
    expect(updated).not.toBe(version);

    await symlink(outside, dir(id, 'server', 'ShooterGame', 'Content', 'Maps'));
    expect((await update(id, { backup: false })).status).toBe(202);
    expect(await settled(id)).toMatchObject({ installState: 'installed', ...refused });
    expect(await readFile(dir(id, 'install.log'), 'utf8')).toContain('"server/ShooterGame/Content/Maps"');
    expect((await info(id)).version).toBe(updated);
    expect(await readdir(outside)).toEqual([]);
  });

  it('notices a link that appears while SteamCMD runs', async () => {
    const id = await create(valheim);
    const outside = await scratchDir('wf-outside-');
    const run = Reflect.get(SteamCmd.prototype, 'appUpdate');
    const spied = vi.spyOn(SteamCmd.prototype, 'appUpdate').mockImplementation(async function (this: SteamCmd, request) {
      await run.call(this, request);
      await symlink(outside, dir(id, 'server', 'planted'));
    });
    try {
      expect((await update(id, { backup: false })).status).toBe(202);
      expect(await settled(id)).toMatchObject(refused);
    } finally {
      spied.mockRestore();
    }
  });

  it('waits for a restore, an import or a copy of the server to end', async () => {
    const id = await withWorld();
    expect((await update(id)).status).toBe(202);
    await settled(id);
    const backup = (await call<{ backups: Array<{ id: string }> }>('GET', `/api/servers/${id}/backups`)).body.backups[0]?.id ?? '';
    const before = (await info(id)).version;
    let release = (): void => undefined;
    const held = app.services.lock.run(id, () => new Promise<void>((resolve) => (release = resolve)));
    const restored = app.services.backups.restore(id, backup);
    await waitFor(() => app.services.backups.isBusy(id) || undefined);
    expect(await update(id, { backup: false })).toMatchObject({ status: 409, body: { error: { code: 'BACKUP_IN_PROGRESS' } } });
    expect((await call('POST', `/api/servers/${id}/backups/${backup}/restore`, {})).status).toBeGreaterThanOrEqual(400);
    release();
    await held;
    await restored;
    expect(app.services.backups.isBusy(id)).toBe(false);

    for (const service of [app.services.gameWorlds, app.services.imports, app.services.clones]) {
      const busy = vi.spyOn(service, 'isBusy').mockReturnValue(true);
      expect(await update(id, { backup: false })).toMatchObject({ status: 409, body: { error: { code: 'SERVER_BUSY' } } });
      busy.mockRestore();
    }
    expect((await info(id)).version).toBe(before);
    expect((await row(id)).installState).toBe('installed');
  });

  it('keeps the settings and the world when an interrupted update is tried again', async () => {
    const id = await create({ game: 'zomboid', name: 'Knox' });
    const server = await row(id);
    const files = app.services.games.forServer(server).configFiles?.(server, dir(id)) ?? [];
    for (const { key, file } of files) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, `Mine=${key}\r\n`);
    }
    await mkdir(dir(id, 'data', 'Saves'), { recursive: true });
    await writeFile(dir(id, 'data', 'Saves', 'map.bin'), 'world');
    // WorldFoundry ended in the middle of the update
    await t.db.update(servers).set({ installState: 'installing' }).where(eq(servers.id, id));
    expect(await app.services.install.recoverInterrupted()).toBe(1);
    expect((await row(id)).installState).toBe('failed');
    expect((await call('POST', `/api/servers/${id}/install`)).status).toBe(202);
    expect(await settled(id)).toMatchObject({ installState: 'installed', installError: null });
    for (const { key, file } of files) expect(await readFile(file, 'utf8')).toBe(`Mine=${key}\r\n`);
    expect(await readFile(dir(id, 'data', 'Saves', 'map.bin'), 'utf8')).toBe('world');
  });

  it('refuses a running server, a second update, Minecraft and unknown fields', async () => {
    const id = await create(valheim);
    expect((await update(id, { backup: 'no' })).status).toBe(400);
    expect((await call('POST', `/api/servers/${id}/start`)).status).toBe(200);
    expect(await update(id)).toMatchObject({ status: 409, body: { error: { code: 'SERVER_RUNNING' } } });
    await call('POST', `/api/servers/${id}/kill`);
    await waitFor(async () => app.services.manager.isRunning(id) === false || undefined, 10_000);

    expect((await update(id, { backup: false })).status).toBe(202);
    expect(await update(id)).toMatchObject({ status: 409, body: { error: { code: 'INSTALL_IN_PROGRESS' } } });
    await settled(id);

    await t.db.update(servers).set({ game: 'minecraft', gameSettings: '{}' }).where(eq(servers.id, id));
    expect(await update(id)).toMatchObject({ status: 409, body: { error: { code: 'UPDATE_NOT_SUPPORTED' } } });
    expect((await info(id)).supported).toBe(false);
    expect((await update('nope')).status).toBe(404);
  });
});
