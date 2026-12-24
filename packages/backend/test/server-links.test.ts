import { createHash } from 'node:crypto';
import { chmod, link, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NewServer, Server } from '../src/db/schema.js';
import { FicsitService, type FicsitApi } from '../src/games/satisfactory/ficsit.js';
import { arkCustomMods } from '../src/games/ark/custom-mods.js';
import { satisfactoryCustomMods } from '../src/games/satisfactory/custom-mods.js';
import { localModIds, zomboidCustomMods } from '../src/games/zomboid/custom-mods.js';
import { sevenDaysCustomMods } from '../src/games/sevendays/custom-mods.js';
import { ArkAdapter } from '../src/games/ark/adapter.js';
import { assertLayoutInside } from '../src/backups/world.js';
import { SatisfactoryAdapter } from '../src/games/satisfactory/adapter.js';
import type { WorldImportContext } from '../src/games/types.js';
import { zomboidWorldImport } from '../src/games/zomboid/world-import.js';
import { PalworldAdapter, palworldCustomMods } from '../src/games/palworld/adapter.js';
import { SevenDaysAdapter } from '../src/games/sevendays/adapter.js';
import { TerrariaAdapter } from '../src/games/terraria/adapter.js';
import { ZomboidAdapter } from '../src/games/zomboid/adapter.js';
import { readIcon, writeIcon } from '../src/servers/icon.js';
import { readList, writeList } from '../src/players/store.js';
import { withdrawEulaFile, writeEulaFile } from '../src/process/eula.js';
import { loadProperties, saveProperties } from '../src/properties/store.js';
import { PropertiesDocument } from '../src/properties/parser.js';
import type { SteamCmd } from '../src/steam/steamcmd.js';
import { MANIFEST_FILE, MANIFEST_DIR, writeManifest, type ModpackManifest } from '../src/modpacks/manifest.js';
import { readLevelDat } from '../src/worldio/level-dat.js';
import { ServerEnv, scratchDir, waitFor } from './server-env.js';
import { levelDat } from './world-fixtures.js';

// A game server can write its own folder, links included. WorldFoundry runs outside of its sandbox and must neither
// show nor overwrite what such a link leads to.
const OUTSIDE = { statusCode: 409, code: 'SERVER_FILE_OUTSIDE' };
const SECRET = 'top secret = 1\n';

const GAMES = {
  ark: { map: 'TheIsland', maxPlayers: 10, peerPort: 7778, queryPort: 27015, rconPort: 27020, adminPassword: 'admin-password' },
  zomboid: { profile: 'servertest', branch: 'public', udpPort: 16262, adminPassword: 'admin-password' },
  palworld: { maxPlayers: 8, password: '', adminPassword: 'admin-password', public: false, queryPort: 27016, restPort: 8212 },
  terraria: { world: 'World', size: 1, difficulty: 0, maxPlayers: 8, password: '', version: '' },
  sevendays: { maxPlayers: 8, password: '', world: 'Navezgane', seed: 'seed', worldSize: 6144, gameName: 'Game', telnetPort: 8081, telnetPassword: 'telnet-password', extraPorts: [] },
  valheim: {},
  satisfactory: { branch: 'public', reliablePort: 8888 },
} as const;

describe.skipIf(process.platform === 'win32')('links planted in a server folder', () => {
  let env: ServerEnv;
  let outside: string;
  beforeAll(async () => {
    env = await ServerEnv.create();
  });
  afterAll(async () => {
    await env.close();
  });
  beforeEach(async () => {
    outside = await scratchDir('wf-outside-');
    await writeFile(path.join(outside, 'secret.key'), SECRET);
  });

  const secret = (): string => path.join(outside, 'secret.key');
  const untouched = async (): Promise<void> => {
    expect(await readdir(outside)).toEqual(['secret.key']);
    expect(await readFile(secret(), 'utf8')).toBe(SECRET);
  };
  const plant = async (target: string, link: string): Promise<void> => {
    await mkdir(path.dirname(link), { recursive: true });
    await rm(link, { recursive: true, force: true });
    await symlink(target, link);
  };
  // each Project Zomboid server has a second port of its own
  let udpPort = 21_000;
  const add = (game: keyof typeof GAMES, extra: Partial<NewServer> = {}): Promise<Server> => env.addServer({ ...extra, game, gameSettings: JSON.stringify(game === 'zomboid' ? { ...GAMES.zomboid, udpPort: ++udpPort } : GAMES[game]) });
  const program = async (dir: string, ...names: string[]): Promise<void> => {
    await mkdir(path.join(dir, ...names.slice(0, -1)), { recursive: true });
    await writeFile(path.join(dir, ...names), 'program');
  };
  const expectRefused = (res: { status: number; body: unknown }): void => {
    expect(res).toMatchObject({ status: 409, body: { error: { code: 'SERVER_FILE_OUTSIDE' } } });
    expect(JSON.stringify(res.body)).not.toContain('top secret');
  };

  describe('settings files', () => {
    const ini = (server: Server): string => path.join(env.serverDir(server.id), 'data', 'Server', 'servertest.ini');
    const url = (server: Server): Promise<string> =>
      env.call<{ files: Array<{ key: string; path: string }> }>('GET', `/api/servers/${server.id}/config-files`).then((res) => {
        const file = res.body.files.find((entry) => entry.path.endsWith('servertest.ini'));
        return `/api/servers/${server.id}/config-files/${file?.key}`;
      });

    it('are neither shown nor written through a link to a file or a folder', async () => {
      for (const parent of [false, true]) {
        const server = await add('zomboid');
        if (parent) await plant(outside, path.dirname(ini(server)));
        else await plant(secret(), ini(server));
        const file = await url(server);
        expectRefused(await env.call('GET', file));
        expectRefused(await env.call('PUT', file, { text: 'PVP=true\n' }));
        await untouched();
      }
    });

    it('are written although the game prepared a link under the old temporary name', async () => {
      const server = await add('zomboid');
      await plant(secret(), `${ini(server)}.part`);
      const res = await env.call('PUT', await url(server), { text: 'PVP=true\n' });
      expect(res.status).toBe(200);
      expect(await readFile(ini(server), 'utf8')).toContain('PVP=true');
      await untouched();
    });

    it('stay readable and writable through a link inside the server folder', async () => {
      const server = await add('zomboid');
      const real = path.join(env.serverDir(server.id), 'shared.ini');
      await writeFile(real, 'PVP=true\n');
      await plant(real, ini(server));
      expect((await env.call('GET', await url(server))).body).toMatchObject({ text: 'PVP=true\n' });
      expect((await env.call('PUT', await url(server), { text: 'PVP=false\n' })).status).toBe(200);
      expect(await readFile(real, 'utf8')).toContain('PVP=false');
    });
  });

  it('settings files of mods are neither listed, shown nor written through a link', async () => {
    const server = await env.addServer({ loader: 'fabric' });
    const dir = env.serverDir(server.id);
    const base = `/api/servers/${server.id}/mod-configs`;
    await mkdir(path.join(dir, 'config'), { recursive: true });
    await writeFile(path.join(dir, 'config', 'good.toml'), 'a = 1\n');
    await writeFile(path.join(outside, 'secret.toml'), SECRET);
    await plant(path.join(outside, 'secret.toml'), path.join(dir, 'config', 'file.toml'));
    await plant(outside, path.join(dir, 'config', 'folder'));
    await plant(outside, path.join(dir, 'defaultconfigs'));
    const list = await env.call<{ files: Array<{ path: string }>; truncated: boolean }>('GET', base);
    expect([list.body.files.map((file) => file.path), list.body.truncated]).toEqual([['config/good.toml'], false]);
    const version = createHash('sha256').update(SECRET).digest('hex');
    for (const file of ['config/file.toml', 'config/folder/secret.toml', 'defaultconfigs/secret.toml']) {
      expectRefused(await env.call('GET', `${base}/file?path=${encodeURIComponent(file)}`));
      expectRefused(await env.call('PUT', `${base}/file`, { path: file, text: 'mine', version }));
    }
    expect(await readFile(path.join(outside, 'secret.toml'), 'utf8')).toBe(SECRET);
  });

  it('ARK: the list of mods is not read or saved through a link', async () => {
    const file = (server: Server): string => path.join(env.serverDir(server.id), 'server', 'ShooterGame', 'Saved', 'Config', 'LinuxServer', 'GameUserSettings.ini');
    const linked = await add('ark');
    await plant(outside, path.dirname(file(linked)));
    expectRefused(await env.call('PUT', `/api/servers/${linked.id}/ark-mods`, { mods: [] }));
    const final = await add('ark');
    await plant(secret(), file(final));
    expectRefused(await env.call('GET', `/api/servers/${final.id}/ark-mods`));
    expectRefused(await env.call('PUT', `/api/servers/${final.id}/ark-mods`, { mods: [] }));
    const part = await add('ark');
    await plant(secret(), `${file(part)}.part`);
    expect((await env.call('PUT', `/api/servers/${part.id}/ark-mods`, { mods: [] })).status).toBe(200);
    await untouched();
  });

  it('Project Zomboid: the Workshop lists are not read or saved through a link', async () => {
    const file = (server: Server): string => path.join(env.serverDir(server.id), 'data', 'Server', 'servertest.ini');
    const lists = { items: [], mods: ['x'], maps: [] };
    const linked = await add('zomboid');
    await plant(outside, path.dirname(file(linked)));
    expectRefused(await env.call('PUT', `/api/servers/${linked.id}/workshop`, lists));
    const final = await add('zomboid');
    await plant(secret(), file(final));
    expectRefused(await env.call('GET', `/api/servers/${final.id}/workshop`));
    expectRefused(await env.call('PUT', `/api/servers/${final.id}/workshop`, lists));
    const part = await add('zomboid');
    await plant(secret(), `${file(part)}.part`);
    expect((await env.call('PUT', `/api/servers/${part.id}/workshop`, lists)).status).toBe(200);
    expect(await readFile(file(part), 'utf8')).toContain('Mods=x');
    await untouched();
  });

  it('Satisfactory: the list of installed mods is not saved through a link', async () => {
    const server = await add('satisfactory');
    const mods = path.join(env.serverDir(server.id), 'server', 'FactoryGame', 'Mods');
    await mkdir(mods, { recursive: true });
    await writeFile(path.join(mods, '.worldfoundry-mods.json'), JSON.stringify({ format: 1, mods: [{ reference: 'ModA', name: 'A', version: '1.0.0', dependency: false, requires: {} }] }));
    await plant(secret(), path.join(mods, '.worldfoundry-mods.json.part'));
    const service = new FicsitService({ db: env.t.db, serversDir: env.config.serversDir, lock: env.services.lock, guard: env.services.manager, api: {} as FicsitApi });
    expect(await service.remove(server.id, 'ModA')).toEqual({ removed: 'ModA' });
    await untouched();
    await plant(secret(), path.join(mods, '.worldfoundry-mods.json'));
    await expect(service.list(server.id)).rejects.toMatchObject(OUTSIDE);
  });

  it('Minecraft: EULA, properties, player lists and icon', async () => {
    const dir = await scratchDir('wf-minecraft-');
    const icon = Buffer.alloc(64);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(icon);
    icon.write('IHDR', 12, 'ascii');
    icon.writeUInt32BE(64, 16);
    icon.writeUInt32BE(64, 20);
    for (const name of ['eula.txt', 'server.properties', 'whitelist.json', 'server-icon.png']) await plant(secret(), path.join(dir, name));
    await expect(writeEulaFile(dir, true)).rejects.toMatchObject(OUTSIDE);
    await expect(withdrawEulaFile(dir)).rejects.toMatchObject(OUTSIDE);
    await expect(loadProperties(dir)).rejects.toMatchObject(OUTSIDE);
    await expect(saveProperties(dir, PropertiesDocument.empty())).rejects.toMatchObject(OUTSIDE);
    await expect(readList(dir, 'whitelist')).rejects.toMatchObject(OUTSIDE);
    await expect(writeList(dir, 'whitelist', [])).rejects.toMatchObject(OUTSIDE);
    await expect(writeIcon(dir, icon)).rejects.toMatchObject(OUTSIDE);
    await writeFile(secret(), icon);
    expect(await readIcon(dir)).toBeNull();
    expect(await readFile(secret())).toEqual(icon);
  });

  it('Minecraft: the list of a modpack is not written through a prepared link', async () => {
    const dir = await scratchDir('wf-pack-');
    await plant(secret(), path.join(dir, MANIFEST_DIR, `${MANIFEST_FILE}.tmp`));
    await writeManifest(dir, { files: [], overrides: [] } as unknown as ModpackManifest);
    expect((await readdir(path.join(dir, MANIFEST_DIR))).filter((name) => name === MANIFEST_FILE)).toHaveLength(1);
    await untouched();
  });

  it('the log of an installation does not go through a link', async () => {
    const server = await env.addServer({ installState: 'failed' });
    const log = path.join(env.serverDir(server.id), 'install.log');
    await plant(secret(), log);
    await env.call('POST', `/api/servers/${server.id}/install`);
    await waitFor(async () => (await env.row(server.id))?.installState !== 'failed' || undefined, 5000, 'installation');
    await env.services.install.idle();
    await untouched();
    // the link is gone and the log is readable
    expect(await readFile(log, 'utf8')).toContain('=== Installation of');
    expect((await env.call('GET', `/api/servers/${server.id}/install-log`)).status).toBe(200);
  });

  it('the log of an installation does not go into a file with a second name elsewhere', async () => {
    const server = await env.addServer({ installState: 'failed' });
    const log = path.join(env.serverDir(server.id), 'install.log');
    await link(secret(), log);
    expect((await env.call('POST', `/api/servers/${server.id}/install`)).status).toBe(202);
    await env.services.install.idle();
    await untouched();
    expect(await readFile(log, 'utf8')).toContain('=== Installation of');
  });

  describe('the start of a game', () => {
    const steam = {} as SteamCmd;
    const cases: Array<{ name: string; game: keyof typeof GAMES; adapter: () => { planStart(server: Server, dir: string): Promise<unknown> }; program: string[]; file: string[] }> = [
      { name: 'Palworld', game: 'palworld', adapter: () => new PalworldAdapter({ steam, platform: 'linux' }), program: ['server', 'PalServer.sh'], file: ['server', 'Pal', 'Saved', 'Config', 'LinuxServer', 'PalWorldSettings.ini'] },
      { name: 'Terraria', game: 'terraria', adapter: () => new TerrariaAdapter({ tmpDir: outside, platform: 'linux' }), program: ['server', 'TerrariaServer.bin.x86_64'], file: ['serverconfig.txt'] },
      { name: '7 Days to Die', game: 'sevendays', adapter: () => new SevenDaysAdapter({ steam, platform: 'linux' }), program: ['server', '7DaysToDieServer.x86_64'], file: ['data', 'serverconfig.xml'] },
      { name: 'Project Zomboid', game: 'zomboid', adapter: () => new ZomboidAdapter({ steam, platform: 'linux' }), program: ['server', 'start-server.sh'], file: ['server', 'ProjectZomboid64.json'] },
    ];

    it.each(cases)('$name says that its settings lead outside and leaves the target alone', async ({ game, adapter, program: executable, file }) => {
      const server = await add(game);
      const dir = env.serverDir(server.id);
      await program(dir, ...executable);
      await plant(secret(), path.join(dir, ...file));
      await expect(adapter().planStart(server, dir)).rejects.toMatchObject(OUTSIDE);
      await untouched();
    });

    it('Palworld: a linked folder of the settings is refused too', async () => {
      const server = await add('palworld');
      const dir = env.serverDir(server.id);
      await program(dir, 'server', 'PalServer.sh');
      await plant(outside, path.join(dir, 'server', 'Pal', 'Saved', 'Config'));
      await expect(new PalworldAdapter({ steam, platform: 'linux' }).planStart(server, dir)).rejects.toMatchObject(OUTSIDE);
      await untouched();
    });

    it('Terraria: a folder of worlds on another disk keeps working', async () => {
      const server = await add('terraria');
      const dir = env.serverDir(server.id);
      await program(dir, 'server', 'TerrariaServer.bin.x86_64');
      await plant(outside, path.join(dir, 'worlds'));
      expect(await new TerrariaAdapter({ tmpDir: outside, platform: 'linux' }).planStart(server, dir)).toMatchObject({ kind: 'launch' });
    });
  });

  describe('the program of a game', () => {
    const steam = {} as SteamCmd;
    const programs: Array<{ name: string; game: keyof typeof GAMES; adapter: () => { planStart(server: Server, dir: string): Promise<unknown> }; file: string[] }> = [
      { name: 'Palworld', game: 'palworld', adapter: () => new PalworldAdapter({ steam, platform: 'linux' }), file: ['server', 'PalServer.sh'] },
      { name: 'ARK', game: 'ark', adapter: () => new ArkAdapter({ steam, platform: 'linux' }), file: ['server', 'ShooterGame', 'Binaries', 'Linux', 'ShooterGameServer'] },
      { name: 'Satisfactory', game: 'satisfactory', adapter: () => new SatisfactoryAdapter({ steam, platform: 'linux' }), file: ['server', 'Engine', 'Binaries', 'Linux', 'FactoryServer-Linux-Shipping'] },
      { name: 'Project Zomboid', game: 'zomboid', adapter: () => new ZomboidAdapter({ steam, platform: 'linux' }), file: ['server', 'start-server.sh'] },
    ];

    it.each(programs)('$name is not started through a link that leads outside', async ({ game, adapter, file }) => {
      const mode = (await stat(secret())).mode;
      const server = await add(game);
      const dir = env.serverDir(server.id);
      await plant(secret(), path.join(dir, ...file));
      await expect(adapter().planStart(server, dir)).rejects.toMatchObject(OUTSIDE);
      expect((await stat(secret())).mode).toBe(mode);
      await untouched();
    });

    it('is not made executable when the file has a second name elsewhere', async () => {
      const server = await add('palworld');
      const dir = env.serverDir(server.id);
      await mkdir(path.join(dir, 'server'), { recursive: true });
      const file = path.join(dir, 'server', 'PalServer.sh');
      await link(secret(), file);
      await chmod(secret(), 0o600);
      const adapter = new PalworldAdapter({ steam, platform: 'linux' });
      await expect(adapter.planStart(server, dir)).rejects.toMatchObject({ statusCode: 409, code: 'SERVER_FILE_IRREGULAR' });
      expect((await stat(secret())).mode & 0o777).toBe(0o600);
      // nothing has to change in a file that is executable already
      await chmod(secret(), 0o755);
      expect(await adapter.planStart(server, dir)).toMatchObject({ kind: 'launch' });
    });

    it('Minecraft: a server jar outside is not started', async () => {
      const server = await env.addServer();
      await plant(secret(), path.join(env.serverDir(server.id), 'server.jar'));
      await env.call('POST', `/api/servers/${server.id}/start`).then(expectRefused);
    });
  });

  it('Minecraft: the installer of a loader does not run where it would write through a link', async () => {
    const places = [['libraries'], ['libraries', 'net'], ['run.sh']];
    for (const [index, place] of places.entries()) {
      const { id } = await env.addServer({ loader: 'neoforge', installState: 'failed' });
      const target = index === 2 ? secret() : outside;
      await plant(target, path.join(env.serverDir(id), ...place));
      const runs = env.installer.runs.length;
      expect((await env.call('POST', `/api/servers/${id}/install`)).status).toBe(202);
      await env.services.install.idle();
      expect(await env.row(id)).toMatchObject({ installState: 'failed', installError: expect.stringContaining(`"${place.join('/')}" leads out`) as string });
      expect(env.installer.runs.length).toBe(runs);
      await untouched();
    }
    // folders the installer does not touch may lie on another disk
    const { id } = await env.addServer({ loader: 'neoforge', installState: 'failed' });
    await plant(outside, path.join(env.serverDir(id), 'world'));
    expect((await env.call('POST', `/api/servers/${id}/install`)).status).toBe(202);
    await env.services.install.idle();
    expect(await env.row(id)).toMatchObject({ installState: 'installed', installError: null });
    await untouched();
  });

  it('ARK: SteamCMD is not copied through a link', async () => {
    const server = await add('ark');
    const dir = env.serverDir(server.id);
    const steamDir = await scratchDir('wf-steamcmd-');
    await writeFile(path.join(steamDir, 'steamcmd.sh'), 'steamcmd');
    await program(dir, 'server', 'ShooterGame', 'Binaries', 'Linux', 'ShooterGameServer');
    const settings = path.join(dir, 'server', 'ShooterGame', 'Saved', 'Config', 'LinuxServer', 'GameUserSettings.ini');
    await mkdir(path.dirname(settings), { recursive: true });
    await writeFile(settings, '[ServerSettings]\nActiveMods=731604991\n');
    const adapter = new ArkAdapter({ steam: { directory: steamDir, prepare: async () => undefined } as unknown as SteamCmd, platform: 'linux' });
    const target = path.join(dir, 'server', 'Engine', 'Binaries', 'ThirdParty', 'SteamCMD', 'Linux');
    await plant(outside, target);
    await expect(adapter.planStart(server, dir)).rejects.toMatchObject(OUTSIDE);
    await untouched();
    // a dangling link in the place of the program itself is replaced and not followed
    await rm(target);
    await plant(path.join(outside, 'new.sh'), path.join(target, 'steamcmd.sh'));
    expect(await adapter.planStart(server, dir)).toMatchObject({ kind: 'launch' });
    expect(await readFile(path.join(target, 'steamcmd.sh'), 'utf8')).toBe('steamcmd');
    await untouched();
  });

  it('Valheim: an edited list of mods does not delete through a linked folder', async () => {
    const server = await add('valheim');
    const root = path.join(env.serverDir(server.id), 'server');
    await mkdir(path.join(root, 'BepInEx'), { recursive: true });
    await plant(outside, path.join(root, 'BepInEx', 'plugins'));
    const mod = { fullName: 'Author-Mod', name: 'Mod', version: '1.0.0', dependency: false, requires: {}, paths: ['BepInEx/plugins/secret.key'] };
    await writeFile(path.join(root, '.worldfoundry-thunderstore.json'), JSON.stringify({ format: 1, mods: [mod] }));
    expectRefused(await env.call('DELETE', `/api/servers/${server.id}/thunderstore/mods/Author-Mod`));
    await untouched();
  });

  it('Satisfactory: a mod in a linked folder is not deleted', async () => {
    const server = await add('satisfactory');
    const mods = path.join(env.serverDir(server.id), 'server', 'FactoryGame', 'Mods');
    await rm(secret());
    await mkdir(path.join(outside, 'ModA'));
    await writeFile(path.join(outside, '.worldfoundry-mods.json'), JSON.stringify({ format: 1, mods: [{ reference: 'ModA', name: 'A', version: '1.0.0', dependency: false, requires: {} }] }));
    await plant(outside, mods);
    expectRefused(await env.call('DELETE', `/api/servers/${server.id}/ficsit/mods/ModA`));
    expect((await readdir(outside)).sort()).toEqual(['.worldfoundry-mods.json', 'ModA']);
  });

  describe('the folder of the world', () => {
    const save = async (folder: string, text: string): Promise<void> => {
      await mkdir(path.join(folder, 'Saves'), { recursive: true });
      await writeFile(path.join(folder, 'Saves', 'map.bin'), text);
    };
    const finished = (server: Server): Promise<string> =>
      waitFor(async () => {
        const { backups } = (await env.call<{ backups: Array<{ id: string; status: string }> }>('GET', `/api/servers/${server.id}/backups`)).body;
        return backups[0] !== undefined && backups[0].status !== 'running' ? backups[0].id : undefined;
      });

    it('has its level.dat read through a link of the world folder, but not through one of the file itself', async () => {
      const world = await scratchDir('wf-world-');
      await writeFile(path.join(world, 'level.dat'), levelDat({ versionName: '1.21.1' }));
      const holder = await scratchDir('wf-holder-');
      await symlink(world, path.join(holder, 'world'));
      expect((await readLevelDat(path.join(holder, 'world'))).mcVersion).toBe('1.21.1');
      await mkdir(path.join(holder, 'other'));
      await symlink(path.join(world, 'level.dat'), path.join(holder, 'other', 'level.dat'));
      await expect(readLevelDat(path.join(holder, 'other'))).rejects.toMatchObject({ statusCode: 422, code: 'LEVEL_DAT_INVALID' });
    });

    it('is not backed up, exported or restored when it leads to another server', async () => {
      const server = await add('zomboid');
      const data = path.join(env.serverDir(server.id), 'data');
      await save(data, 'own');
      expect((await env.call('POST', `/api/servers/${server.id}/backups`, {})).status).toBeLessThan(300);
      const backup = await finished(server);
      await save(outside, 'other');
      await plant(outside, data);
      expectRefused(await env.call('POST', `/api/servers/${server.id}/backups`, {}));
      expectRefused(await env.call('POST', `/api/servers/${server.id}/exports`, { format: 'zip', includeConfig: false }));
      expectRefused(await env.call('POST', `/api/servers/${server.id}/backups/${backup}/restore`));
      expect(await readFile(path.join(outside, 'Saves', 'map.bin'), 'utf8')).toBe('other');
      expect((await readdir(outside)).sort()).toEqual(['Saves', 'secret.key']);
      // with a folder of its own again, the same backup is restored
      await rm(data);
      expect((await env.call('POST', `/api/servers/${server.id}/backups/${backup}/restore`)).status).toBe(200);
      expect(await readFile(path.join(data, 'Saves', 'map.bin'), 'utf8')).toBe('own');
    });

    it('shows a scheduled backup that was refused as failed', async () => {
      const server = await add('zomboid', { backupIntervalHours: 1, backupScheduleSince: new Date(0) });
      await save(outside, 'other');
      await plant(outside, path.join(env.serverDir(server.id), 'data'));
      expect(await env.services.backups.runDue()).toBe(0);
      const { backups } = (await env.call<{ backups: Array<{ status: string; error: string }> }>('GET', `/api/servers/${server.id}/backups`)).body;
      expect(backups).toHaveLength(1);
      expect(backups[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('leads out of the server folder') });
    });

    it.each([
      ['stopped', false],
      ['running', true],
    ])('Minecraft: shows it as well when server.properties itself leads outside (%s)', async (_state, running) => {
      const server = await env.addServer({ backupIntervalHours: 1, backupScheduleSince: new Date(0) });
      const dir = env.serverDir(server.id);
      await mkdir(path.join(dir, 'world'), { recursive: true });
      await writeFile(path.join(dir, 'world', 'level.dat'), 'level');
      if (running) {
        await env.call('POST', `/api/servers/${server.id}/start`);
        await env.waitState(server.id, 'online');
      }
      await plant(secret(), path.join(dir, 'server.properties'));
      expect(await env.services.backups.runDue()).toBe(0);
      const { backups } = (await env.call<{ backups: Array<{ status: string; error: string }> }>('GET', `/api/servers/${server.id}/backups`)).body;
      expect(backups).toHaveLength(1);
      expect(backups[0]).toMatchObject({ status: 'failed', kind: 'auto', levelName: 'world', error: expect.stringContaining('leads out of the server folder') });
    });

    it('may be reached through a linked folder of all servers, or lie outside where the game wants it', async () => {
      const linked = path.join(outside, 'servers');
      await symlink(env.config.serversDir, linked);
      const server = await add('zomboid');
      await save(path.join(env.serverDir(server.id), 'data'), 'own');
      const dir = path.join(linked, server.id);
      const steam = {} as SteamCmd;
      await expect(assertLayoutInside(await new ZomboidAdapter({ steam }).backupLayout(server, dir), dir)).resolves.toBeUndefined();
      const windows = await new SatisfactoryAdapter({ steam, platform: 'win32' }).backupLayout(await add('satisfactory'), dir);
      await expect(assertLayoutInside(windows, dir)).resolves.toBeUndefined();
      await expect(assertLayoutInside({ root: outside }, dir)).rejects.toMatchObject(OUTSIDE);
    });
  });

  it('Project Zomboid: an imported world with a path for a name is not renamed', async () => {
    const out = await scratchDir('wf-import-');
    const world = path.join(out, 'world');
    await mkdir(path.join(world, 'Saves', 'Multiplayer'), { recursive: true });
    await mkdir(path.join(out, 'victim'));
    const ctx = { layout: { levelName: 'servertest' } } as WorldImportContext;
    await expect(zomboidWorldImport.adopt?.(world, '../../../victim', ctx)).rejects.toMatchObject({ statusCode: 422, code: 'BACKUP_INVALID' });
    expect(await readdir(out)).toContain('victim');
  });

  it('uploaded mods are not placed or removed through a link', async () => {
    const server = await add('sevendays');
    const dir = env.serverDir(server.id);
    const staged = await scratchDir('wf-staged-');
    await mkdir(path.join(staged, 'secret.key'));
    await writeFile(path.join(staged, 'secret.key', 'ModInfo.xml'), '<xml><Name value="Mod"/></xml>');
    await writeFile(path.join(staged, 'mod.pak'), 'pak');
    await plant(outside, path.join(dir, 'server', 'Mods'));
    await plant(outside, path.join(dir, 'server', 'Pal', 'Content', 'Paks', '~mods'));
    await expect(sevenDaysCustomMods.install(server, dir, staged)).rejects.toMatchObject(OUTSIDE);
    await expect(sevenDaysCustomMods.remove(server, dir, 'secret.key')).rejects.toMatchObject(OUTSIDE);
    await expect(palworldCustomMods.install(server, dir, staged)).rejects.toMatchObject(OUTSIDE);
    await expect(palworldCustomMods.remove(server, dir, 'secret')).rejects.toMatchObject(OUTSIDE);
    await untouched();
  });

  it('uploaded mods of another server are not listed through a link', async () => {
    const server = await add('zomboid');
    const dir = env.serverDir(server.id);
    await mkdir(path.join(outside, 'Mod'));
    await writeFile(path.join(outside, 'Mod', '.worldfoundry-custom'), '');
    await writeFile(path.join(outside, 'Mod', 'mod.info'), 'id=other\n');
    await writeFile(path.join(outside, 'other.pak'), 'pak');
    for (const place of [['server', 'Mods'], ['server', 'Pal', 'Content', 'Paks', '~mods'], ['server', 'FactoryGame', 'Mods'], ['server', 'ShooterGame', 'Content', 'Mods'], ['data', 'mods']]) await plant(outside, path.join(dir, ...place));
    const lists = [sevenDaysCustomMods, palworldCustomMods, satisfactoryCustomMods, arkCustomMods(() => path.join(dir, 'GameUserSettings.ini')), zomboidCustomMods];
    for (const mods of lists) await expect(mods.list(server, dir)).rejects.toMatchObject(OUTSIDE);
    await expect(localModIds(dir)).rejects.toMatchObject(OUTSIDE);
    await expect(zomboidCustomMods.remove(server, dir, 'other')).rejects.toMatchObject(OUTSIDE);
  });

  describe('the mods of a Minecraft server', () => {
    const modded = async (): Promise<{ id: string; dir: string }> => {
      const { id } = await env.addServer({ loader: 'fabric' });
      return { id, dir: env.serverDir(id) };
    };

    it('are neither read nor changed in a linked folder', async () => {
      const { id, dir } = await modded();
      await rm(secret());
      await writeFile(path.join(outside, 'other.jar'), 'jar');
      await mkdir(path.join(dir, 'mods'));
      await writeFile(path.join(dir, 'mods', 'other.jar'), 'jar');
      await env.call('POST', `/api/servers/${id}/mods/scan`);
      const { mods } = (await env.call<{ mods: Array<{ id: string }> }>('GET', `/api/servers/${id}/mods`)).body;
      expect(mods).toHaveLength(1);
      await plant(outside, path.join(dir, 'mods'));
      expectRefused(await env.call('POST', `/api/servers/${id}/mods/scan`));
      await expect(env.services.mods.checkUpdates(id)).rejects.toMatchObject(OUTSIDE);
      await expect(env.services.mods.compatibility(id, '1.21.1')).rejects.toMatchObject(OUTSIDE);
      expectRefused(await env.call('DELETE', `/api/servers/${id}/mods/${mods[0]?.id}`));
      expect(await readdir(outside)).toEqual(['other.jar']);
    });

    it('have their old versions neither listed nor deleted in a linked folder', async () => {
      const { id, dir } = await modded();
      await plant(outside, path.join(dir, 'mods_backup'));
      await expect(env.services.mods.backups(id)).rejects.toMatchObject(OUTSIDE);
      await expect(env.services.mods.cleanBackups(id)).rejects.toMatchObject(OUTSIDE);
      await untouched();
    });

    it('are not packed into an export from a linked folder', async () => {
      const { id, dir } = await modded();
      await mkdir(path.join(dir, 'world'));
      await writeFile(path.join(dir, 'world', 'level.dat'), levelDat({ versionName: '1.21.1' }));
      await writeFile(path.join(outside, 'other.jar'), 'jar');
      await plant(outside, path.join(dir, 'mods'));
      for (const mods of ['jars', 'manifest']) expectRefused(await env.call('POST', `/api/servers/${id}/exports`, { format: 'zip', mods, includeConfig: false }));
      // the world alone has nothing to do with them
      expect((await env.call('POST', `/api/servers/${id}/exports`, { format: 'zip', mods: 'none', includeConfig: false })).status).toBeLessThan(300);
      await env.services.exports.idle();
    });

    it('are not looked for in a linked folder by an upload', async () => {
      const { id, dir } = await modded();
      await writeFile(path.join(outside, 'other.jar'), 'jar');
      await plant(outside, path.join(dir, 'mods'));
      const upload = env.services.customMods.upload(id, Readable.from([Buffer.from('PK\u0003\u0004')]), { contentLength: 4, fileName: 'other.jar' });
      await expect(upload).rejects.toMatchObject(OUTSIDE);
    });
  });
});
