import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import type { TarSource } from '../src/archive/tar.js';
import { writeZip } from '../src/archive/zip-writer.js';
import { servers } from '../src/db/schema.js';
import { readIniValues } from '../src/games/zomboid/ini.js';
import { createInstallerRunner } from '../src/installer/runner.js';
import { GAME_IDS, type WorldImportSupport } from '../src/games/types.js';
import { realSpawner } from '../src/process/spawner.js';
import { SteamCmd } from '../src/steam/steamcmd.js';
import { gameExportManifest, GAME_EXPORT_MANIFEST_NAME } from '../src/worldio/game-world.js';
import { buildZip, type ZipEntry } from './archive-builders.js';
import { FakeModrinth } from './fake-modrinth.js';
import { createTestDb, testConfig, type TestDb } from './helpers.js';
import { freePort, ServerEnv, wait, waitFor } from './server-env.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const now = Date.now();
const bytes = (name: string, data: string): TarSource => ({ kind: 'bytes', name, data: Buffer.from(data), mtimeMs: now, mode: 0o644 });
const dir = (name: string): TarSource => ({ kind: 'dir', name, mtimeMs: now, mode: 0o755 });

describe.runIf(process.platform === 'linux')('world export and import of Steam games', () => {
  let t: TestDb;
  let app: FastifyInstance;
  beforeEach(async () => {
    t = await createTestDb();
    const steamScript = path.join(t.dir, 'steamcmd.sh');
    await writeFile(steamScript, `#!/bin/bash\nexec "${process.execPath}" "${path.join(HERE, 'fake-steamcmd.mjs')}" "$@"\n`);
    app = buildApp({
      db: t.db,
      config: testConfig(t.dir),
      modrinth: new FakeModrinth().api(),
      javaStandardRoots: [],
      portProbe: async () => 'free',
      udpProbe: async () => true,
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
  const create = async (body: Record<string, unknown>): Promise<string> => {
    const created = await call<{ server: { id: string } }>('POST', '/api/servers', body);
    if (created.status !== 201) throw new Error(JSON.stringify(created.body));
    const id = created.body.server.id;
    await waitFor(async () => (await call<{ server: { installState: string } }>('GET', `/api/servers/${id}`)).body.server.installState === 'installed' || undefined, 15_000);
    return id;
  };
  const exportOf = async (id: string, includeConfig = true): Promise<Buffer> => {
    const started = await call<{ export: { id: string } }>('POST', `/api/servers/${id}/exports`, { format: 'zip', includeConfig });
    if (started.status !== 202) throw new Error(JSON.stringify(started.body));
    await waitFor(async () => (await call<{ export: { status: string } }>('GET', `/api/exports/${started.body.export.id}`)).body.export.status === 'ready' || undefined, 10_000);
    return (await app.inject({ method: 'GET', url: `/api/exports/${started.body.export.id}/download` })).rawPayload;
  };
  const upload = async (id: string, fileName: string, payload: Buffer) => {
    const res = await app.inject({ method: 'POST', url: `/api/servers/${id}/game-world/import?fileName=${encodeURIComponent(fileName)}`, headers: { 'content-type': 'application/octet-stream' }, payload });
    return { status: res.statusCode, body: res.json<{ warnings: string[]; safety: unknown; imported: { worlds: string[] }; error?: { code: string } }>() };
  };
  const zipOf = async (sources: TarSource[]): Promise<Buffer> => {
    const file = path.join(t.dir, `upload-${Math.random()}.zip`);
    await writeZip(file, sources);
    return readFile(file);
  };

  it('Project Zomboid: an export moves to a server with another profile, keeps its ports, and a single-player save is found', async () => {
    const source = await create({ game: 'zomboid', name: 'Knox' });
    const data = (id: string): string => path.join(t.dir, 'servers', id, 'data');
    await mkdir(path.join(data(source), 'Saves', 'Multiplayer', 'servertest'), { recursive: true });
    await writeFile(path.join(data(source), 'Saves', 'Multiplayer', 'servertest', 'map_ver.bin'), 'world-1');
    await mkdir(path.join(data(source), 'db'), { recursive: true });
    await writeFile(path.join(data(source), 'db', 'servertest.db'), 'players-1');
    await writeFile(path.join(data(source), 'Server', 'servertest_SandboxVars.lua'), 'rules');
    const archive = await exportOf(source);

    const target = await create({ game: 'zomboid', name: 'Riverside', profile: 'river' });
    const targetSettings = JSON.parse((await call<{ server: { gameSettings: string; port: number } }>('GET', `/api/servers/${target}`)).body.server.gameSettings) as { udpPort: number };
    const targetPort = (await call<{ server: { port: number } }>('GET', `/api/servers/${target}`)).body.server.port;
    const imported = await upload(target, 'knox.zip', archive);
    expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    expect(await readFile(path.join(data(target), 'Saves', 'Multiplayer', 'river', 'map_ver.bin'), 'utf8')).toBe('world-1');
    expect(await readFile(path.join(data(target), 'db', 'river.db'), 'utf8')).toBe('players-1');
    expect(await readFile(path.join(data(target), 'Server', 'river_SandboxVars.lua'), 'utf8')).toBe('rules');
    const ini = readIniValues(await readFile(path.join(data(target), 'Server', 'river.ini'), 'utf8'));
    expect([ini.get('DefaultPort'), ini.get('UDPPort')]).toEqual([String(targetPort), String(targetSettings.udpPort)]);
    expect(imported.body.warnings.some((warning) => warning.includes('ports of this server'))).toBe(true);
    // the imported world is a backup now, and the world before it the safety copy
    const list = (await call<{ backups: Array<{ kind: string; note: string | null }> }>('GET', `/api/servers/${target}/backups`)).body.backups;
    expect(list.map((backup) => backup.kind).sort()).toEqual(['manual', 'safety']);
    expect(list.find((backup) => backup.kind === 'manual')?.note).toContain('knox.zip');

    // a single-player save in its Zomboid folder: the save and its player database, the settings of the server stay
    const native = await zipOf([
      dir('Zomboid'),
      dir('Zomboid/Saves'),
      dir('Zomboid/Saves/Sandbox'),
      dir('Zomboid/Saves/Sandbox/My World'),
      bytes('Zomboid/Saves/Sandbox/My World/map_ver.bin', 'world-2'),
      dir('Zomboid/db'),
      bytes('Zomboid/db/My World.db', 'players-2'),
    ]);
    const second = await upload(target, 'zomboid.zip', native);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(await readFile(path.join(data(target), 'Saves', 'Multiplayer', 'river', 'map_ver.bin'), 'utf8')).toBe('world-2');
    expect(await readFile(path.join(data(target), 'db', 'river.db'), 'utf8')).toBe('players-2');
    expect(await readFile(path.join(data(target), 'Server', 'river_SandboxVars.lua'), 'utf8')).toBe('rules');

    // nothing usable, and a world of another game
    expect((await upload(target, 'empty.zip', await zipOf([bytes('readme.txt', 'hi')]))).body.error?.code).toBe('IMPORT_NO_WORLD');
    const ark = await create({ game: 'ark', name: 'Dino', rconPort: await freePort() });
    expect((await upload(ark, 'knox.zip', archive)).body.error?.code).toBe('IMPORT_WRONG_GAME');
  }, 60_000);

  it('Satisfactory: a single .sav and a zip of saves go into the session folder', async () => {
    const id = await create({ game: 'satisfactory', name: 'Factory' });
    const saveGames = path.join(t.dir, 'servers', id, 'home', '.config', 'Epic', 'FactoryGame', 'Saved', 'SaveGames');
    const single = await upload(id, 'My Factory_autosave_0.sav', Buffer.from('SAVE-1'));
    expect(single.status, JSON.stringify(single.body)).toBe(200);
    expect(await readFile(path.join(saveGames, 'server', 'My Factory_autosave_0.sav'), 'utf8')).toBe('SAVE-1');

    const zip = await zipOf([dir('a'), bytes('a/One.sav', 'S1'), dir('b'), bytes('b/One.sav', 'S2'), bytes('ServerSettings.7777.sav', 'not a save')]);
    const many = await upload(id, 'saves.zip', zip);
    expect(many.status, JSON.stringify(many.body)).toBe(200);
    expect((await readdir(path.join(saveGames, 'server'))).sort()).toEqual(['One.sav', 'One_2.sav']);
    expect(many.body.warnings.some((warning) => warning.includes('2 save game(s)'))).toBe(true);

    const archive = await exportOf(id, false);
    const other = await create({ game: 'satisfactory', name: 'Factory 2' });
    expect((await upload(other, 'factory.zip', archive)).status).toBe(200);
    expect((await readdir(path.join(t.dir, 'servers', other, 'home', '.config', 'Epic', 'FactoryGame', 'Saved', 'SaveGames', 'server'))).sort()).toEqual(['One.sav', 'One_2.sav']);
  }, 60_000);

  it('ARK: SavedArks from anywhere in the upload, with a warning when the map differs', async () => {
    const id = await create({ game: 'ark', name: 'Dino', map: 'Ragnarok', rconPort: await freePort() });
    const zip = await zipOf([
      dir('ShooterGame'),
      dir('ShooterGame/Saved'),
      dir('ShooterGame/Saved/SavedArks'),
      bytes('ShooterGame/Saved/SavedArks/TheIsland.ark', 'map'),
      bytes('ShooterGame/Saved/SavedArks/76561198000000001.arkprofile', 'player'),
      bytes('ShooterGame/Saved/SavedArks/1234.arktribe', 'tribe'),
      bytes('ShooterGame/Saved/SavedArks/notes.txt', 'skipped'),
    ]);
    const imported = await upload(id, 'ark.zip', zip);
    expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    const saved = path.join(t.dir, 'servers', id, 'server', 'ShooterGame', 'Saved', 'SavedArks');
    expect((await readdir(saved)).sort()).toEqual(['1234.arktribe', '76561198000000001.arkprofile', 'TheIsland.ark']);
    expect(imported.body.warnings.some((warning) => warning.includes('TheIsland') && warning.includes('Ragnarok'))).toBe(true);
  }, 60_000);
});

describe('the description of an uploaded game world', () => {
  let env: ServerEnv;
  // runs work outside of the import that asks for it, as a request does
  let outside: <T>(work: () => Promise<T>) => Promise<T>;
  let pump: NodeJS.Timeout;
  beforeEach(async () => {
    env = await ServerEnv.create();
    const queue: Array<() => void> = [];
    outside = (work) => new Promise((resolve, reject) => queue.push(() => void work().then(resolve, reject)));
    pump = setInterval(() => queue.splice(0).forEach((job) => job()), 5);
  });
  afterEach(async () => {
    clearInterval(pump);
    vi.restoreAllMocks();
    await env.close();
  });

  const serverOf = async (game: (typeof GAME_IDS)[number]) =>
    env.addServer({ ...(await env.services.games.get(game).createColumns?.({ game, name: 'Original' }, [])), game, launchSpec: null });
  const upload = (id: string, entries: ZipEntry[]) => {
    const data = buildZip(entries);
    return env.services.gameWorlds.importUpload(id, Readable.from([data]), { contentLength: data.length, fileName: 'world.zip' });
  };
  const SAVE: ZipEntry[] = [{ name: 'Saves/Sandbox/Mine/map_ver.bin', content: 'world' }];
  const description = (levelName: string): string =>
    JSON.stringify({ format: 1, kind: 'worldfoundry-game-world', game: 'zomboid', appVersion: '1', createdAt: '', source: 'server', server: { name: 'x' }, levelName, worlds: ['Server', 'Saves', 'db'], configItems: [] });
  const exists = async (file: string): Promise<boolean> => readFile(file).then(() => true, () => false);

  it.each([
    { at: ['Saves', 'Multiplayer'], victim: 'world', marker: path.join('world', 'map_ver.bin') },
    { at: ['db'], victim: 'players', marker: 'players.db' },
    { at: ['Server'], victim: 'settings', marker: 'settings.ini' },
  ])('refuses a level name that leads out of $at and leaves the files there alone', async ({ at, victim, marker }) => {
    const { id } = await serverOf('zomboid');
    const outside = path.join(env.config.dataDir, 'servers', 'other');
    await mkdir(path.dirname(path.join(outside, marker)), { recursive: true });
    await writeFile(path.join(outside, marker), 'mine');
    // the folder an import is prepared in; only its depth matters
    const prepared = path.join(env.config.dataDir, 'tmp', 'game-imports', 'id', 'world', ...at);
    const levelName = path.relative(prepared, path.join(outside, victim)).replaceAll('\\', '/');
    const entries: ZipEntry[] = ['Server/', 'Saves/', 'Saves/Multiplayer/', 'db/'].map((name) => ({ name }));
    for (const name of [GAME_EXPORT_MANIFEST_NAME, 'worldfoundry-backup.json']) {
      await expect(upload(id, [{ name, content: description(levelName) }, ...entries])).rejects.toMatchObject({ statusCode: 422 });
      expect(await readFile(path.join(outside, marker), 'utf8')).toBe('mine');
    }
    expect((await env.services.backups.list(id)).backups).toEqual([]);
  });

  it('says that the description is damaged, also when it is far too large', async () => {
    const { id } = await serverOf('zomboid');
    for (const content of [description('a/b'), description('..'), description('servertest') + ' '.repeat(2 * 1024 * 1024)]) {
      await expect(upload(id, [{ name: GAME_EXPORT_MANIFEST_NAME, content }, { name: 'Saves/' }])).rejects.toMatchObject({ statusCode: 422, code: 'BACKUP_INVALID' });
    }
  });

  it.each(GAME_IDS.filter((game) => game !== 'minecraft'))('takes the description that an export of %s writes', async (game) => {
    const server = await serverOf(game);
    const layout = await env.services.games.get(game).backupLayout(server, env.serverDir(server.id));
    const world = layout.worlds(layout.levelName)[0] as string;
    const manifest = gameExportManifest({ server, source: 'server', appVersion: '1', createdAt: 0, layout, levelName: layout.levelName, worlds: [world], configItems: [] });
    const result = await upload(server.id, [{ name: GAME_EXPORT_MANIFEST_NAME, content: manifest }, { name: `${world}/` }, { name: `${world}/file.bin`, content: 'world' }]);
    expect(result.imported.worlds).toEqual([world]);
    expect(await readFile(path.join(layout.root, world, 'file.bin'), 'utf8')).toBe('world');
  });

  it('keeps the server from starting until the world and its ports are in place', async () => {
    const { id } = await serverOf('zomboid');
    const { backups, games, manager, lock } = env.services;
    const support = games.get('zomboid').worldImport;
    if (support?.after === undefined) throw new Error('no after()');
    const codes: string[] = [];
    const tryAll = async (): Promise<void> => {
      const attempts: Array<() => Promise<unknown>> = [() => manager.start(id), () => backups.start(id, 'manual'), () => env.services.worldResets.reset(id, false)];
      for (const attempt of attempts) {
        codes.push(await outside(attempt).then(() => 'accepted', (error: { code: string }) => error.code));
      }
    };
    const restore = backups.restore.bind(backups);
    vi.spyOn(backups, 'restore').mockImplementation(async (...args) => {
      await tryAll();
      return restore(...args);
    });
    const after = support.after;
    vi.spyOn(support, 'after').mockImplementation(async (ctx) => {
      await tryAll();
      return after(ctx);
    });
    const result = await upload(id, SAVE);
    expect(result.imported.worlds).toContain('Saves');
    expect(codes).toEqual(Array.from({ length: 6 }, () => 'SERVER_BUSY'));
    expect(lock.isClaimed(id)).toBe(false);
    expect(await exists(path.join(env.serverDir(id), 'data', 'Saves', 'Multiplayer', 'servertest', 'map_ver.bin'))).toBe(true);
  });

  it.each(['native', 'storeFolder', 'restore'] as const)('keeps a settings file that is saved during %s', async (step) => {
    const { id } = await serverOf('zomboid');
    const { backups, configFiles, games } = env.services;
    const support = games.get('zomboid').worldImport;
    if (support === undefined) throw new Error('no world import');
    await configFiles.write(id, 'ini', 'PublicName=Old\n');
    let saved: Promise<unknown> = Promise.resolve();
    const save = async (): Promise<void> => {
      saved = outside(() => configFiles.write(id, 'ini', 'PublicName=New\n'));
      await wait(100);
    };
    if (step === 'native') {
      const native = support.native;
      vi.spyOn(support, 'native').mockImplementation(async (...args) => {
        const prepared = await native(...args);
        await save();
        return prepared;
      });
    } else if (step === 'storeFolder') {
      const storeFolder = backups.storeFolder.bind(backups);
      vi.spyOn(backups, 'storeFolder').mockImplementation(async (...args) => {
        const stored = await storeFolder(...args);
        await save();
        return stored;
      });
    } else {
      // the settings file of the upload is in place by now, but not yet the ports of this server
      const restore = backups.restore.bind(backups);
      vi.spyOn(backups, 'restore').mockImplementation(async (...args) => {
        const restored = await restore(...args);
        await save();
        return restored;
      });
      const after = support.after;
      vi.spyOn(support, 'after').mockImplementation(async (ctx) => {
        expect(await readFile(path.join(env.serverDir(id), 'data', 'Server', 'servertest.ini'), 'utf8')).toBe('PublicName=Theirs\nDefaultPort=1\n');
        return (await after?.(ctx)) ?? [];
      });
    }
    const theirs: ZipEntry[] = [{ name: GAME_EXPORT_MANIFEST_NAME, content: description('servertest') }, { name: 'Server/servertest.ini', content: 'PublicName=Theirs\nDefaultPort=1\n' }];
    await upload(id, step === 'restore' ? theirs : SAVE);
    await saved;
    expect((await configFiles.read(id, 'ini')).text).toContain('PublicName=New');
  });

  it('is not disturbed when its backup is deleted meanwhile', async () => {
    const { id } = await serverOf('zomboid');
    const { backups } = env.services;
    const storeFolder = backups.storeFolder.bind(backups);
    let removed: Promise<void> = Promise.resolve();
    vi.spyOn(backups, 'storeFolder').mockImplementation(async (...args) => {
      const stored = await storeFolder(...args);
      removed = outside(() => backups.remove(id, stored.id));
      await wait(100);
      return stored;
    });
    const result = await upload(id, SAVE);
    expect(result.imported.worlds).toContain('Saves');
    await removed;
    expect((await backups.list(id)).backups.filter((backup) => backup.id === result.backup.id)).toEqual([]);
  });

  it('lets what was queued before go first and looks at the server again when its turn comes', async () => {
    const { id } = await serverOf('zomboid');
    const { backups, games, lock, manager } = env.services;
    const settings = (await games.get('zomboid').createColumns?.({ game: 'zomboid', name: 'x', profile: 'river' }, []))?.gameSettings;
    let release = (): void => undefined;
    const block = (): Promise<void> => lock.run(id, () => new Promise<void>((resolve) => (release = resolve)));

    let held = block();
    let running: Promise<unknown> = upload(id, SAVE);
    await waitFor(() => lock.isClaimed(id));
    await env.t.db.update(servers).set({ gameSettings: settings ?? '' }).where(eq(servers.id, id));
    release();
    await held;
    await running;
    expect(await exists(path.join(env.serverDir(id), 'data', 'Saves', 'Multiplayer', 'river', 'map_ver.bin'))).toBe(true);

    const before = (await backups.list(id)).backups.length;
    const native = vi.spyOn(games.get('zomboid').worldImport as WorldImportSupport, 'native');
    for (const [mocked, code] of [
      [() => vi.spyOn(manager, 'isRunning').mockReturnValue(true), 'SERVER_RUNNING'],
      [() => vi.spyOn(backups, 'isBusy').mockReturnValue(true), 'BACKUP_IN_PROGRESS'],
    ] as const) {
      held = block();
      running = upload(id, SAVE);
      const refused = expect(running).rejects.toMatchObject({ code });
      await waitFor(() => lock.isClaimed(id));
      const spy = mocked();
      release();
      await refused;
      await held;
      spy.mockRestore();
    }
    expect(native).not.toHaveBeenCalled();
    expect((await backups.list(id)).backups).toHaveLength(before);
  });

  it('frees the server again when the import fails', async () => {
    const { id } = await serverOf('zomboid');
    vi.spyOn(env.services.backups, 'restore').mockRejectedValue(new Error('disk'));
    await expect(upload(id, SAVE)).rejects.toThrow('disk');
    expect(env.services.lock.isClaimed(id)).toBe(false);
    expect(env.services.gameWorlds.isBusy(id)).toBe(false);
  });
});
