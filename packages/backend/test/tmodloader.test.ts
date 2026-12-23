import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { writeTarGz, type TarSource } from '../src/archive/tar.js';
import { writeZip } from '../src/archive/zip-writer.js';
import type { CloneJob, ProgramUpdateInfo } from '../src/contract.js';
import { servers, type Server } from '../src/db/schema.js';
import { classifyTerrariaLine, parseTerrariaSettings, TERRARIA_LIST_URL, TerrariaAdapter, terrariaDownloadUrl } from '../src/games/terraria/adapter.js';
import { dotnetReleasesUrl, requireTmodloaderHost, TMODLOADER_RELEASE_URL } from '../src/games/terraria/tmodloader.js';
import type { InstallContext } from '../src/games/types.js';
import { SteamCmd } from '../src/steam/steamcmd.js';
import { FakeModrinth } from './fake-modrinth.js';
import { FakeTmlWorkshop } from './fake-tml-workshop.js';
import { createTestDb, serverRow, testConfig, type TestDb } from './helpers.js';
import { scratchDir, waitFor } from './server-env.js';

// the move of the new program to its place can be made to fail
const swap = vi.hoisted(() => ({ fail: false, failInto: null as string | null }));
vi.mock('../src/lib/fs-retry.js', async (original) => {
  const real = await original<typeof import('../src/lib/fs-retry.js')>();
  return {
    ...real,
    renameWithRetry: (from: string, to: string, ...rest: []) => {
      // once: putting the old item back must work
      const refused = to === swap.failInto;
      if (refused) swap.failInto = null;
      if (refused || (swap.fail && from.endsWith('server.new'))) return Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' }));
      return real.renameWithRetry(from, to, ...rest);
    },
  };
});

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = `#!/bin/bash\nexec "${process.execPath}" "${path.join(HERE, 'fake-terraria.mjs')}" "$@"\n`;
const ZIP_URL = 'https://github.com/tModLoader/tModLoader/releases/download/v2026.10.3.1/tModLoader.zip';
const CDN_URL = 'https://release-assets.githubusercontent.com/tml';
const DOTNET = 'https://builds.dotnet.microsoft.com/dotnet/Runtime/8.0.34';
const hashOf = (algorithm: string, data: Buffer): string => createHash(algorithm).update(data).digest('hex');
const file = (name: string, data: string, mode = 0o644): TarSource => ({ kind: 'bytes', name, data: Buffer.from(data), mtimeMs: Date.now(), mode });
const folder = (name: string): TarSource => ({ kind: 'dir', name, mtimeMs: Date.now(), mode: 0o755 });

// terraria.org, GitHub and Microsoft
class Sources {
  requested: string[] = [];
  tag = 'v2026.10.3.1';
  digest: string | null | undefined = undefined;
  dotnetHash: string | null = null;
  redirect = CDN_URL;
  // called before an answer is given
  before: (url: string) => void = () => undefined;
  private constructor(
    private readonly vanilla: Buffer,
    private readonly tml: Buffer,
    private readonly tarball: Buffer,
    private readonly winZip: Buffer,
  ) {}

  static async create(dir: string): Promise<Sources> {
    const made = async (name: string, write: (target: string, sources: TarSource[]) => Promise<unknown>, sources: TarSource[]): Promise<Buffer> => {
      await write(path.join(dir, name), sources);
      return readFile(path.join(dir, name));
    };
    const vanilla = await made('vanilla.zip', writeZip, [folder('1458'), folder('1458/Linux'), file('1458/Linux/TerrariaServer.bin.x86_64', FAKE, 0o755)]);
    const config = { runtimeOptions: { tfm: 'net8.0', framework: { name: 'Microsoft.NETCore.App', version: '8.0.0' }, configProperties: {} } };
    const tml = await made('tml.zip', writeZip, [file('tModLoader.dll', 'MZ'), file('tModLoader.runtimeconfig.json', JSON.stringify(config)), folder('Libraries'), file('Libraries/ReLogic.dll', 'MZ')]);
    // .NET gets the name of the program as its first argument
    const tarball = await made('dotnet.tar.gz', writeTarGz, [folder('host'), file('dotnet', FAKE, 0o755)]);
    const winZip = await made('dotnet.zip', writeZip, [file('dotnet.exe', 'MZ')]);
    return new Sources(vanilla, tml, tarball, winZip);
  }

  fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    this.requested.push(url);
    this.before(url);
    const file = (data: Buffer): Response => new Response(new Uint8Array(data), { headers: { 'content-length': String(data.length) } });
    switch (url) {
      case TERRARIA_LIST_URL:
        return new Response(JSON.stringify(['terraria-server-1458.zip']));
      case terrariaDownloadUrl('terraria-server-1458.zip'):
        return file(this.vanilla);
      case TMODLOADER_RELEASE_URL:
        return new Response(
          JSON.stringify({
            tag_name: this.tag,
            prerelease: false,
            assets: [
              { name: 'ExampleMod.zip', browser_download_url: 'https://github.com/x', digest: null },
              { name: 'tModLoader.zip', browser_download_url: ZIP_URL, digest: this.digest === undefined ? `sha256:${hashOf('sha256', this.tml)}` : this.digest },
            ],
          }),
        );
      case ZIP_URL:
        return new Response(null, { status: 302, headers: { location: this.redirect } });
      case CDN_URL:
        return file(this.tml);
      case dotnetReleasesUrl('8.0'):
        return new Response(
          JSON.stringify({
            'latest-runtime': '8.0.34',
            releases: [
              { runtime: null },
              {
                runtime: {
                  version: '8.0.34',
                  files: [
                    { name: 'dotnet-runtime-linux-x64.tar.gz', rid: 'linux-x64', url: `${DOTNET}/linux.tar.gz`, hash: this.dotnetHash ?? hashOf('sha512', this.tarball) },
                    { name: 'dotnet-runtime-win-x64.exe', rid: 'win-x64', url: `${DOTNET}/win.exe`, hash: '0' },
                    { name: 'dotnet-runtime-win-x64.zip', rid: 'win-x64', url: `${DOTNET}/win.zip`, hash: hashOf('sha512', this.winZip) },
                  ],
                },
              },
              { runtime: { version: '8.0.33', files: [] } },
            ],
          }),
        );
      case `${DOTNET}/linux.tar.gz`:
        return file(this.tarball);
      case `${DOTNET}/win.zip`:
        return file(this.winZip);
      default:
        return new Response('not found', { status: 404 });
    }
  }) as typeof fetch;
}

afterEach(() => {
  swap.fail = false;
  swap.failInto = null;
});

describe('what tModLoader needs of the computer', () => {
  it('refuses other processors and systems, and names the package of a missing ICU library', async () => {
    const dir = await scratchDir('wf-icu-');
    for (const [platform, arch] of [['linux', 'arm64'], ['win32', 'arm64'], ['darwin', 'x64']] as const) {
      await expect(requireTmodloaderHost(platform, arch, [dir])).rejects.toMatchObject({ statusCode: 422, code: 'TMODLOADER_PLATFORM_UNSUPPORTED' });
    }
    await expect(requireTmodloaderHost('win32', 'x64', [dir])).resolves.toBeUndefined();
    await writeFile(path.join(dir, 'libicuuc.so'), '');
    await expect(requireTmodloaderHost('linux', 'x64', [dir, path.join(dir, 'missing')])).rejects.toMatchObject({ code: 'TMODLOADER_ICU_MISSING', message: expect.stringContaining('libicu-dev') as string });
    await writeFile(path.join(dir, 'libicuuc.so.76'), '');
    await expect(requireTmodloaderHost('linux', 'x64', [dir])).resolves.toBeUndefined();
  });

  it('is asked before anything is saved or downloaded, but not for a vanilla server', async () => {
    const dir = await scratchDir('wf-tml-');
    const sources = await Sources.create(dir);
    const adapter = new TerrariaAdapter({ tmpDir: path.join(dir, 'tmp'), platform: 'linux', arch: 'arm64', fetch: sources.fetch });
    const refused = { code: 'TMODLOADER_PLATFORM_UNSUPPORTED' };
    await expect(adapter.createColumns({ game: 'terraria', name: 'Land', program: 'tmodloader' }, [])).rejects.toMatchObject(refused);
    const columns = await adapter.createColumns({ game: 'terraria', name: 'Land' }, []);
    const row = { ...serverRow('a', { game: 'terraria' }), ...columns } as Server;
    await expect(adapter.applySettings(row, { program: 'tmodloader' })).rejects.toMatchObject(refused);
    await expect(adapter.validateInstall(row)).resolves.toBeUndefined();
    const stored = { ...row, gameSettings: JSON.stringify({ ...parseTerrariaSettings(row), program: 'tmodloader' }) };
    await expect(adapter.validateInstall(stored)).rejects.toMatchObject(refused);
    await expect(adapter.planStart(stored, dir)).rejects.toMatchObject(refused);
    expect(sources.requested).toEqual([]);
  });
});

describe('the console of Terraria', () => {
  it('leaves out the progress of the world generation except for the first line of every step', () => {
    expect(classifyTerrariaLine('1.1% - Putting dirt behind dirt - 0.4%')).toEqual({ type: 'progress' });
    expect(classifyTerrariaLine('100.0% - Final clean up - 100.0%')).toEqual({ type: 'progress' });
    expect(classifyTerrariaLine('1.0% - Generating hills - 0.0%')).toBeNull();
    expect(classifyTerrariaLine('<Bob> 1.0% - x - 2.0%')).toBeNull();
  });

  it('explains a mod that was switched off, and the menu after a world that could not be opened', () => {
    expect(classifyTerrariaLine('An error occurred while loading MagicStorage v0.7.0.11')).toMatchObject({ type: 'warning', text: { ref: { key: 'TMODLOADER_MOD_DISABLED', params: { mod: 'MagicStorage v0.7.0.11' } } } });
    expect(classifyTerrariaLine('<Bob> An error occurred while loading MagicStorage')).toBeNull();
    expect(classifyTerrariaLine('n\t\tNew World')).toMatchObject({ type: 'warning', text: { ref: { key: 'TERRARIA_WORLD_NOT_OPENED' } } });
  });
});

describe('installing and starting tModLoader', () => {
  let dir: string;
  let sources: Sources;
  let abort: AbortController;
  beforeEach(async () => {
    dir = await scratchDir('wf-tml-');
    sources = await Sources.create(dir);
    abort = new AbortController();
  });
  const server = (settings: Record<string, unknown> = {}): Server =>
    ({ ...serverRow('srv', { game: 'terraria', port: 7777 }), gameSettings: JSON.stringify({ world: 'World', size: 1, difficulty: 0, maxPlayers: 8, password: 'secret', program: 'tmodloader', version: '', ...settings }) }) as Server;
  const adapter = (platform: NodeJS.Platform = 'linux'): TerrariaAdapter => new TerrariaAdapter({ tmpDir: path.join(dir, 'tmp'), platform, arch: 'x64', icuDirs: [path.join(dir, 'icu')], fetch: sources.fetch });
  const context = (): InstallContext => ({ dir: path.join(dir, 'srv'), signal: abort.signal, log: () => undefined, progress: () => undefined });
  const install = async (row = server(), platform: NodeJS.Platform = 'linux') => {
    await mkdir(path.join(dir, 'srv'), { recursive: true });
    return adapter(platform).install(row, context());
  };
  const oldProgram = async (): Promise<void> => {
    await mkdir(path.join(dir, 'srv', 'server'), { recursive: true });
    await writeFile(path.join(dir, 'srv', 'server', 'TerrariaServer.bin.x86_64'), 'old');
  };
  const oldIsLeft = async (...others: string[]): Promise<void> => {
    expect((await readdir(path.join(dir, 'srv'))).sort()).toEqual(['server', ...others]);
    expect(await readdir(path.join(dir, 'srv', 'server'))).toEqual(['TerrariaServer.bin.x86_64']);
    expect(await readdir(path.join(dir, 'tmp')).catch(() => [])).toEqual([]);
  };

  it.each(['linux', 'win32'] as const)('on %s: the program with its .NET runtime, started from its own folder without the password in the arguments', async (platform) => {
    await mkdir(path.join(dir, 'icu'));
    await writeFile(path.join(dir, 'icu', 'libicuuc.so.76'), '');
    const columns = await install(server(), platform);
    expect(JSON.parse(columns.gameSettings ?? '')).toMatchObject({ program: 'tmodloader', installedProgram: 'tmodloader', version: '2026.10.3.1' });
    expect(sources.requested).toEqual([TMODLOADER_RELEASE_URL, ZIP_URL, CDN_URL, dotnetReleasesUrl('8.0'), `${DOTNET}/${platform === 'win32' ? 'win.zip' : 'linux.tar.gz'}`]);
    const root = path.join(dir, 'srv');
    const start = await adapter(platform).planStart(server(), root);
    if (start.kind !== 'launch') throw new Error(start.kind);
    expect(start.plan).toMatchObject({
      command: path.join(root, 'server', 'dotnet', platform === 'win32' ? 'dotnet.exe' : 'dotnet'),
      args: [path.join(root, 'server', 'tModLoader.dll'), '-server', '-config', path.join(root, 'serverconfig.txt'), '-nosteam', '-tmlsavedirectory', path.join(root, 'tmodloader')],
      cwd: path.join(root, 'server'),
      env: { DOTNET_ROOT: path.join(root, 'server', 'dotnet'), MONOMOD_HelperDropPath: path.join(root, 'server', 'native-helper') },
      redact: ['secret'],
    });
    // the helpers of earlier runs do not pile up
    await mkdir(path.join(root, 'server', 'native-helper'), { recursive: true });
    await writeFile(path.join(root, 'server', 'native-helper', 'mm-exhelper.so.abc'), '');
    await start.plan.beforeSpawn((line) => line);
    expect(await readdir(path.join(root, 'server', 'native-helper'))).toEqual([]);
    const config = await readFile(path.join(root, 'serverconfig.txt'), 'utf8');
    expect(config).toContain(`world=${path.join(root, 'worlds-tmodloader', 'World.wld')}`);
    expect(config).toContain(`worldpath=${path.join(root, 'worlds-tmodloader')}`);
  });

  it.each([
    ['a wrong checksum of the program', (s: Sources) => (s.digest = `sha256:${'0'.repeat(64)}`), 'DOWNLOAD_HASH_MISMATCH'],
    ['no checksum of the program', (s: Sources) => (s.digest = null), 'DOWNLOAD_HASH_MISMATCH'],
    ['a wrong checksum of .NET', (s: Sources) => (s.dotnetHash = '0'.repeat(128)), 'DOWNLOAD_HASH_MISMATCH'],
    ['no checksum of .NET', (s: Sources) => (s.dotnetHash = ''), 'DOWNLOAD_HASH_MISMATCH'],
    ['a redirect to another host', (s: Sources) => (s.redirect = 'https://example.org/tml'), 'DOWNLOAD_URL_REJECTED'],
    ['a release with a strange name', (s: Sources) => (s.tag = '../x'), 'UPSTREAM_INVALID'],
  ])('refuses %s and leaves the old program as it was', async (_what, change, code) => {
    change(sources);
    await oldProgram();
    await expect(install()).rejects.toMatchObject({ code });
    await oldIsLeft();
  });

  it('leaves the old program as it was after an abort and after a failed swap', async () => {
    await oldProgram();
    sources.before = (url) => (url.endsWith('linux.tar.gz') ? abort.abort() : undefined);
    await expect(install()).rejects.toThrow();
    await oldIsLeft();

    abort = new AbortController();
    sources.before = () => undefined;
    swap.fail = true;
    await expect(install()).rejects.toMatchObject({ code: 'EBUSY' });
    // the folder for the worlds is made before the program is replaced
    await oldIsLeft('worlds-tmodloader');
    swap.fail = false;
    await install();
    expect(await readdir(path.join(dir, 'srv', 'server'))).toEqual(expect.arrayContaining(['dotnet', 'tModLoader.dll']));
    expect(await readdir(path.join(dir, 'srv', 'server'))).not.toContain('TerrariaServer.bin.x86_64');
  });

  it('keeps the old program when the folder for the worlds cannot be made', async () => {
    await oldProgram();
    await writeFile(path.join(dir, 'srv', 'worlds-tmodloader'), 'a file');
    await expect(install()).rejects.toThrow();
    await oldIsLeft('worlds-tmodloader');
  });
});

describe.runIf(process.platform === 'linux')('a Terraria server that changes its program', () => {
  let t: TestDb;
  let app: FastifyInstance;
  let sources: Sources;
  let workshop: FakeTmlWorkshop;
  beforeEach(async () => {
    t = await createTestDb();
    sources = await Sources.create(t.dir);
    workshop = new FakeTmlWorkshop();
    workshop.add('2563309347', { name: 'MagicStorage', displayName: 'Magic Storage', requires: ['SerousCommonLib@1.0'] }, { required: ['2908170107'] });
    workshop.add('2908170107', { name: 'SerousCommonLib' });
    await writeFile(path.join(t.dir, 'steamcmd'), '');
    await mkdir(path.join(t.dir, 'icu'));
    await writeFile(path.join(t.dir, 'icu', 'libicuuc.so.76'), '');
    app = buildApp({
      db: t.db,
      config: testConfig(t.dir),
      modrinth: new FakeModrinth().api(),
      javaStandardRoots: [],
      portProbe: async () => 'free',
      fetch: sources.fetch,
      steamCmd: new SteamCmd({ dir: path.join(t.dir, 'steam'), configuredPath: path.join(t.dir, 'steamcmd'), platform: 'linux', runner: workshop.runner }),
      workshopApi: workshop.api,
      workshopPages: workshop.pages,
      terrariaHost: { arch: 'x64', icuDirs: [path.join(t.dir, 'icu')] },
      saveTimings: { saveOffMs: 2000, flushMs: 2000, saveOnMs: 2000, quietMs: 300, quietMaxMs: 1500, pollMs: 50, stopWaitMs: 10_000 },
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    await t.cleanup();
  });

  type Fault = { error: { code: string } };
  type Body = Fault & { server: { id: string } };
  const call = async <T = Body>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: unknown) => {
    const res = await app.inject({ method, url, ...(body === undefined ? {} : { payload: body as object }) });
    return { status: res.statusCode, body: res.json<T>() };
  };
  const row = async (id: string): Promise<Server> => (await t.db.select().from(servers).where(eq(servers.id, id)))[0] as Server;
  const settings = async (id: string) => parseTerrariaSettings(await row(id));
  const dir = (id: string, ...parts: string[]): string => path.join(t.dir, 'servers', id, ...parts);
  const text = (...parts: [string, ...string[]]): Promise<string> => readFile(dir(...parts), 'utf8');
  const installed = async (id: string): Promise<Server> => {
    await app.services.install.idle();
    return row(id);
  };
  const create = async (body: Record<string, unknown> = {}): Promise<string> => {
    const created = await call('POST', '/api/servers', { game: 'terraria', name: 'Land', ...body });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await installed(created.body.server.id)).installState).toBe('installed');
    return created.body.server.id;
  };
  const choose = async (id: string, program: string): Promise<Server> => {
    expect((await call('PATCH', `/api/servers/${id}/game-settings`, { program })).status).toBe(200);
    return row(id);
  };
  const reinstall = async (id: string): Promise<Server> => {
    expect((await call('POST', `/api/servers/${id}/install`)).status).toBe(202);
    return installed(id);
  };
  const state = (id: string): string => app.services.manager.status(id).state;
  // one start with a clean stop, which saves the world; gives the console
  const play = async (id: string): Promise<string[]> => {
    expect((await call('POST', `/api/servers/${id}/start`)).status).toBe(200);
    await waitFor(() => state(id) === 'online' || undefined, 10_000);
    const lines = (): string[] => app.services.manager.history(id, 2000).map((line) => line.text);
    await waitFor(() => lines().includes('Merchant has left.') || undefined);
    expect((await call('POST', `/api/servers/${id}/stop`)).status).toBe(200);
    await waitFor(() => state(id) === 'offline' || undefined, 10_000);
    return lines();
  };
  const update = async (id: string) => (await call<{ update: ProgramUpdateInfo }>('GET', `/api/servers/${id}/update?check=true`)).body.update;
  const backups = async (id: string) => (await app.services.backups.list(id)).backups;
  const backup = async (id: string, includeConfig = false): Promise<string> => {
    const made = await call<{ backup: { id: string } }>('POST', `/api/servers/${id}/backups`, { includeConfig });
    await waitFor(async () => (await backups(id)).find((entry) => entry.id === made.body.backup.id)?.status === 'ok' || undefined, 10_000);
    return made.body.backup.id;
  };
  const restore = (id: string, backupId: string) => call<Fault>('POST', `/api/servers/${id}/backups/${backupId}/restore`, {});

  it('goes to tModLoader and back, and each program keeps its own world', async () => {
    const id = await create();
    // a server from before there was a choice
    const { program: _program, installedProgram: _installed, ...old } = await settings(id);
    await t.db.update(servers).set({ gameSettings: JSON.stringify(old) }).where(eq(servers.id, id));
    expect(await settings(id)).toMatchObject({ program: 'vanilla', installedProgram: 'vanilla', version: '1458' });
    await play(id);
    expect(await update(id)).toMatchObject({ version: '1458', latest: '1458' });
    const vanillaBackup = await backup(id);

    expect((await choose(id, 'tmodloader')).installState).toBe('pending');
    expect((await call('POST', `/api/servers/${id}/start`)).body.error.code).toBe('SERVER_NOT_INSTALLED');
    expect(await update(id)).toMatchObject({ version: null, latest: '2026.10.3.1' });
    expect(await reinstall(id)).toMatchObject({ installState: 'installed', installError: null });
    expect(await readdir(dir(id, 'server'))).not.toContain('TerrariaServer.bin.x86_64');
    expect(await update(id)).toMatchObject({ version: '2026.10.3.1', latest: '2026.10.3.1' });
    await play(id);
    expect(await text(id, 'worlds', 'World.wld')).toBe('world');
    expect((await readdir(dir(id, 'worlds-tmodloader'))).sort()).toEqual(['World.twld', 'World.wld']);
    expect(await text(id, 'worlds-tmodloader', 'World.wld')).toBe('modded world');

    // a backup holds the worlds of the chosen program; one of the other program is refused and changes nothing
    const moddedBackup = await backup(id);
    expect((await backups(id)).find((entry) => entry.id === moddedBackup)?.worlds).toEqual(['worlds-tmodloader']);
    expect(await restore(id, vanillaBackup)).toMatchObject({ status: 409, body: { error: { code: 'TERRARIA_OTHER_PROGRAM' } } });
    // but it is a good backup
    await app.services.backups.check(id, vanillaBackup);
    const checked = await waitFor(async () => {
      const check = (await backups(id)).find((entry) => entry.id === vanillaBackup)?.check;
      return check != null && check.progress === null ? check : undefined;
    }, 10_000);
    expect(checked.state).toBe('ok');
    await writeFile(dir(id, 'worlds-tmodloader', 'World.twld'), 'changed');
    expect((await restore(id, moddedBackup)).status).toBe(200);
    expect(await text(id, 'worlds-tmodloader', 'World.twld')).toBe('mod data');
    expect(await text(id, 'worlds', 'World.wld')).toBe('world');

    expect((await choose(id, 'vanilla')).installState).toBe('pending');
    expect((await reinstall(id)).installState).toBe('installed');
    // nothing of tModLoader and .NET stays in the program folder
    expect((await readdir(dir(id, 'server'))).sort()).toEqual(['TerrariaServer.bin.x86_64']);
    await writeFile(dir(id, 'worlds', 'World.wld'), 'changed');
    expect((await restore(id, vanillaBackup)).status).toBe(200);
    expect(await text(id, 'worlds', 'World.wld')).toBe('world');
    await play(id);
    expect(await text(id, 'worlds-tmodloader', 'World.wld')).toBe('modded world');
    expect((await call('POST', `/api/servers/${id}/reset-world`, { backup: false })).status).toBe(200);
    expect(await readdir(dir(id))).not.toContain('worlds');
    expect(await text(id, 'worlds-tmodloader', 'World.wld')).toBe('modded world');
  }, 60_000);

  it('can go back to the old program without an installation when the new one could not be installed', async () => {
    const id = await create();
    sources.digest = null;
    await choose(id, 'tmodloader');
    expect(await reinstall(id)).toMatchObject({ installState: 'failed', installErrorRef: expect.stringContaining('DOWNLOAD_HASH_MISMATCH') as string });
    expect((await call('POST', `/api/servers/${id}/start`)).body.error.code).toBe('SERVER_NOT_INSTALLED');
    expect(await choose(id, 'vanilla')).toMatchObject({ installState: 'installed', installError: null, installErrorRef: null });
    await play(id);
    // a server that was never installed is not taken for one
    await t.db.update(servers).set({ installState: 'failed', gameSettings: JSON.stringify({ ...(await settings(id)), version: '' }) }).where(eq(servers.id, id));
    await choose(id, 'tmodloader');
    expect((await choose(id, 'vanilla')).installState).toBe('pending');
  }, 30_000);

  it('keeps tModLoader after a failed update, and refuses a link in the place of its folder', async () => {
    const id = await create({ program: 'tmodloader' });
    sources.tag = 'v2026.11.1.0';
    sources.dotnetHash = '0'.repeat(128);
    expect((await call('POST', `/api/servers/${id}/update`, { backup: false })).status).toBe(202);
    expect(await installed(id)).toMatchObject({ installState: 'installed', installErrorRef: expect.stringContaining('DOWNLOAD_HASH_MISMATCH') as string });
    expect(await update(id)).toMatchObject({ version: '2026.10.3.1', latest: '2026.11.1.0' });
    await play(id);
    sources.dotnetHash = null;
    const outside = await scratchDir('wf-outside-');
    await rename(dir(id, 'server'), path.join(outside, 'server'));
    await symlink(path.join(outside, 'server'), dir(id, 'server'));
    expect((await call('POST', `/api/servers/${id}/update`, { backup: false })).status).toBe(202);
    expect(await installed(id)).toMatchObject({ installErrorRef: expect.stringContaining('SERVER_FILE_OUTSIDE') as string });
    await rm(dir(id, 'server'));
    await rename(path.join(outside, 'server'), dir(id, 'server'));
    expect((await call('POST', `/api/servers/${id}/update`, { backup: false })).status).toBe(202);
    expect(await installed(id)).toMatchObject({ installError: null });
    expect((await update(id)).version).toBe('2026.11.1.0');
  }, 30_000);

  it('shows players and a switched-off mod, keeps the console readable, and lists its log', async () => {
    const id = await create({ program: 'tmodloader', password: 'very-secret' });
    await mkdir(dir(id, 'tmodloader'), { recursive: true });
    await writeFile(dir(id, 'tmodloader', 'broken-mod'), '');
    await mkdir(dir(id, 'server', 'tModLoader-Logs'), { recursive: true });
    await writeFile(dir(id, 'server', 'tModLoader-Logs', 'server.log'), 'log');
    await writeFile(dir(id, 'server', 'tModLoader-Logs', 'environment-server.log'), 'env');
    const lines = await play(id);
    expect(lines).toContain('Starting the tModLoader server (port 7777) ...');
    expect(lines).toContain('Guide has joined.');
    expect(lines.some((line) => line.startsWith('Warning: tModLoader could not load MagicStorage v0.7.0.11'))).toBe(true);
    // 3 of the 3000 lines of the world generation
    expect(lines.filter((line) => line.includes('Generating hills'))).toHaveLength(3);
    expect(await text(id, 'server', 'fake-terraria-args.json')).not.toContain('very-secret');
    expect(JSON.parse(await text(id, 'server', 'fake-terraria-env.json'))).toEqual({ DOTNET_ROOT: dir(id, 'server', 'dotnet'), helpers: dir(id, 'server', 'native-helper') });
    const { files } = (await call<{ files: Array<{ name: string }> }>('GET', `/api/servers/${id}/logs`)).body;
    expect(files.map((entry) => entry.name).sort()).toEqual(['install.log', 'server/tModLoader-Logs/server.log']);
  }, 30_000);

  it('installs mods over the API, loads them again at every start, and keeps them after an update and in a copy', async () => {
    const id = await create();
    const mods = `/api/servers/${id}/terraria-mods`;
    const add = { item: 'https://steamcommunity.com/sharedfiles/filedetails/?id=2563309347' };
    expect(await call('POST', mods, add)).toMatchObject({ status: 409, body: { error: { code: 'TMODLOADER_REQUIRED' } } });
    await choose(id, 'tmodloader');
    expect(await call('POST', mods, add)).toMatchObject({ status: 409, body: { error: { code: 'TMODLOADER_NOT_INSTALLED' } } });
    await reinstall(id);
    expect(await call('POST', mods, { item: '1', x: 1 })).toMatchObject({ status: 400 });
    expect((await call('POST', mods, add)).status).toBe(201);
    expect((await call('PATCH', `${mods}/..%2fx`, { enabled: false })).status).toBe(400);
    expect(await call('DELETE', `${mods}/SerousCommonLib`)).toMatchObject({ status: 409, body: { error: { code: 'MOD_REQUIRED_BY_OTHERS' } } });

    // tModLoader takes a mod out that it could not load
    await writeFile(dir(id, 'tmodloader', 'Mods', 'enabled.json'), '["SerousCommonLib"]');
    await play(id);
    const enabled = async (server: string): Promise<string[]> => (JSON.parse(await text(server, 'tmodloader', 'Mods', 'enabled.json')) as string[]).sort();
    expect(await enabled(id)).toEqual(['MagicStorage', 'SerousCommonLib']);
    expect((await call('PATCH', `${mods}/MagicStorage`, { enabled: false })).status).toBe(200);
    await play(id);
    expect(await enabled(id)).toEqual(['SerousCommonLib']);

    sources.tag = 'v2026.11.1.0';
    expect((await call('POST', `/api/servers/${id}/update`, { backup: false })).status).toBe(202);
    await installed(id);
    const view = await call<{ version: string; programUpdated: boolean; mods: Array<{ name: string; enabled: boolean }> }>('GET', mods);
    expect(view.body).toMatchObject({ version: '2026.11.1.0', programUpdated: true, mods: [{ name: 'MagicStorage', enabled: false }, { name: 'SerousCommonLib', enabled: true }] });
    expect((await call<{ updates: string[] }>('GET', `${mods}/updates`)).body.updates.sort()).toEqual(['MagicStorage', 'SerousCommonLib']);
    expect((await call('POST', `${mods}/update`, {})).status).toBe(200);
    expect((await call<{ programUpdated: boolean }>('GET', mods)).body.programUpdated).toBe(false);

    const { job } = (await call<{ job: CloneJob }>('POST', `/api/servers/${id}/clone`, { name: 'Copy', world: false })).body;
    await waitFor(async () => (await row(job.cloneId))?.installState === 'installed' || undefined, 10_000);
    expect((await call<{ mods: unknown[] }>('GET', `/api/servers/${job.cloneId}/terraria-mods`)).body.mods).toHaveLength(2);
    expect(await enabled(job.cloneId)).toEqual(['SerousCommonLib']);
    expect((await call('DELETE', `${mods}/MagicStorage`)).status).toBe(200);
  }, 60_000);

  it('backs up the settings of the mods with the world, but not the mods, and still restores older backups', async () => {
    const id = await create({ program: 'tmodloader' });
    await play(id);
    const older = await backup(id, true);
    const config = (...parts: string[]): string => dir(id, 'tmodloader', 'ModConfigs', ...parts);
    await mkdir(config('Sub'), { recursive: true });
    await writeFile(config('Storage.json'), 'mine');
    await writeFile(config('Sub', 'a.json'), 'deep');
    await writeFile(dir(id, 'tmodloader', 'Mods', 'Own.tmod'), 'mod');
    const newer = await backup(id, true);
    const shown = (await backups(id)).find((entry) => entry.id === newer);
    expect(shown).toMatchObject({ status: 'ok' });

    await writeFile(config('Storage.json'), 'changed');
    await writeFile(config('New.json'), 'new');
    await writeFile(dir(id, 'worlds-tmodloader', 'World.twld'), 'changed');
    const restored = await restore(id, newer);
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect((await readdir(config())).sort()).toEqual(['Storage.json', 'Sub']);
    expect(await text(id, 'tmodloader', 'ModConfigs', 'Storage.json')).toBe('mine');
    expect(await text(id, 'tmodloader', 'ModConfigs', 'Sub', 'a.json')).toBe('deep');
    expect(await text(id, 'worlds-tmodloader', 'World.twld')).toBe('mod data');
    expect(await text(id, 'tmodloader', 'Mods', 'Own.tmod')).toBe('mod');

    // a failure at the last step puts everything back
    await writeFile(dir(id, 'worlds-tmodloader', 'World.twld'), 'now');
    await writeFile(config('Storage.json'), 'now');
    const before = (await readdir(dir(id), { recursive: true })).sort();
    swap.failInto = config();
    expect((await restore(id, newer)).status).toBeGreaterThanOrEqual(400);
    expect((await readdir(dir(id), { recursive: true })).sort()).toEqual(before);
    expect(await text(id, 'worlds-tmodloader', 'World.twld')).toBe('now');

    // it brings no settings of mods, so those here stay
    expect((await restore(id, older)).status).toBe(200);
    expect(await text(id, 'tmodloader', 'ModConfigs', 'Storage.json')).toBe('now');
    // into a server that has no such folder yet
    await rm(dir(id, 'tmodloader'), { recursive: true });
    expect((await restore(id, newer)).status).toBe(200);
    expect(await text(id, 'tmodloader', 'ModConfigs', 'Storage.json')).toBe('mine');

    // a link on the way leads nowhere
    const outside = await scratchDir('wf-outside-');
    await mkdir(path.join(outside, 'ModConfigs'));
    await writeFile(path.join(outside, 'ModConfigs', 'x'), 'theirs');
    await rm(dir(id, 'tmodloader'), { recursive: true });
    await symlink(outside, dir(id, 'tmodloader'));
    await writeFile(dir(id, 'worlds-tmodloader', 'World.twld'), 'now');
    expect(await restore(id, newer)).toMatchObject({ body: { error: { code: 'SERVER_FILE_OUTSIDE' } } });
    expect(await readdir(path.join(outside, 'ModConfigs'))).toEqual(['x']);
    expect(await text(id, 'worlds-tmodloader', 'World.twld')).toBe('now');
    await rm(dir(id, 'tmodloader'));

    // the other program does not take it, and does not call it damaged
    await choose(id, 'vanilla');
    expect(await restore(id, newer)).toMatchObject({ status: 409, body: { error: { code: 'TERRARIA_OTHER_PROGRAM' } } });
  }, 60_000);

  const importFile = async (id: string, name: string, data: Buffer) => {
    const res = await app.inject({ method: 'POST', url: `/api/servers/${id}/game-world/import?fileName=${name}`, headers: { 'content-type': 'application/octet-stream' }, payload: data });
    return { status: res.statusCode, body: res.json<Fault>() };
  };
  it('imports a world with its mod data, refuses an export of the other program, and copies the right worlds', async () => {
    const id = await create({ program: 'tmodloader', world: 'Deep' });
    const archive = path.join(t.dir, 'world.zip');
    await writeZip(archive, [file('Deep.wld', 'theirs'), file('Deep.twld', 'mods'), file('Deep.twld.bak', 'older')]);
    const taken = await importFile(id, 'world.zip', await readFile(archive));
    expect(taken.status, JSON.stringify(taken.body)).toBe(200);
    expect((await readdir(dir(id, 'worlds-tmodloader'))).sort()).toEqual(['Deep.twld', 'Deep.twld.bak', 'Deep.wld']);
    await rm(archive);
    await writeZip(archive, [file('Deep.WLD', 'loud'), file('Deep.TWLD', 'MODS'), file('Deep.txt', 'x')]);
    expect((await importFile(id, 'world.zip', await readFile(archive))).status).toBe(200);
    expect((await readdir(dir(id, 'worlds-tmodloader'))).sort()).toEqual(['Deep.twld', 'Deep.wld']);
    expect(await text(id, 'worlds-tmodloader', 'Deep.twld')).toBe('MODS');
    await rm(archive);
    await writeZip(archive, [file('Deep.wld', 'theirs'), file('Deep.twld', 'mods')]);
    expect((await importFile(id, 'world.zip', await readFile(archive))).status).toBe(200);
    const manifest = { format: 1, kind: 'worldfoundry-game-world', game: 'terraria', appVersion: '1', createdAt: '2026', source: 'server', server: { name: 'x' }, levelName: 'worlds', worlds: ['worlds'], configItems: [] };
    await rm(archive);
    await writeZip(archive, [file('worldfoundry-game-export.json', JSON.stringify(manifest)), folder('worlds'), file('worlds/Deep.wld', 'vanilla')]);
    expect(await importFile(id, 'export.zip', await readFile(archive))).toMatchObject({ status: 409, body: { error: { code: 'TERRARIA_OTHER_PROGRAM' } } });
    expect(await text(id, 'worlds-tmodloader', 'Deep.wld')).toBe('theirs');

    await mkdir(dir(id, 'worlds'));
    await writeFile(dir(id, 'worlds', 'Deep.wld'), 'vanilla');
    await mkdir(dir(id, 'tmodloader', 'Worlds', 'Backups'), { recursive: true });
    await writeFile(dir(id, 'tmodloader', 'Worlds', 'Backups', 'Deep.zip'), 'copy');
    await mkdir(dir(id, 'tmodloader', 'Mods'));
    await writeFile(dir(id, 'tmodloader', 'Mods', 'enabled.json'), '[]');
    const cloned = async (world: boolean): Promise<string> => {
      const { job } = (await call<{ job: CloneJob }>('POST', `/api/servers/${id}/clone`, { name: 'Copy', world })).body;
      await waitFor(async () => (await row(job.cloneId))?.installState === 'installed' || undefined, 10_000);
      return job.cloneId;
    };
    const full = await cloned(true);
    expect(await settings(full)).toMatchObject({ program: 'tmodloader', installedProgram: 'tmodloader', version: '2026.10.3.1' });
    expect(await text(full, 'worlds-tmodloader', 'Deep.twld')).toBe('mods');
    expect(await text(full, 'worlds', 'Deep.wld')).toBe('vanilla');
    const empty = await cloned(false);
    expect(await readdir(dir(empty))).not.toEqual(expect.arrayContaining(['worlds']));
    expect(await readdir(dir(empty))).not.toEqual(expect.arrayContaining(['worlds-tmodloader']));
    expect(await readdir(dir(empty, 'tmodloader'))).toEqual(['Mods']);
  }, 30_000);
});
