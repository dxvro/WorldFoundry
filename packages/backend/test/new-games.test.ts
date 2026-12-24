import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { buildApp } from '../src/app.js';
import { servers, type Server } from '../src/db/schema.js';
import type { TarSource } from '../src/archive/tar.js';
import { writeZip } from '../src/archive/zip-writer.js';
import { AsaAdapter } from '../src/games/asa/adapter.js';
import { PalworldAdapter, setOptions } from '../src/games/palworld/adapter.js';
import type { WorldImportContext } from '../src/games/types.js';
import { classifySevenDaysLine, setProperties, SevenDaysAdapter } from '../src/games/sevendays/adapter.js';
import { classifyTerrariaLine, TERRARIA_LIST_URL, terrariaDownloadUrl, writeConfig } from '../src/games/terraria/adapter.js';
import { classifyValheimLine } from '../src/games/valheim/adapter.js';
import { VRisingAdapter, type VRisingTimings } from '../src/games/vrising/adapter.js';
import { allocatePorts } from '../src/games/steam-game.js';
import { parseInfo } from '../src/lib/a2s.js';
import { rconCommand } from '../src/lib/rcon.js';
import { cleanAnswer } from '../src/lib/telnet.js';
import { createInstallerRunner } from '../src/installer/runner.js';
import { realSpawner } from '../src/process/spawner.js';
import { buildAppUpdateArgs, SteamCmd } from '../src/steam/steamcmd.js';
import { FakeModrinth } from './fake-modrinth.js';
import { FakeThunderstore } from './fake-thunderstore.js';
import { createTestDb, testConfig, type TestDb } from './helpers.js';
import { freePort, scratchDir, waitFor } from './server-env.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

describe('V Rising: loading the world', () => {
  const STARTED = '[Server] Startup Completed - Disabling Scene Loading Systems\n';
  const server = {
    id: 'vr',
    name: 'Castle',
    port: 9876,
    gameSettings: JSON.stringify({ saveName: 'world1', maxPlayers: 40, password: '', mode: 'StandardPvP', difficulty: 'Difficulty_Normal', public: false, queryPort: 9877, rconPort: 9900, rconPassword: 'secret-secret-12' }),
  } as Server;

  const setup = async (timings: Partial<VRisingTimings> = {}) => {
    const dir = await scratchDir('wf-vrising-');
    await mkdir(path.join(dir, 'server'), { recursive: true });
    await mkdir(path.join(dir, 'data'), { recursive: true });
    await writeFile(path.join(dir, 'server', 'VRisingServer.exe'), 'exe');
    const sent: string[] = [];
    const adapter = new VRisingAdapter({
      steam: {} as SteamCmd,
      protonRoot: dir,
      platform: 'win32',
      rcon: (_target, command) => {
        sent.push(command);
        return Promise.resolve('ok');
      },
      timings: { readyWithoutLineMs: 60_000, stopWaitMs: 60_000, pollMs: 5, ...timings },
    });
    const plan = async () => {
      const start = await adapter.planStart(server, dir);
      if (start.kind !== 'launch') throw new Error(start.kind);
      return start.plan;
    };
    return { dir, log: path.join(dir, 'data', 'VRisingServer.log'), sent, adapter, plan };
  };
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 60));

  it('is ready with the line of this start, not with the one of the last', async () => {
    const { log, plan } = await setup();
    await writeFile(log, STARTED);
    const current = await plan();
    await current.beforeSpawn((line) => line);
    expect(await current.readiness?.()).toBe(false);
    await writeFile(log, `${'x'.repeat(65_525)}${STARTED}`); // the line lies across two blocks of the file
    expect(await current.readiness?.()).toBe(true);
  });

  it('is ready some time after the first answer when the line never comes', async () => {
    const { plan } = await setup({ readyWithoutLineMs: 30 });
    const current = await plan();
    expect(await current.readiness?.()).toBe(false);
    await settle();
    expect(await current.readiness?.()).toBe(true);
  });

  it('sends the shutdown only when the world is loaded', async () => {
    const { dir, log, sent, adapter } = await setup();
    const stopped = adapter.stop(server, dir);
    await settle();
    expect(sent).toEqual([]);
    await writeFile(log, STARTED);
    await stopped;
    expect(sent).toEqual(['shutdown 1 The server is shutting down.']);
  });

  it('sends the shutdown anyway when the wait is over', async () => {
    const { dir, sent, adapter } = await setup({ stopWaitMs: 30 });
    await adapter.stop(server, dir);
    expect(sent).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('does not follow a link and does not hang at a pipe in place of the log', async () => {
    const { dir, log, plan } = await setup();
    const current = await plan();
    const outside = path.join(dir, 'outside.log');
    await writeFile(outside, STARTED);
    await symlink(outside, log);
    expect(await current.readiness?.()).toBe(false);
    await rm(log);
    execFileSync('mkfifo', [log]);
    expect(await current.readiness?.()).toBe(false);
  });

  it('drops a waiting shutdown when the server was killed', async () => {
    const { dir, sent, adapter, plan } = await setup();
    const current = await plan();
    const stopped = adapter.stop(server, dir);
    await settle();
    await current.afterKill?.();
    await stopped;
    expect(sent).toEqual([]);
  });

  it('drops a waiting shutdown when the server is started anew', async () => {
    const { dir, log, sent, adapter, plan } = await setup();
    const stopped = adapter.stop(server, dir);
    await settle();
    await (await plan()).beforeSpawn((line) => line);
    await writeFile(log, STARTED);
    await stopped;
    expect(sent).toEqual([]);
  });
});

describe('V Rising: the start with BepInEx', () => {
  const server = {
    id: 'vr',
    name: 'Castle',
    port: 9876,
    gameSettings: JSON.stringify({ saveName: 'world1', maxPlayers: 40, password: '', mode: 'StandardPvP', difficulty: 'Difficulty_Normal', public: false, queryPort: 9877, rconPort: 9900, rconPassword: 'secret-secret-12' }),
  } as Server;
  afterEach(() => vi.unstubAllEnvs());

  const planOf = async (platform: 'win32' | 'linux', modded: boolean) => {
    const dir = await scratchDir('wf-vrising-');
    await mkdir(path.join(dir, 'server', 'BepInEx', 'core'), { recursive: true });
    await writeFile(path.join(dir, 'server', 'VRisingServer.exe'), 'exe');
    if (modded) await writeFile(path.join(dir, 'server', 'BepInEx', 'core', 'BepInEx.Unity.IL2CPP.dll'), 'dll');
    await mkdir(path.join(dir, 'proton', 'GE-Proton10-1'), { recursive: true });
    await writeFile(path.join(dir, 'proton', 'GE-Proton10-1', 'proton'), '');
    const start = await new VRisingAdapter({ steam: { directory: dir } as SteamCmd, protonRoot: path.join(dir, 'proton'), platform }).planStart(server, dir);
    if (start.kind !== 'launch') throw new Error(start.kind);
    return start.plan;
  };

  it('tells Wine to take the winhttp.dll of the pack, and keeps other overrides', async () => {
    vi.stubEnv('WINEDLLOVERRIDES', undefined);
    expect((await planOf('linux', true)).env).toMatchObject({ WINEDLLOVERRIDES: 'winhttp=n,b' });
    vi.stubEnv('WINEDLLOVERRIDES', 'mscoree=d;winhttp=b');
    expect((await planOf('linux', true)).env).toMatchObject({ WINEDLLOVERRIDES: 'mscoree=d;winhttp=b;winhttp=n,b' });
  });

  it('changes nothing without BepInEx or on Windows', async () => {
    expect((await planOf('linux', false)).env).not.toHaveProperty('WINEDLLOVERRIDES');
    expect((await planOf('linux', false)).notes).toHaveLength(1);
    const windows = await planOf('win32', true);
    expect(windows.env).toBeUndefined();
    expect(windows.notes).toHaveLength(2);
  });
});

describe('helpers of the newer games', () => {
  it('finds a free block of ports and refuses a taken one', () => {
    expect(allocatePorts(undefined, 2456, [0, 1], new Set([2457]))).toBe(2458);
    expect(allocatePorts(undefined, 26900, [0, 1, 2], new Set())).toBe(26900);
    expect(() => allocatePorts(26900, 26900, [0, 1, 2], new Set([26902]))).toThrowError(expect.objectContaining({ code: 'PORT_IN_USE' }));
  });

  it('asks SteamCMD for the Windows files when told to', () => {
    expect(buildAppUpdateArgs(2430930, 'public', '/srv/a', true, 'windows').slice(0, 2)).toEqual(['+@sSteamCmdForcePlatformType', 'windows']);
    expect(buildAppUpdateArgs(896660, 'public', '/srv/v', true)[0]).toBe('+force_install_dir');
  });

  it('writes the config formats and keeps what the user added', () => {
    const xml = setProperties('<ServerSettings>\n\t<property name="ServerName" value="Old"/>\n\t<property name="DayNightLength" value="60"/>\n</ServerSettings>\n', { ServerName: 'A & "B"', TelnetPort: '8081' });
    expect(xml).toContain('<property name="ServerName" value="A &amp; &quot;B&quot;"/>');
    expect(xml).toContain('<property name="DayNightLength" value="60"/>');
    expect(xml).toContain('<property name="TelnetPort" value="8081"/>\n</ServerSettings>');

    const ini = setOptions('[/Script/Pal.PalGameWorldSettings]\nOptionSettings=(Difficulty=None,ServerName="Default",AdminPassword="",RESTAPIEnabled=False)\n', { ServerName: 'My "Pals"', RESTAPIEnabled: true, RESTAPIPort: 8212 });
    expect(ini).toContain('OptionSettings=(Difficulty=None,ServerName="My Pals",AdminPassword="",RESTAPIEnabled=True,RESTAPIPort=8212)');
    expect(setOptions('', { PublicPort: 8211 })).toBe('[/Script/Pal.PalGameWorldSettings]\nOptionSettings=(PublicPort=8211)\n');

    const config = writeConfig('motd=Hello\nport=1\n#password=old\n', { port: '7777', password: 'x' });
    expect(config).toBe('motd=Hello\nport=7777\n#password=old\npassword=x\n');
  });

  it('keeps "$&", "$\'" and "$1" literally and strips control characters in config writers', async () => {
    const special = "p$&a$'b$1";
    const xml = setProperties('<ServerSettings>\n\t<property name="ServerPassword" value="old"/>\n</ServerSettings>\n', {
      ServerPassword: `${special}\n\r\u0000\u007f`,
      ServerName: `Name${special}\nInject`,
    });
    expect(xml).toContain(`<property name="ServerPassword" value="p$&amp;a$'b$1"/>`);
    expect(xml).toContain(`\t<property name="ServerName" value="Namep$&amp;a$'b$1Inject"/>\n</ServerSettings>`);

    const ini = setOptions('[/Script/Pal.PalGameWorldSettings]\nOptionSettings=(ServerName="Old",ServerPassword="old")\n', {
      ServerName: 'Line1\nLine2\r\t\u0000\u007f"\\',
      ServerPassword: special,
      AdminPassword: special,
    });
    expect(ini).toBe(
      `[/Script/Pal.PalGameWorldSettings]\nOptionSettings=(ServerName="Line1Line2",ServerPassword="${special}",AdminPassword="${special}")\n`,
    );
    expect(
      setOptions('[/Script/Pal.PalGameWorldSettings]\r\nOptionSettings=(ServerName="Old")\r\n[Other]\r\nKey=1\r\n', { ServerName: 'Clean' }),
    ).toBe('[/Script/Pal.PalGameWorldSettings]\r\nOptionSettings=(ServerName="Clean")\r\n[Other]\r\nKey=1\r\n');

    const config = writeConfig('port=1\npassword=old\n', { port: '7777', password: 'sec\nport=9999\r\u0000\u007f' });
    expect(config).toBe('port=7777\npassword=secport=9999\n');

    // Palworld pointAtImportedWorld: "$&" kept literally in DedicatedServerName, control chars ignored
    const adapter = new PalworldAdapter({ steam: {} as SteamCmd, platform: 'linux' });
    const dirWithDollar = await scratchDir('pal-dollar-');
    await mkdir(path.join(dirWithDollar, 'server', 'Pal', 'Saved', 'SaveGames', '0', 'World$&1'), { recursive: true });
    const gus = path.join(dirWithDollar, 'server', 'Pal', 'Saved', 'Config', 'LinuxServer', 'GameUserSettings.ini');
    await mkdir(path.dirname(gus), { recursive: true });
    await writeFile(gus, '[/Script/Pal.PalGameLocalSettings]\nDedicatedServerName=Old\n');
    await adapter.worldImport.after?.({ dir: dirWithDollar } as WorldImportContext);
    expect(await readFile(gus, 'utf8')).toBe('[/Script/Pal.PalGameLocalSettings]\nDedicatedServerName=World$&1\n');

    if (process.platform === 'linux') {
      const dirWithControl = await scratchDir('pal-ctrl-');
      await mkdir(path.join(dirWithControl, 'server', 'Pal', 'Saved', 'SaveGames', '0', 'Bad\nWorld'), { recursive: true });
      const gusCtrl = path.join(dirWithControl, 'server', 'Pal', 'Saved', 'Config', 'LinuxServer', 'GameUserSettings.ini');
      await mkdir(path.dirname(gusCtrl), { recursive: true });
      await writeFile(gusCtrl, '[/Script/Pal.PalGameLocalSettings]\nDedicatedServerName=Keep\n');
      await adapter.worldImport.after?.({ dir: dirWithControl } as WorldImportContext);
      expect(await readFile(gusCtrl, 'utf8')).toBe('[/Script/Pal.PalGameLocalSettings]\nDedicatedServerName=Keep\n');
    }
  });

  it('reads ready lines and players from the logs', () => {
    expect(classifyValheimLine('11/12/2026 20:00:01: Game server connected')).toEqual({ type: 'done' });
    expect(classifyValheimLine('11/12/2026 20:00:02: Got character ZDOID from Ragnar Lothbrok : 123:1')).toEqual({ type: 'join', name: 'Ragnar Lothbrok' });
    expect(classifyTerrariaLine('Server started')).toEqual({ type: 'done' });
    expect(classifyTerrariaLine(': Bob has joined.')).toEqual({ type: 'join', name: 'Bob' });
    expect(classifyTerrariaLine('Bob has left.')).toEqual({ type: 'leave', name: 'Bob' });
    expect(classifySevenDaysLine('2026-12-31T00:00:00 1.000 INF StartGame done')).toEqual({ type: 'done' });
    expect(classifySevenDaysLine("INF Player disconnected: EntityID=171, PltfmId='Steam_1', PlayerName='Bob', ClientNumber='1'")).toEqual({ type: 'leave', name: 'Bob' });
    expect(cleanAnswer("lp\r\n2026-12-31T00:00:00 1.000 INF Executing command 'lp' by Telnet from 127.0.0.1\r\nTotal of 0 in the game\r\n", 'lp')).toBe('Total of 0 in the game');
  });

  it('counts nobody only when the game says so', async () => {
    const server = (settings: Record<string, unknown>): Server => ({ gameSettings: JSON.stringify(settings) }) as Server;
    let answer: unknown = null;
    const palworld = new PalworldAdapter({ steam: {} as SteamCmd, rest: async () => answer });
    const pal = server({ maxPlayers: 8, password: '', adminPassword: 'admin-password', public: false, queryPort: 27015, restPort: 8212 });
    for (const [given, expected] of [
      [null, { names: null, count: null }],
      [{ error: 'x' }, { names: null, count: null }],
      [{ players: [] }, { names: [], count: 0 }],
      // still joining: no user id yet
      [{ players: [{ name: 'Bob', userId: 'steam_1' }, { name: '' }] }, { names: ['Bob'], count: 2 }],
    ] as const) {
      answer = given;
      expect(await palworld.playerList(pal)).toEqual(expected);
    }
    let text = '';
    const days = new SevenDaysAdapter({ steam: {} as SteamCmd, telnet: async () => text });
    const columns = server(JSON.parse((await days.createColumns({ game: 'sevendays', name: 'Navez' }, [])).gameSettings ?? '{}') as Record<string, unknown>);
    for (const [given, expected] of [
      ['', { names: null, count: null }],
      ['Total of 0 in the game', { names: [], count: 0 }],
      ['0. id=171, Bob, pos=(1.0, 2.0, 3.0)', { names: ['Bob'], count: 1 }],
    ] as const) {
      text = given;
      expect(await days.playerList(columns)).toEqual(expected);
    }
  });

  describe('BattlEye of ARK: Survival Ascended', () => {
    const stored = { map: 'TheIsland_WP', maxPlayers: 20, password: '', adminPassword: 'admin-password', rconPort: 27020, mods: [] };
    const server = (settings: Record<string, unknown>): Server => ({ id: 'asa', name: 'Dino', port: 7777, gameSettings: JSON.stringify(settings) }) as Server;
    const adapterOn = (platform: NodeJS.Platform): AsaAdapter => new AsaAdapter({ steam: {} as SteamCmd, protonRoot: '', platform });
    const settingsAfter = async (platform: NodeJS.Platform, before: Record<string, unknown>, patch: unknown): Promise<unknown> =>
      JSON.parse((await adapterOn(platform).applySettings(server(before), patch)).gameSettings ?? '');

    it.each([
      ['win32', undefined, true],
      ['win32', false, true],
      ['win32', true, false],
      ['linux', undefined, true],
      ['linux', false, true],
      // a data folder moved from Windows
      ['linux', true, true],
    ] as const)('starts on %s with battleye %s: -NoBattlEye %s', async (platform, battleye, switchedOff) => {
      const dir = await scratchDir('wf-asa-');
      const adapter = adapterOn(platform);
      const executable = platform === 'win32' ? adapter.windowsExecutable(dir) : adapter.linuxExecutable(dir);
      await mkdir(path.dirname(executable), { recursive: true });
      await writeFile(executable, 'exe');
      const start = await adapter.planStart(server(battleye === undefined ? stored : { ...stored, battleye }), dir);
      if (start.kind !== 'launch') throw new Error(start.kind);
      expect(start.plan.args).toEqual([
        'TheIsland_WP?listen?SessionName=Dino?Port=7777?RCONEnabled=True?RCONPort=27020?ServerAdminPassword=admin-password',
        '-WinLiveMaxPlayers=20',
        ...(switchedOff ? ['-NoBattlEye'] : []),
        '-log',
      ]);
    });

    it('can be switched on only on Windows and off everywhere', async () => {
      expect(await settingsAfter('win32', stored, { battleye: true })).toEqual({ ...stored, battleye: true, crossplay: true });
      await expect(adapterOn('linux').applySettings(server(stored), { battleye: true })).rejects.toMatchObject({ statusCode: 422, code: 'BATTLEYE_WINDOWS_ONLY' });
      for (const platform of ['win32', 'linux'] as const) {
        expect(await settingsAfter(platform, { ...stored, battleye: true }, { battleye: false })).toEqual({ ...stored, battleye: false, crossplay: true });
      }
    });

    it('keeps the other settings changeable, with the field missing or switched on', async () => {
      expect(await settingsAfter('linux', stored, { maxPlayers: 30 })).toEqual({ ...stored, maxPlayers: 30, battleye: false, crossplay: true });
      expect(await settingsAfter('linux', { ...stored, battleye: true }, { maxPlayers: 30 })).toEqual({ ...stored, maxPlayers: 30, battleye: true, crossplay: true });
    });
  });

  describe('Crossplay of ARK: Survival Ascended', () => {
    const stored = { map: 'TheIsland_WP', maxPlayers: 20, password: '', adminPassword: 'admin-password', rconPort: 27020, mods: [] };
    const server = (settings: Record<string, unknown>): Server => ({ id: 'asa', name: 'Dino', port: 7777, gameSettings: JSON.stringify(settings) }) as Server;
    const adapterOn = (platform: NodeJS.Platform): AsaAdapter => new AsaAdapter({ steam: {} as SteamCmd, protonRoot: '', platform });
    const settingsAfter = async (platform: NodeJS.Platform, before: Record<string, unknown>, patch: unknown): Promise<unknown> =>
      JSON.parse((await adapterOn(platform).applySettings(server(before), patch)).gameSettings ?? '');

    it.each([
      ['win32', undefined, false],
      ['win32', true, false],
      ['win32', false, true],
      ['linux', undefined, false],
      ['linux', true, false],
      ['linux', false, true],
    ] as const)('starts on %s with crossplay %s: -ServerPlatform=PC %s', async (platform, crossplay, pcOnly) => {
      const dir = await scratchDir('wf-asa-crossplay-');
      const adapter = adapterOn(platform);
      const executable = platform === 'win32' ? adapter.windowsExecutable(dir) : adapter.linuxExecutable(dir);
      await mkdir(path.dirname(executable), { recursive: true });
      await writeFile(executable, 'exe');
      const start = await adapter.planStart(server(crossplay === undefined ? stored : { ...stored, crossplay }), dir);
      if (start.kind !== 'launch') throw new Error(start.kind);
      expect(start.plan.args).toEqual([
        'TheIsland_WP?listen?SessionName=Dino?Port=7777?RCONEnabled=True?RCONPort=27020?ServerAdminPassword=admin-password',
        '-WinLiveMaxPlayers=20',
        ...(pcOnly ? ['-ServerPlatform=PC'] : []),
        '-NoBattlEye',
        '-log',
      ]);
    });

    it('switches off and on on every platform and keeps the other settings', async () => {
      for (const platform of ['win32', 'linux'] as const) {
        const withMods = { ...stored, maxPlayers: 30, mods: ['928793'], battleye: false };
        expect(await settingsAfter(platform, withMods, { crossplay: false })).toEqual({ ...withMods, crossplay: false });
        expect(await settingsAfter(platform, { ...withMods, crossplay: false }, { crossplay: true })).toEqual({ ...withMods, crossplay: true });
      }
      expect(await settingsAfter('linux', { ...stored, crossplay: false }, { maxPlayers: 30 })).toEqual({ ...stored, maxPlayers: 30, battleye: false, crossplay: false });
      const created = JSON.parse((await adapterOn('linux').createColumns({ game: 'asa', name: 'Dino' }, [])).gameSettings ?? '') as Record<string, unknown>;
      expect(created['crossplay']).toBe(true);
      await expect(adapterOn('linux').createColumns({ game: 'asa', name: 'Dino', crossplay: false }, [])).rejects.toThrow();
    });
  });

  it('parses the Steam query answer', () => {
    const packet = Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0xff, 0x49, 0x11]), Buffer.from('My Server\0Map\0valheim\0Valheim\0', 'utf8'), Buffer.from([0x00, 0x00, 3, 10])]);
    expect(parseInfo(packet)).toEqual({ name: 'My Server', map: 'Map', players: 3, maxPlayers: 10 });
    expect(parseInfo(Buffer.from([1, 2, 3]))).toBeNull();
  });
});

describe.runIf(process.platform === 'linux')('servers of the newer games', () => {
  let t: TestDb;
  let app: FastifyInstance;
  let terrariaZip: Buffer;
  const requested: string[] = [];
  let thunderstore: FakeThunderstore;

  beforeEach(async () => {
    t = await createTestDb();
    const steamScript = path.join(t.dir, 'steamcmd.sh');
    await writeFile(steamScript, `#!/bin/bash\nexec "${process.execPath}" "${path.join(HERE, 'fake-steamcmd.mjs')}" "$@"\n`);
    const zipFile = path.join(t.dir, 'terraria.zip');
    const now = Date.now();
    const sources: TarSource[] = [
      { kind: 'dir', name: '1458', mtimeMs: now, mode: 0o755 },
      { kind: 'dir', name: '1458/Linux', mtimeMs: now, mode: 0o755 },
      { kind: 'bytes', name: '1458/Linux/TerrariaServer.bin.x86_64', data: Buffer.from(`#!/bin/bash\nexec "${process.execPath}" "${path.join(HERE, 'fake-terraria.mjs')}" "$@"\n`), mtimeMs: now, mode: 0o755 },
      { kind: 'dir', name: '1458/Windows', mtimeMs: now, mode: 0o755 },
      { kind: 'bytes', name: '1458/Windows/TerrariaServer.exe', data: Buffer.from('MZ'), mtimeMs: now, mode: 0o644 },
    ];
    await writeZip(zipFile, sources);
    terrariaZip = await readFile(zipFile);
    requested.length = 0;
    thunderstore = new FakeThunderstore();
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      requested.push(url);
      if (url === TERRARIA_LIST_URL) return new Response(JSON.stringify(['terraria-server-1458.zip', 'terraria-server-1458.zip']));
      if (url === terrariaDownloadUrl('terraria-server-1458.zip')) return new Response(terrariaZip, { headers: { 'content-length': String(terrariaZip.length) } });
      return new Response('not found', { status: 404 });
    }) as typeof fetch;
    app = buildApp({
      db: t.db,
      config: testConfig(t.dir),
      modrinth: new FakeModrinth().api(),
      javaStandardRoots: [],
      portProbe: async () => 'free',
      udpProbe: async () => true,
      readinessIntervalMs: 50,
      fetch: fakeFetch,
      valheimPlayers: async () => 1,
      thunderstoreApi: thunderstore.api,
      thunderstoreFetch: thunderstore.fetch,
      steamCmd: new SteamCmd({ dir: path.join(t.dir, 'steamcmd'), runner: createInstallerRunner(realSpawner), configuredPath: steamScript }),
      saveTimings: { saveOffMs: 2000, flushMs: 2000, saveOnMs: 2000, quietMs: 300, quietMaxMs: 1500, pollMs: 50, stopWaitMs: 10_000 },
    });
    await app.ready();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await app.close();
    await t.cleanup();
  });

  type ServerBody = { id: string; port: number; gameSettings: string; installState: string; status: { state: string; exitCode: number | null; players: string[]; playerCount: number | null } };
  const call = async <T = Record<string, unknown>>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: unknown) => {
    const res = await app.inject({ method, url, ...(body === undefined ? {} : { payload: body as object }) });
    return { status: res.statusCode, body: res.json<T>() };
  };
  const server = async (id: string): Promise<ServerBody> => (await call<{ server: ServerBody }>('GET', `/api/servers/${id}`)).body.server;
  const create = async (body: Record<string, unknown>): Promise<ServerBody> => {
    const created = await call<{ server: ServerBody }>('POST', '/api/servers', body);
    if (created.status !== 201) throw new Error(JSON.stringify(created.body));
    const id = created.body.server.id;
    await waitFor(async () => (await server(id)).installState === 'installed' || undefined, 15_000).catch(async () => {
      throw new Error(`install: ${await readFile(path.join(t.dir, 'servers', id, 'install.log'), 'utf8').catch(() => '')}`);
    });
    return server(id);
  };
  const runOnce = async (id: string, check: (online: ServerBody) => Promise<void>): Promise<void> => {
    const started = await call('POST', `/api/servers/${id}/start`);
    if (started.status !== 200) throw new Error(JSON.stringify(started.body));
    await waitFor(async () => (await server(id)).status.state === 'online' || undefined, 10_000).catch(async () => {
      const lines = (await call<{ lines: Array<{ text: string }> }>('GET', `/api/servers/${id}/console/history`)).body.lines.map((line) => line.text);
      throw new Error(`not online: ${JSON.stringify((await server(id)).status)} ${lines.join(' | ')}`);
    });
    await check(await server(id));
    await call('POST', `/api/servers/${id}/stop`);
    await waitFor(async () => (await server(id)).status.state === 'offline' || undefined, 10_000);
  };
  const dir = (id: string, ...parts: string[]): string => path.join(t.dir, 'servers', id, ...parts);

  it('Valheim: a backup of a running server restarts it only when allowed, and a scheduled one waits for the players', async () => {
    const created = await create({ game: 'valheim', name: 'Midgard', world: 'Yggdrasil', password: 'odin-rules' });
    const id = created.id;
    type Row = { id: string; status: string; kind: string; error: string | null };
    const backups = async () => (await call<{ backups: Row[]; whileRunning: string }>('GET', `/api/servers/${id}/backups`)).body;
    const online = async () => {
      await waitFor(async () => (await server(id)).status.state === 'online' || undefined, 10_000);
    };
    expect((await call('POST', `/api/servers/${id}/start`)).status).toBe(200);
    await online();
    expect((await backups()).whileRunning).toBe('restart');

    // without the permission the running server is left alone
    expect((await call('POST', `/api/servers/${id}/backups`, {})).body).toMatchObject({ error: { code: 'BACKUP_NEEDS_STOP' } });
    expect((await server(id)).status.state).toBe('online');

    // with it: stop (SIGINT saves the world), back up, start again
    const made = await call<{ backup: { id: string } }>('POST', `/api/servers/${id}/backups`, { restart: true });
    expect(made.status).toBe(202);
    await waitFor(async () => (await backups()).backups.find((row) => row.id === made.body.backup.id)?.status === 'ok' || undefined, 15_000);
    await online();
    const history = (await call<{ lines: Array<{ text: string }> }>('GET', `/api/servers/${id}/console/history`)).body.lines.map((line) => line.text);
    expect(history.some((line) => line.includes('Stopping the server for the backup'))).toBe(true);
    expect(history.some((line) => line.includes('Starting the server again after the backup'))).toBe(true);

    // a scheduled backup waits while players are online, at most three hours past its time, then restarts the server
    expect((await call('PATCH', `/api/servers/${id}/backups/schedule`, { mode: 'hours', intervalHours: 1 })).status).toBe(200);
    const since = Date.now();
    await waitFor(async () => ((await server(id)).status.playerCount ?? (await server(id)).status.players.length) > 0 || undefined, 10_000);
    expect(await app.services.backups.runDue(since + 2 * 3_600_000)).toBe(0);
    expect((await backups()).backups.filter((row) => row.kind === 'auto')).toEqual([]);
    expect(await app.services.backups.runDue(since + 5 * 3_600_000)).toBe(1);
    expect((await backups()).backups.find((row) => row.kind === 'auto')?.status).toBe('ok');
    await online();
    await call('POST', `/api/servers/${id}/stop`);
    await waitFor(async () => (await server(id)).status.state === 'offline' || undefined, 10_000);
  }, 60_000);

  it('Valheim: start line, password hidden, SIGINT saves the world, settings change while stopped', async () => {
    const created = await create({ game: 'valheim', name: 'Midgard', world: 'Yggdrasil', password: 'odin-rules' });
    expect(created.port).toBe(2456);
    expect(JSON.parse(created.gameSettings)).toMatchObject({ world: 'Yggdrasil', queryPort: 2457, public: false });
    expect((await call('POST', '/api/servers', { game: 'valheim', name: 'Asgard', password: 'Asgard' })).body).toMatchObject({ error: { code: 'PASSWORD_INVALID' } });
    await runOnce(created.id, async (online) => {
      expect(online.status.playerCount).toBe(1);
      const history = (await call<{ lines: Array<{ text: string }> }>('GET', `/api/servers/${created.id}/console/history`)).body.lines.map((line) => line.text);
      expect(history.some((line) => line.includes('odin-rules'))).toBe(false);
      // Valheim has no command for a message to the players: nothing is sent
      await app.services.manager.tellPlayers(created.id, 'Back soon');
      expect(app.services.manager.history(created.id).some((line) => line.stream === 'input')).toBe(false);
    });
    const launched = JSON.parse(await readFile(dir(created.id, 'server', 'fake-valheim-args.json'), 'utf8')) as { args: string[]; env: { SteamAppId: string; LD_LIBRARY_PATH: string } };
    expect(launched.args).toEqual(['-nographics', '-batchmode', '-name', 'Midgard', '-port', '2456', '-world', 'Yggdrasil', '-password', 'odin-rules', '-public', '0', '-savedir', dir(created.id, 'data')]);
    expect(launched.env.SteamAppId).toBe('892970');
    expect(launched.env.LD_LIBRARY_PATH.startsWith(dir(created.id, 'server', 'linux64'))).toBe(true);
    expect(await readFile(dir(created.id, 'data', 'worlds_local', 'Yggdrasil.db'), 'utf8')).toBe('world');

    const changed = await call<{ server: ServerBody }>('PATCH', `/api/servers/${created.id}/game-settings`, { world: 'Niflheim', public: true });
    expect(JSON.parse(changed.body.server.gameSettings)).toMatchObject({ world: 'Niflheim', public: true, password: 'odin-rules' });
    expect((await call('PATCH', `/api/servers/${created.id}/game-settings`, { queryPort: 1 })).status).toBe(400);
    expect((await call('POST', `/api/servers/${created.id}/backups`, { includeConfig: true })).status).toBe(202);
    await waitFor(async () => (await call<{ backups: Array<{ status: string }> }>('GET', `/api/servers/${created.id}/backups`)).body.backups[0]?.status === 'ok' || undefined, 10_000);
  }, 60_000);

  it('Valheim: Thunderstore mods with BepInEx, dependencies, a modpack and the start through Doorstop', async () => {
    thunderstore.addBepInEx();
    thunderstore.add({ namespace: 'ValheimModding', name: 'Jotunn', version: '2.30.2', dependencies: ['denikson-BepInExPack_Valheim-5.4.2300'], files: [{ name: 'plugins/Jotunn.dll', content: 'jotunn' }] });
    thunderstore.add({
      namespace: 'RandyKnapp',
      name: 'EpicLoot',
      version: '0.16.0',
      categories: ['server-side', 'client-side'],
      dependencies: ['ValheimModding-Jotunn-2.30.0', 'denikson-BepInExPack_Valheim-5.4.2360'],
      files: [
        { name: 'plugins/EpicLoot.dll', content: 'epic' },
        { name: 'plugins/Assets/loot.json', content: '{}' },
        { name: 'config/randyknapp.mods.epicloot.cfg', content: 'from the package' },
        { name: 'Translations/German.json', content: '{}' },
      ],
    });
    thunderstore.add({ namespace: 'Someone', name: 'Pack', version: '1.0.0', dependencies: ['RandyKnapp-EpicLoot-0.16.0'], files: [] });
    thunderstore.add({ namespace: 'Bad', name: 'Liar', version: '1.0.0', manifestName: 'SomethingElse', files: [{ name: 'plugins/x.dll', content: 'x' }] });

    const created = await create({ game: 'valheim', name: 'Midgard', password: 'odin-rules' });
    const root = (...parts: string[]): string => dir(created.id, 'server', ...parts);
    const search = await call<{ hits: Array<{ fullName: string; serverSide: boolean; icon: string | null; installed: boolean }> }>('GET', `/api/servers/${created.id}/thunderstore/search?query=epic`);
    expect(search.body.hits).toEqual([expect.objectContaining({ fullName: 'RandyKnapp-EpicLoot', serverSide: true, installed: false, icon: expect.stringContaining('gcdn.thunderstore.io') })]);

    // a user config that exists already survives the installation
    await mkdir(root('BepInEx', 'config'), { recursive: true });
    await writeFile(root('BepInEx', 'config', 'randyknapp.mods.epicloot.cfg'), 'edited by hand');

    const installed = await call<{ installed: Array<{ fullName: string; version: string; dependency: boolean }> }>('POST', `/api/servers/${created.id}/thunderstore/mods`, { fullName: 'RandyKnapp-EpicLoot' });
    expect(installed.status).toBe(201);
    expect(installed.body.installed.map((mod) => [mod.fullName, mod.dependency]).sort()).toEqual([
      ['RandyKnapp-EpicLoot', false],
      ['ValheimModding-Jotunn', true],
      ['denikson-BepInExPack_Valheim', true],
    ]);
    expect(await readFile(root('BepInEx', 'core', 'BepInEx.Preloader.dll'), 'utf8')).toBe('preloader 5.4.2360');
    expect(await readFile(root('winhttp.dll'), 'utf8')).toBe('dll');
    expect(await readFile(root('BepInEx', 'plugins', 'RandyKnapp-EpicLoot', 'EpicLoot.dll'), 'utf8')).toBe('epic');
    expect(await readFile(root('BepInEx', 'plugins', 'RandyKnapp-EpicLoot', 'Assets', 'loot.json'), 'utf8')).toBe('{}');
    expect(await readFile(root('BepInEx', 'plugins', 'RandyKnapp-EpicLoot', 'Translations', 'German.json'), 'utf8')).toBe('{}');
    expect(await readFile(root('BepInEx', 'plugins', 'ValheimModding-Jotunn', 'Jotunn.dll'), 'utf8')).toBe('jotunn');
    expect(await readFile(root('BepInEx', 'config', 'randyknapp.mods.epicloot.cfg'), 'utf8')).toBe('edited by hand');
    expect(await readFile(root('BepInEx', 'config', 'BepInEx.cfg'), 'utf8')).toBe('pack config');

    const view = await call<{ bepinex: boolean; mods: Array<{ fullName: string }> }>('GET', `/api/servers/${created.id}/thunderstore/mods`);
    expect(view.body.bepinex).toBe(true);
    expect((await call('POST', `/api/servers/${created.id}/thunderstore/mods`, { fullName: 'RandyKnapp-EpicLoot' })).body).toMatchObject({ error: { code: 'MOD_ALREADY_INSTALLED' } });
    expect((await call('POST', `/api/servers/${created.id}/thunderstore/mods`, { fullName: 'Bad-Liar' })).body).toMatchObject({ error: { code: 'DOWNLOAD_INVALID_FILE' } });
    expect((await call('POST', `/api/servers/${created.id}/thunderstore/mods`, { fullName: '../evil' })).status).toBe(422);
    // a modpack only brings dependencies; the ones in place are kept
    const pack = await call<{ installed: Array<{ fullName: string }> }>('POST', `/api/servers/${created.id}/thunderstore/mods`, { fullName: 'Someone-Pack' });
    expect(pack.body.installed.map((mod) => mod.fullName)).toEqual(['Someone-Pack']);

    await runOnce(created.id, async () => {
      const history = (await call<{ lines: Array<{ text: string }> }>('GET', `/api/servers/${created.id}/console/history`)).body.lines.map((line) => line.text);
      expect(history.some((line) => line.includes('BepInEx is installed'))).toBe(true);
    });
    const launched = JSON.parse(await readFile(root('fake-valheim-args.json'), 'utf8')) as { env: Record<string, string> };
    expect(launched.env).toMatchObject({ DOORSTOP_ENABLED: '1', DOORSTOP_TARGET_ASSEMBLY: root('BepInEx', 'core', 'BepInEx.Preloader.dll') });
    expect(launched.env['LD_PRELOAD']?.startsWith(root('doorstop_libs', 'libdoorstop_x64.so'))).toBe(true);
    expect(launched.env['LD_LIBRARY_PATH']?.startsWith(`${root('doorstop_libs')}:${root('linux64')}`)).toBe(true);

    expect((await call('DELETE', `/api/servers/${created.id}/thunderstore/mods/ValheimModding-Jotunn`)).body).toMatchObject({ error: { code: 'MOD_REQUIRED_BY_OTHERS' } });
    expect((await call('DELETE', `/api/servers/${created.id}/thunderstore/mods/Someone-Pack`)).status).toBe(200);
    expect((await call('DELETE', `/api/servers/${created.id}/thunderstore/mods/RandyKnapp-EpicLoot`)).status).toBe(200);
    expect(await readdir(root('BepInEx', 'plugins'))).not.toContain('RandyKnapp-EpicLoot');
    // configs stay for a later reinstall
    expect(await readFile(root('BepInEx', 'config', 'randyknapp.mods.epicloot.cfg'), 'utf8')).toBe('edited by hand');
  }, 60_000);

  it('7 Days to Die: config from the template, telnet for players, commands and the clean stop', async () => {
    const created = await create({ game: 'sevendays', name: 'Horde Night', password: 'zombies' });
    const settings = JSON.parse(created.gameSettings) as { telnetPort: number; telnetPassword: string; extraPorts: number[] };
    expect(created.port).toBe(26900);
    expect(settings.extraPorts).toEqual([26901, 26902]);
    expect(settings.telnetPort).toBe(8081);
    await runOnce(created.id, async (online) => {
      await waitFor(async () => ((await server(created.id)).status.players.length > 0 ? true : undefined), 5000);
      expect((await server(created.id)).status.players).toEqual(['Bob']);
      expect((await call<{ sent: string }>('POST', `/api/servers/${created.id}/game-players/kick`, { name: 'Bob' })).body).toMatchObject({ sent: 'kick "Bob"' });
      expect(online.status.state).toBe('online');
    });
    const xml = await readFile(dir(created.id, 'data', 'serverconfig.xml'), 'utf8');
    expect(xml).toContain('<property name="ServerName" value="Horde Night"/>');
    expect(xml).toContain('<property name="DayNightLength" value="60"/>');
    expect(xml).toContain(`<property name="UserDataFolder" value="${dir(created.id, 'data')}"/>`);
    expect(xml).toContain('<property name="TelnetEnabled" value="true"/>');
    expect(await readFile(dir(created.id, 'data', 'Saves', 'Navezgane', 'MyGame', 'main.ttw'), 'utf8')).toBe('world');
    const launched = JSON.parse(await readFile(dir(created.id, 'server', 'fake-sevendays-args.json'), 'utf8')) as { args: string[] };
    expect(launched.args).toContain('-logfile');
    // a second server takes the next free block
    expect((await create({ game: 'sevendays', name: 'Second' })).port).toBe(26903);
  }, 60_000);

  it('Palworld: settings from the template, REST API for readiness, players, kick and the clean stop', async () => {
    const created = await create({ game: 'palworld', name: 'Pal Park', maxPlayers: 8 });
    const settings = JSON.parse(created.gameSettings) as { restPort: number; queryPort: number; adminPassword: string };
    expect([created.port, settings.queryPort, settings.restPort]).toEqual([8211, 27015, 8212]);
    await runOnce(created.id, async () => {
      await waitFor(async () => ((await server(created.id)).status.players.length > 0 ? true : undefined), 5000);
      expect((await server(created.id)).status.players).toEqual(['Pal Fan']);
      expect((await call('POST', `/api/servers/${created.id}/game-players/kick`, { name: 'Pal Fan' })).status).toBeLessThan(300);
      expect(JSON.parse(await readFile(dir(created.id, 'server', 'fake-palworld-kick.json'), 'utf8'))).toMatchObject({ userid: 'steam_42' });
      expect((await call('POST', `/api/servers/${created.id}/command`, { command: 'broadcast Hello pals' })).status).toBeLessThan(300);
    });
    const ini = await readFile(dir(created.id, 'server', 'Pal', 'Saved', 'Config', 'LinuxServer', 'PalWorldSettings.ini'), 'utf8');
    expect(ini).toContain('ServerName="Pal Park"');
    expect(ini).toContain('RESTAPIEnabled=True');
    expect(ini).toContain('ServerPlayerMaxNum=8');
    expect(ini).toContain('DayTimeSpeedRate=1.000000');
    expect(await readFile(dir(created.id, 'server', 'Pal', 'Saved', 'SaveGames', '0', '0123456789ABCDEF0123456789ABCDEF', 'Level.sav'), 'utf8')).toBe('world');
    expect(JSON.parse(await readFile(dir(created.id, 'server', 'fake-palworld-args.json'), 'utf8'))).toEqual(['-port=8211', '-queryport=27015', '-players=8', '-useperfthreads', '-NoAsyncLoadingThread', '-UseMultithreadForDS']);
  }, 60_000);

  it('ARK: Survival Ascended: Windows files from SteamCMD, RCON for readiness and players, mods as -mods=', async () => {
    const rconPort = await freePort();
    const created = await create({ game: 'asa', name: 'Dino Land', map: 'Ragnarok_WP', password: 'join!me' });
    expect(await readFile(dir(created.id, 'platform-type.txt'), 'utf8')).toBe('windows');
    // the fake RCON listens where the settings say; move it to a port free on this machine
    const settings = JSON.parse(created.gameSettings) as Record<string, unknown>;
    await call('PATCH', `/api/servers/${created.id}/game-settings`, { mods: ['928793', '900062'] });
    expect(settings['battleye']).toBe(false);
    expect(settings['crossplay']).toBe(true);
    expect(await call('PATCH', `/api/servers/${created.id}/game-settings`, { battleye: true })).toMatchObject({ status: 422, body: { error: { code: 'BATTLEYE_WINDOWS_ONLY' } } });
    const next = { ...settings, rconPort, mods: ['928793', '900062'] };
    await t.db.update(servers).set({ gameSettings: JSON.stringify(next) }).where(eq(servers.id, created.id));
    await runOnce(created.id, async () => {
      await waitFor(async () => ((await server(created.id)).status.players.length > 0 ? true : undefined), 5000);
      expect((await server(created.id)).status.players).toEqual(['Bob', 'Alice Smith']);
      expect((await call('POST', `/api/servers/${created.id}/game-players/kick`, { name: 'Alice Smith' })).body).toEqual({ sent: 'KickPlayer 76561198000000002' });
      await app.services.manager.tellPlayers(created.id, 'Back "soon"\n');
      expect(app.services.manager.history(created.id)).toContainEqual(expect.objectContaining({ stream: 'input', text: 'ServerChat Back soon' }));
    });
    const args = JSON.parse(await readFile(dir(created.id, 'server', 'ShooterGame', 'Binaries', 'Linux', 'fake-ark-args.json'), 'utf8')) as string[];
    expect(args[0]).toMatch(/^Ragnarok_WP\?listen\?SessionName=Dino Land\?Port=7777\?RCONEnabled=True\?RCONPort=\d+\?ServerPassword=join!me\?ServerAdminPassword=[\w-]+$/);
    expect(args.slice(1)).toEqual(['-WinLiveMaxPlayers=20', '-NoBattlEye', '-log', '-mods=928793,900062']);
  }, 60_000);

  // what V Rising needs on Linux: Proton, whose Wine is a script here
  const fakeProton = async (): Promise<void> => {
    // a Proton that is already in place, so nothing is downloaded from GitHub
    const protonDir = path.join(t.dir, 'data', 'runtimes', 'proton', 'GE-Proton10-1');
    await mkdir(protonDir, { recursive: true });
    await writeFile(path.join(protonDir, 'proton'), '', { mode: 0o755 });
    // the server runs through Proton's Wine; the fake creates the prefix and stands in for the game
    const bin = path.join(protonDir, 'files', 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(
      path.join(bin, 'wine'),
      [
        '#!/bin/bash',
        'case "$1" in',
        '  wineboot) mkdir -p "$WINEPREFIX"; : > "$WINEPREFIX/system.reg"; : > "$WINEPREFIX/user.reg"; echo boot >> "$WINEPREFIX/calls"; echo "$1 $WINEDLLOVERRIDES" >> "$WINEPREFIX/overrides"; exit 0;;',
        '  reg) echo "\\"Graphics\\"=\\"null\\"" >> "$WINEPREFIX/user.reg"; echo "reg $*" >> "$WINEPREFIX/calls"; echo "$1 $WINEDLLOVERRIDES" >> "$WINEPREFIX/overrides"; exit 0;;',
        'esac',
        `exec "${process.execPath}" "${path.join(HERE, 'fake-vrising.mjs')}" "$@"`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    // records only -k (end every process of the prefix); -w (wait) has nothing to wait for here
    await writeFile(path.join(bin, 'wineserver'), '#!/bin/bash\n[ "$1" = -k ] && echo "wineserver -k" >> "$WINEPREFIX/calls"\nexit 0\n', { mode: 0o755 });
    // SteamCMD's Linux steamclient.so, which Proton's Steam bridge loads
    await mkdir(path.join(t.dir, 'linux64'), { recursive: true });
    await writeFile(path.join(t.dir, 'linux64', 'steamclient.so'), 'so');
    await writeFile(path.join(protonDir, 'version'), 'GE-Proton10-1');
  };

  it('V Rising: Thunderstore mods with their own BepInEx pack, loose DLLs, dependencies and the start with winhttp', async () => {
    vi.stubEnv('WINEDLLOVERRIDES', undefined);
    await fakeProton();
    thunderstore.addBepInEx();
    thunderstore.addVRisingBepInEx();
    const loader = 'BepInEx-BepInExPack_V_Rising';
    thunderstore.add({ namespace: 'deca', name: 'VampireCommandFramework', version: '0.10.4', categories: ['server', 'mods'], dependencies: [`${loader}-1.733.2`], files: [{ name: 'VampireCommandFramework.dll', content: 'vcf' }] });
    thunderstore.add({
      namespace: 'odjit',
      name: 'KindredCommands',
      version: '2.5.0',
      categories: ['server'],
      dependencies: [`${loader}-1.733.2`, 'deca-VampireCommandFramework-0.10.4'],
      files: [
        { name: 'KindredCommands.dll', content: 'kindred' },
        { name: 'NetTopologySuite.dll', content: 'nts' },
        { name: 'config/kindred.cfg', content: 'from the package' },
      ],
    });
    thunderstore.add({ namespace: 'Someone', name: 'KindredMap', version: '1.0.0', categories: ['client'], files: [{ name: 'plugins/map.dll', content: 'map' }] });
    thunderstore.add({ namespace: 'ValheimModding', name: 'Jotunn', version: '2.30.2', dependencies: ['denikson-BepInExPack_Valheim-5.4.2300'], files: [{ name: 'plugins/Jotunn.dll', content: 'jotunn' }] });

    const created = await create({ game: 'vrising', name: 'Castle' });
    const url = `/api/servers/${created.id}/thunderstore`;
    const root = (...parts: string[]): string => dir(created.id, 'server', ...parts);
    const settings = JSON.parse(created.gameSettings) as Record<string, unknown>;
    await t.db.update(servers).set({ gameSettings: JSON.stringify({ ...settings, rconPort: await freePort() }) }).where(eq(servers.id, created.id));
    const environment = async (): Promise<Record<string, string>> => (JSON.parse(await readFile(dir(created.id, 'data', 'fake-vrising-start.json'), 'utf8')) as { env: Record<string, string> }).env;
    const console = async (): Promise<string[]> => (await call<{ lines: Array<{ text: string }> }>('GET', `/api/servers/${created.id}/console/history`)).body.lines.map((line) => line.text);

    // without BepInEx nothing is overridden
    await runOnce(created.id, async () => expect((await console()).some((line) => line.includes('BepInEx'))).toBe(false));
    expect((await environment())['WINEDLLOVERRIDES']).toBeUndefined();

    const search = await call<{ hits: unknown[] }>('GET', `${url}/search?query=kindred`);
    expect(search.body.hits).toEqual([
      expect.objectContaining({ fullName: 'odjit-KindredCommands', serverSide: true, clientSide: false }),
      expect.objectContaining({ fullName: 'Someone-KindredMap', serverSide: false, clientSide: true }),
    ]);
    expect(thunderstore.searches.at(-1)?.community).toBe('v-rising');

    // a mod for Valheim brings the wrong BepInEx: nothing is installed
    for (const fullName of ['ValheimModding-Jotunn', 'denikson-BepInExPack_Valheim']) {
      expect((await call('POST', `${url}/mods`, { fullName })).body).toMatchObject({ error: { code: 'THUNDERSTORE_WRONG_LOADER', params: { name: 'denikson-BepInExPack_Valheim' } } });
    }
    expect((await call('GET', `${url}/mods`)).body).toEqual({ mods: [], bepinex: false });

    await mkdir(root('BepInEx', 'config'), { recursive: true });
    await writeFile(root('BepInEx', 'config', 'kindred.cfg'), 'edited by hand');
    await writeFile(root('BepInEx', 'config', 'BepInEx.cfg'), 'edited by hand');
    const installed = await call<{ installed: Array<{ fullName: string; dependency: boolean }> }>('POST', `${url}/mods`, { fullName: 'odjit-KindredCommands' });
    expect(installed.status, JSON.stringify(installed.body)).toBe(201);
    expect(installed.body.installed.map((mod) => [mod.fullName, mod.dependency]).sort()).toEqual([
      [loader, true],
      ['deca-VampireCommandFramework', true],
      ['odjit-KindredCommands', false],
    ]);
    expect(await readFile(root('BepInEx', 'core', 'BepInEx.Unity.IL2CPP.dll'), 'utf8')).toBe('il2cpp 1.733.2');
    for (const file of ['.doorstop_version', 'doorstop_config.ini', 'winhttp.dll', path.join('dotnet', 'coreclr.dll'), 'VRisingServer.exe']) expect((await readFile(root(file))).length, file).toBeGreaterThan(0);
    expect((await readdir(root('BepInEx', 'plugins', 'odjit-KindredCommands'))).sort()).toEqual(['KindredCommands.dll', 'NetTopologySuite.dll']);
    expect(await readFile(root('BepInEx', 'plugins', 'deca-VampireCommandFramework', 'VampireCommandFramework.dll'), 'utf8')).toBe('vcf');
    expect((await call<{ bepinex: boolean }>('GET', `${url}/mods`)).body.bepinex).toBe(true);

    await runOnce(created.id, async () => expect((await console()).some((line) => line.includes('BepInEx is installed') && line.includes('several minutes'))).toBe(true));
    expect((await environment())['WINEDLLOVERRIDES']).toBe('winhttp=n,b');
    // the commands that prepare the Windows environment run without it
    await rm(dir(created.id, 'proton-prefix'), { recursive: true });
    await runOnce(created.id, async () => undefined);
    expect(await readFile(dir(created.id, 'proton-prefix', 'pfx', 'overrides'), 'utf8')).toBe('wineboot \nreg \n');

    await writeFile(root('BepInEx', 'LogOutput.log'), '[Message: BepInEx] Chainloader started');
    expect((await call<{ files: Array<{ name: string }> }>('GET', `/api/servers/${created.id}/logs`)).body.files).toContainEqual(expect.objectContaining({ name: expect.stringContaining('LogOutput.log') }));

    // an update of the game keeps the mods and their list
    expect((await call('POST', `/api/servers/${created.id}/update`, { backup: false })).status).toBe(202);
    await app.services.install.idle();
    expect((await call<{ bepinex: boolean; mods: unknown[] }>('GET', `${url}/mods`)).body).toMatchObject({ bepinex: true, mods: [{}, {}, {}] });
    expect(await readFile(root('winhttp.dll'), 'utf8')).toBe('dll');

    // a copy of the server has the mods, but not the log
    const clone = await call<{ job: { cloneId: string } }>('POST', `/api/servers/${created.id}/clone`, { name: 'Copy', world: false });
    expect(clone.status, JSON.stringify(clone.body)).toBe(202);
    await app.services.clones.idle();
    const cloneId = clone.body.job.cloneId;
    expect((await call<{ mods: unknown[] }>('GET', `/api/servers/${cloneId}/thunderstore/mods`)).body).toMatchObject({ bepinex: true, mods: [{}, {}, {}] });
    expect(await readdir(dir(cloneId, 'server', 'BepInEx'))).not.toContain('LogOutput.log');

    // a newer loader comes with the next mod that asks for it; the settings stay
    thunderstore.addVRisingBepInEx('1.800.0');
    thunderstore.add({ namespace: 'zfolmt', name: 'Bloodcraft', version: '1.0.0', dependencies: [`${loader}-1.800.0`], files: [{ name: 'Bloodcraft.dll', content: 'blood' }] });
    expect((await call('POST', `${url}/mods`, { fullName: 'zfolmt-Bloodcraft' })).status).toBe(201);
    expect(await readFile(root('BepInEx', 'core', 'BepInEx.Unity.IL2CPP.dll'), 'utf8')).toBe('il2cpp 1.800.0');

    expect((await call('DELETE', `${url}/mods/${loader}`)).body).toMatchObject({ error: { code: 'MOD_REQUIRED_BY_OTHERS' } });
    for (const fullName of ['zfolmt-Bloodcraft', 'odjit-KindredCommands', 'deca-VampireCommandFramework', loader]) expect((await call('DELETE', `${url}/mods/${fullName}`)).status, fullName).toBe(200);
    expect(await readdir(root('BepInEx', 'plugins'))).toEqual([]);
    expect(await readdir(root())).not.toContain('winhttp.dll');
    expect((await call('GET', `${url}/mods`)).body).toEqual({ mods: [], bepinex: false });
    for (const name of ['kindred.cfg', 'BepInEx.cfg']) expect(await readFile(root('BepInEx', 'config', name), 'utf8')).toBe('edited by hand');
  }, 90_000);

  it('Thunderstore: a V Rising mod is refused on a Valheim server, and every mod on a game without it', async () => {
    thunderstore.addVRisingBepInEx();
    thunderstore.add({ namespace: 'zfolmt', name: 'Bloodcraft', version: '1.0.0', dependencies: ['BepInEx-BepInExPack_V_Rising-1.733.2'], files: [{ name: 'Bloodcraft.dll', content: 'blood' }] });
    const valheim = await create({ game: 'valheim', name: 'Midgard', password: 'odin-rules' });
    expect((await call('POST', `/api/servers/${valheim.id}/thunderstore/mods`, { fullName: 'zfolmt-Bloodcraft' })).body).toMatchObject({ error: { code: 'THUNDERSTORE_WRONG_LOADER' } });
    expect((await call('GET', `/api/servers/${valheim.id}/thunderstore/mods`)).body).toEqual({ mods: [], bepinex: false });
    const terraria = await create({ game: 'terraria', name: 'Land' });
    const refused = await call<{ error: { code: string; message: string } }>('GET', `/api/servers/${terraria.id}/thunderstore/mods`);
    expect(refused).toMatchObject({ status: 409, body: { error: { code: 'GAME_FEATURE_UNSUPPORTED' } } });
    expect(refused.body.error.message).not.toContain('Valheim');
  }, 60_000);

  it('V Rising: Windows files from SteamCMD, started through Proton with every setting, RCON for readiness', async () => {
    await fakeProton();

    const created = await create({ game: 'vrising', name: 'Castle Dracul', saveName: 'night1', mode: 'StandardPvE', difficulty: 'Difficulty_Brutal', password: 'blood123', public: true });
    expect(created.port).toBe(9876);
    const settings = JSON.parse(created.gameSettings) as Record<string, unknown>;
    expect(settings).toMatchObject({ saveName: 'night1', queryPort: 9877, rconPort: 9900, mode: 'StandardPvE' });
    expect(await readFile(dir(created.id, 'platform-type.txt'), 'utf8')).toBe('windows');
    // the custom game settings start as the defaults of the server
    expect(await readFile(dir(created.id, 'data', 'Settings', 'ServerGameSettings.json'), 'utf8')).toBe('{"GameModeType":"PvP"}');
    // a second server takes the next pair of ports and the next RCON port
    const second = await create({ game: 'vrising', name: 'Second' });
    expect([second.port, (JSON.parse(second.gameSettings) as { rconPort: number }).rconPort]).toEqual([9878, 9901]);

    const rconPort = await freePort();
    await t.db.update(servers).set({ gameSettings: JSON.stringify({ ...settings, rconPort }) }).where(eq(servers.id, created.id));
    await runOnce(created.id, async () => {
      const history = (await call<{ lines: Array<{ text: string }> }>('GET', `/api/servers/${created.id}/console/history`)).body.lines.map((line) => line.text);
      expect(history.some((line) => line.includes('blood123'))).toBe(false);
      expect((await call<{ lines: string[] }>('POST', `/api/servers/${created.id}/command`, { command: 'version' })).status).toBe(200);
    });
    const started = JSON.parse(await readFile(dir(created.id, 'data', 'fake-vrising-start.json'), 'utf8')) as { exe: string; args: string[]; env: Record<string, string> };
    expect(started.exe).toBe(dir(created.id, 'server', 'VRisingServer.exe'));
    expect(started.env['WINEPREFIX']).toBe(dir(created.id, 'proton-prefix', 'pfx'));
    expect(started.env['HOME']).toBe(dir(created.id, 'proton-home'));
    // the prefix was created once, with the null graphics driver, and the Steam bridge finds steamclient.so
    expect(await readFile(dir(created.id, 'proton-prefix', 'pfx', 'calls'), 'utf8')).toBe('boot\nreg reg add HKCU\\Software\\Wine\\Drivers /v Graphics /d null /f\n');
    expect(await readlink(dir(created.id, 'proton-home', '.steam', 'sdk64', 'steamclient.so'))).toBe(path.join(t.dir, 'linux64', 'steamclient.so'));
    expect(started.args).toEqual([
      '-persistentDataPath', dir(created.id, 'data'),
      '-logFile', dir(created.id, 'data', 'VRisingServer.log'),
      '-serverName', 'Castle Dracul',
      '-saveName', 'night1',
      '-gamePort', '9876',
      '-queryPort', '9877',
      '-maxUsers', '40',
      '-password', 'blood123',
      '-preset', 'StandardPvE',
      '-difficultyPreset', 'Difficulty_Brutal',
      '-listOnSteam', 'true',
      '-listOnEOS', 'true',
      '-rconEnabled', 'true',
      '-rconPort', String(rconPort),
      '-rconPassword', String(settings['rconPassword']),
    ]);
    // RCON shutdown: the fake writes its save, which the backup takes along
    expect(await readFile(dir(created.id, 'data', 'Saves', 'v4', 'night1', 'AutoSave_1', 'SaveGame.save'), 'utf8')).toBe('world');
    const changed = await call<{ server: ServerBody }>('PATCH', `/api/servers/${created.id}/game-settings`, { mode: 'custom', maxPlayers: 10 });
    expect(JSON.parse(changed.body.server.gameSettings)).toMatchObject({ mode: 'custom', maxPlayers: 10, password: 'blood123' });
    expect((await call('POST', `/api/servers/${created.id}/backups`, {})).status).toBe(202);
    await waitFor(async () => (await call<{ backups: Array<{ status: string }> }>('GET', `/api/servers/${created.id}/backups`)).body.backups[0]?.status === 'ok' || undefined, 10_000);
    // stopped while the world still loads: the shutdown waits until the game takes it, and the world is saved
    await rm(dir(created.id, 'data', 'Saves'), { recursive: true });
    expect((await call('POST', `/api/servers/${created.id}/start`)).status).toBe(200);
    // RCON answers already, and the server still counts as starting
    await waitFor(async () => (await rconCommand({ port: rconPort, password: String(settings['rconPassword']) }, 'version').catch(() => '')) !== '' || undefined, 5000);
    expect((await server(created.id)).status.state).toBe('starting');
    expect((await call('POST', `/api/servers/${created.id}/stop`)).status).toBe(200);
    await waitFor(async () => (await server(created.id)).status.state === 'offline' || undefined, 10_000);
    expect((await server(created.id)).status.exitCode).toBe(0);
    expect(await readFile(dir(created.id, 'data', 'Saves', 'v4', 'night1', 'AutoSave_1', 'SaveGame.save'), 'utf8')).toBe('world');
    // killed: start.exe is gone, and every other process of the prefix is ended with it
    expect((await call('POST', `/api/servers/${created.id}/start`)).status).toBe(200);
    await waitFor(async () => (await server(created.id)).status.state === 'online' || undefined, 10_000);
    expect((await call('POST', `/api/servers/${created.id}/kill`)).status).toBe(200);
    await waitFor(async () => (await server(created.id)).status.state === 'offline' || undefined, 10_000);
    expect(await readFile(dir(created.id, 'proton-prefix', 'pfx', 'calls'), 'utf8')).toMatch(/wineserver -k\n$/);
  }, 60_000);

  it('Terraria: newest server from terraria.org, config written on start, joins and leaves, "exit" saves', async () => {
    const created = await create({ game: 'terraria', name: 'Underground', world: 'Deep Caves', size: 1, maxPlayers: 4 });
    expect(requested).toEqual([TERRARIA_LIST_URL, terrariaDownloadUrl('terraria-server-1458.zip')]);
    expect(JSON.parse(created.gameSettings)).toMatchObject({ version: '1458', world: 'Deep Caves' });
    await runOnce(created.id, async () => {
      await waitFor(async () => ((await server(created.id)).status.state === 'online' ? true : undefined), 5000);
    });
    const config = JSON.parse(await readFile(dir(created.id, 'fake-terraria-config.json'), 'utf8')) as Record<string, string>;
    expect(config).toMatchObject({ world: dir(created.id, 'worlds', 'Deep Caves.wld'), autocreate: '1', maxplayers: '4', port: '7777' });
    expect(await readFile(dir(created.id, 'worlds', 'Deep Caves.wld'), 'utf8')).toBe('world');

    // a running server is backed up through "save"; a game that keeps writing during the copy fails after three tries
    type Row = { id: string; status: string; errorRef: { key: string } | null };
    const rows = async () => (await call<{ backups: Row[] }>('GET', `/api/servers/${created.id}/backups`)).body.backups;
    const settled = async (backupId: string): Promise<Row> =>
      waitFor(async () => {
        const row = (await rows()).find((entry) => entry.id === backupId);
        return row !== undefined && row.status !== 'running' ? row : undefined;
      }, 20_000);
    await call('POST', `/api/servers/${created.id}/start`);
    await waitFor(async () => (await server(created.id)).status.state === 'online' || undefined, 10_000);
    const quiet = await call<{ backup: { id: string } }>('POST', `/api/servers/${created.id}/backups`, {});
    expect((await settled(quiet.body.backup.id)).status).toBe('ok');
    expect(await readFile(dir(created.id, 'worlds', 'Deep Caves.wld'), 'utf8')).toBe('saved');
    await call('POST', `/api/servers/${created.id}/command`, { command: 'busy' });
    const noisy = await call<{ backup: { id: string } }>('POST', `/api/servers/${created.id}/backups`, {});
    expect(await settled(noisy.body.backup.id)).toMatchObject({ status: 'failed', errorRef: { key: 'BACKUP_WORLD_BUSY' } });
    expect((await server(created.id)).status.state).toBe('online');
    await call('POST', `/api/servers/${created.id}/stop`);
    await waitFor(async () => (await server(created.id)).status.state === 'offline' || undefined, 10_000);

    // Terraria and ARK: Survival Ascended both default to 7777: the second one moves on
    expect((await create({ game: 'asa', name: 'Next' })).port).toBe(7778);
  }, 60_000);

  it('Terraria: a planned restart warns the players in the game and restarts the running server', async () => {
    const created = await create({ game: 'terraria', name: 'Planned', world: 'Plan', size: 1, maxPlayers: 4 });
    expect((await call('PATCH', `/api/servers/${created.id}`, { restartSchedule: { times: ['25:00'], timeZone: 'UTC', warnMinutes: 5 } })).status).toBe(400);
    const patched = await call<{ server: { restartSchedule: unknown; nextRestartAt: string | null } }>('PATCH', `/api/servers/${created.id}`, {
      restartSchedule: { times: ['15:00', '03:00', '03:00'], timeZone: 'UTC', warnMinutes: 5 },
    });
    expect(patched.status).toBe(200);
    expect(patched.body.server.restartSchedule).toEqual({ times: ['03:00', '15:00'], timeZone: 'UTC', warnMinutes: 5 });
    expect(patched.body.server.nextRestartAt).not.toBeNull();

    await call('POST', `/api/servers/${created.id}/start`);
    await waitFor(async () => (await server(created.id)).status.state === 'online' || undefined, 10_000);
    const lines = async (): Promise<string[]> => (await call<{ lines: Array<{ text: string }> }>('GET', `/api/servers/${created.id}/console/history`)).body.lines.map((line) => line.text);
    const scheduler = app.services.restartScheduler;
    const at = (hour: number, minute: number, second = 0): number => Date.UTC(2026, 0, 1, hour, minute, second);
    // the first check only plans; a restart time that already passed is not caught up
    expect(await scheduler.tick(at(2, 50))).toBe(0);
    expect(await scheduler.tick(at(2, 54))).toBe(0);
    expect((await lines()).some((line) => line.includes('restarts in'))).toBe(false);
    expect(await scheduler.tick(at(2, 56))).toBe(0);
    await waitFor(async () => ((await lines()).some((line) => line === ': say The server restarts in 4 minutes.') ? true : undefined), 5000);
    expect(await lines()).toContain('Planned restart in 4 minutes.');
    // the same step is not repeated; the last minute is announced once more
    expect(await scheduler.tick(at(2, 57))).toBe(0);
    expect(await scheduler.tick(at(2, 59, 30))).toBe(0);
    await waitFor(async () => ((await lines()).some((line) => line === ': say The server restarts in 1 minute.') ? true : undefined), 5000);
    expect((await lines()).filter((line) => line.startsWith(': say ')).length).toBe(2);

    expect(await scheduler.tick(at(3, 0))).toBe(1);
    await waitFor(async () => ((await lines()).includes('Planned restart: the server restarts now.') ? true : undefined), 5000);
    await waitFor(async () => (await server(created.id)).status.state === 'online' || undefined, 10_000);
    // the next one is at 15:00, nothing happens before
    expect(await scheduler.tick(at(3, 1))).toBe(0);

    // switched off: nothing is planned any more
    const off = await call<{ server: { restartSchedule: unknown; nextRestartAt: string | null } }>('PATCH', `/api/servers/${created.id}`, { restartSchedule: null });
    expect(off.body.server).toMatchObject({ restartSchedule: null, nextRestartAt: null });
    expect(await scheduler.tick(at(15, 0))).toBe(0);
    await call('POST', `/api/servers/${created.id}/stop`);
    await waitFor(async () => (await server(created.id)).status.state === 'offline' || undefined, 10_000);
  }, 60_000);

  it('refuses bad renames and ASA "?" passwords, sanitises stored bad values at start, and keeps "$&" in passwords', async () => {
    // ASA: "?" refused in password on create and settings update, bad names refused on rename, stored bad values sanitised at start
    expect((await call('POST', '/api/servers', { game: 'asa', name: 'Dino', password: 'bad?pass' })).body).toMatchObject({ error: { code: 'VALUE_INVALID' } });
    const asa = await create({ game: 'asa', name: 'Dino', password: 'goodpass' });
    expect((await call('PATCH', `/api/servers/${asa.id}/game-settings`, { password: 'bad?pass' })).body).toMatchObject({ error: { code: 'VALUE_INVALID' } });
    expect((await call('PATCH', `/api/servers/${asa.id}`, { name: 'Bad?Name' })).body).toMatchObject({ error: { code: 'VALUE_INVALID' } });
    expect((await call('PATCH', `/api/servers/${asa.id}`, { name: 'Bad"Name' })).body).toMatchObject({ error: { code: 'VALUE_INVALID' } });
    expect((await call('PATCH', `/api/servers/${asa.id}`, { name: 'Bad\u0007Name' })).status).toBe(400);

    const asaRcon = await freePort();
    const asaSettings = JSON.parse(asa.gameSettings) as Record<string, unknown>;
    await t.db
      .update(servers)
      .set({
        name: 'Dino?Port=9999\n"\\',
        gameSettings: JSON.stringify({ ...asaSettings, rconPort: asaRcon, password: 'sec?ServerAdminPassword=evil\n"' }),
      })
      .where(eq(servers.id, asa.id));
    // updating unrelated fields without changing the name still works
    expect((await call('PATCH', `/api/servers/${asa.id}`, { autoStart: true })).status).toBe(200);
    await runOnce(asa.id, async () => undefined);
    const asaArgs = JSON.parse(await readFile(dir(asa.id, 'server', 'ShooterGame', 'Binaries', 'Linux', 'fake-ark-args.json'), 'utf8')) as string[];
    expect(asaArgs[0]).toBe(
      `TheIsland_WP?listen?SessionName=DinoPort=9999?Port=${asa.port}?RCONEnabled=True?RCONPort=${asaRcon}?ServerPassword=secServerAdminPassword=evil?ServerAdminPassword=${String(asaSettings['adminPassword'])}`,
    );

    // Valheim: rename refused when the new name contains the password or disallowed characters
    const valheim = await create({ game: 'valheim', name: 'Midgard', password: 'odin-rules' });
    expect((await call('PATCH', `/api/servers/${valheim.id}`, { name: 'My Odin-Rules Hall' })).body).toMatchObject({ error: { code: 'PASSWORD_INVALID' } });
    expect((await call('PATCH', `/api/servers/${valheim.id}`, { name: 'Bad"Name' })).body).toMatchObject({ error: { code: 'VALUE_INVALID' } });
    expect((await call('PATCH', `/api/servers/${valheim.id}`, { name: 'Valhalla' })).status).toBe(200);

    // Palworld: rename refused for quotes, stored bad name sanitised, "$&" password kept literally in PalWorldSettings.ini
    const special = "p$&a$'b$1";
    const pal = await create({ game: 'palworld', name: 'Pal Park', password: special });
    expect((await call('PATCH', `/api/servers/${pal.id}`, { name: 'Bad"Pal' })).body).toMatchObject({ error: { code: 'VALUE_INVALID' } });
    const palRest = await freePort();
    const palSettings = JSON.parse(pal.gameSettings) as Record<string, unknown>;
    await t.db
      .update(servers)
      .set({ name: 'Pal\n"Bad\\', gameSettings: JSON.stringify({ ...palSettings, restPort: palRest }) })
      .where(eq(servers.id, pal.id));
    await runOnce(pal.id, async () => undefined);
    const palIni = await readFile(dir(pal.id, 'server', 'Pal', 'Saved', 'Config', 'LinuxServer', 'PalWorldSettings.ini'), 'utf8');
    expect(palIni).toContain('ServerName="PalBad"');
    expect(palIni).toContain(`ServerPassword="${special}"`);

    // 7 Days to Die: rename refused for backslashes, stored bad name sanitised, "$&" password kept literally in serverconfig.xml
    const sd = await create({ game: 'sevendays', name: 'Horde', password: special });
    expect((await call('PATCH', `/api/servers/${sd.id}`, { name: 'Bad\\Horde' })).body).toMatchObject({ error: { code: 'VALUE_INVALID' } });
    const sdTelnet = await freePort();
    const sdSettings = JSON.parse(sd.gameSettings) as Record<string, unknown>;
    await t.db
      .update(servers)
      .set({ name: 'Horde\n\u0007Night', gameSettings: JSON.stringify({ ...sdSettings, telnetPort: sdTelnet }) })
      .where(eq(servers.id, sd.id));
    await runOnce(sd.id, async () => undefined);
    const sdXml = await readFile(dir(sd.id, 'data', 'serverconfig.xml'), 'utf8');
    expect(sdXml).toContain('<property name="ServerName" value="HordeNight"/>');
    expect(sdXml).toContain(`<property name="ServerPassword" value="p$&amp;a$'b$1"/>`);
  }, 90_000);
});
