import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ModConfigFile, ModConfigList, ModConfigText } from '../src/contract.js';
import { mods, type NewServer, type Server } from '../src/db/schema.js';
import { matchInstalled, MAX_MOD_CONFIGS, ModConfigsService } from '../src/games/mod-configs.js';
import { ServerEnv } from './server-env.js';

interface Failure {
  error: { code: string; message: string };
}

let env: ServerEnv;
beforeAll(async () => {
  env = await ServerEnv.create();
});
afterAll(async () => {
  await env.close();
});

const base = (server: Server): string => `/api/servers/${server.id}/mod-configs`;
const put = async (server: Server, file: string, content: string | Buffer = 'a=1\n'): Promise<void> => {
  const target = path.join(env.serverDir(server.id), file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
};
const list = async (server: Server): Promise<ModConfigList> => {
  const res = await env.call<ModConfigList>('GET', base(server));
  expect(res.status).toBe(200);
  return res.body;
};
const found = async (server: Server): Promise<Array<[string, string | null, string]>> => (await list(server)).files.map((file) => [file.path, file.mod, file.format]);
const read = (server: Server, file: string) => env.call<ModConfigText & Failure>('GET', `${base(server)}/file?path=${encodeURIComponent(file)}`);
const save = (server: Server, body: { path: string; text: string; version: string }) => env.call<ModConfigText & Failure>('PUT', `${base(server)}/file`, body);
const hash = (content: string | Buffer): string => createHash('sha256').update(content).digest('hex');
const addMod = (server: Server, name: string): Promise<unknown> =>
  env.t.db.insert(mods).values({ id: randomUUID(), serverId: server.id, source: 'manual', name, fileName: `${name}.jar`, sha512: randomUUID(), sizeBytes: 1, installedAt: new Date(), updatedAt: new Date() });

const TERRARIA = { world: 'World', size: 1, difficulty: 0, maxPlayers: 8, password: '', version: '' };
const game = (id: NewServer['game'], settings: object = {}): Promise<Server> => env.addServer({ game: id, gameSettings: JSON.stringify(settings) });

describe('where the games keep the settings of mods', () => {
  it('Minecraft with a mod loader: three folders, matched with the installed mods, upper folders first', async () => {
    for (const loader of ['fabric', 'forge', 'neoforge'] as const) {
      const server = await env.addServer({ loader });
      await put(server, 'server.properties', 'level-name=My World\n');
      await addMod(server, 'Create');
      await addMod(server, 'Just Enough Items');
      await put(server, 'config/create-common.toml');
      await put(server, 'config/old.cfg');
      await put(server, 'config/justenoughitems/client/deep.json5');
      await put(server, 'config/create-common.toml.bak');
      await put(server, 'config/icon.png');
      await put(server, 'config/.hidden.toml');
      await put(server, 'config/.git/x.toml');
      await put(server, 'defaultconfigs/create-server.toml');
      await put(server, 'My World/serverconfig/create-server.toml');
      await put(server, 'world/serverconfig/other-world.toml');
      expect(await found(server)).toEqual([
        ['config/create-common.toml', 'Create', 'toml'],
        ['config/old.cfg', null, 'forge'],
        ['defaultconfigs/create-server.toml', 'Create', 'toml'],
        ['My World/serverconfig/create-server.toml', 'Create', 'toml'],
        ['config/justenoughitems/client/deep.json5', 'Just Enough Items', 'json'],
      ]);
      const [first] = (await list(server)).files;
      const stats = await stat(path.join(env.serverDir(server.id), 'config/create-common.toml'));
      expect(first).toEqual({ path: 'config/create-common.toml', name: 'create-common.toml', mod: 'Create', format: 'toml', sizeBytes: 4, modifiedAt: stats.mtime.toISOString(), gameSections: [] } satisfies ModConfigFile);
    }
  });

  it('Minecraft: a world name that cannot be used does not break the list', async () => {
    const server = await env.addServer({ loader: 'forge' });
    await put(server, 'server.properties', 'level-name=../elsewhere\n');
    await put(server, 'config/a.toml');
    expect(await found(server)).toEqual([['config/a.toml', null, 'toml']]);
  });

  it('Paper: the folder names the plugin; Vanilla has none', async () => {
    const paper = await env.addServer({ loader: 'paper' });
    await put(paper, 'plugins/Essentials/config.yml');
    await put(paper, 'plugins/Essentials/userdata/a.yaml');
    await put(paper, 'plugins/loose.yml');
    await put(paper, 'config/paper-global.yml');
    await put(paper, 'defaultconfigs/x.toml');
    expect(await found(paper)).toEqual([
      ['config/paper-global.yml', null, 'yaml'],
      ['plugins/Essentials/config.yml', 'Essentials', 'yaml'],
      ['plugins/Essentials/userdata/a.yaml', 'Essentials', 'yaml'],
    ]);
    const vanilla = await env.addServer({ loader: 'vanilla' });
    await put(vanilla, 'config/a.toml');
    expect(await list(vanilla)).toEqual({ files: [], truncated: false });
    expect((await read(vanilla, 'config/a.toml')).status).toBe(404);
  });

  it('Valheim and V Rising: BepInEx names the plugin in the file', async () => {
    for (const id of ['valheim', 'vrising'] as const) {
      const server = await game(id);
      const config = 'server/BepInEx/config';
      await put(server, `${config}/BepInEx.cfg`, '[Caching]\n');
      await put(server, `${config}/com.author.fly.cfg`, '\ufeff## Settings file was created by plugin Fly v Walk v1.2.3\r\n## Plugin GUID: com.author.fly\r\n\r\n[General]\r\n');
      await put(server, `${config}/plain.cfg`, '[General]\n## Settings file was made by hand\n');
      // only the first lines are read
      await put(server, `${config}/late.cfg`, `${'#\n'.repeat(2000)}## Settings file was created by plugin Late v1.0.0\n`);
      await put(server, `${config}/Kindred/items.json`, '{}');
      expect(await found(server)).toEqual([
        [`${config}/BepInEx.cfg`, 'BepInEx', 'ini'],
        [`${config}/com.author.fly.cfg`, 'Fly v Walk', 'ini'],
        [`${config}/late.cfg`, null, 'ini'],
        [`${config}/plain.cfg`, null, 'ini'],
        [`${config}/Kindred/items.json`, null, 'json'],
      ]);
      expect((await read(server, `${config}/com.author.fly.cfg`)).body.file.mod).toBe('Fly v Walk');
    }
  });

  it('Terraria: only with tModLoader, where the file begins with the name of the mod', async () => {
    const server = await game('terraria', { ...TERRARIA, program: 'tmodloader' });
    await put(server, 'tmodloader/ModConfigs/CalamityMod_CalamityConfig.json', '{}');
    await put(server, 'tmodloader/ModConfigs/My_Mod_ServerConfig.json', '{}');
    await put(server, 'tmodloader/ModConfigs/noname.json', '{}');
    await put(server, 'tmodloader/Mods/My_Mod.tmod');
    await put(server, 'tmodloader/Mods/My.tmod');
    await put(server, 'tmodloader/Mods/enabled.json', '[]');
    expect(await found(server)).toEqual([
      ['tmodloader/ModConfigs/CalamityMod_CalamityConfig.json', 'CalamityMod', 'json'],
      ['tmodloader/ModConfigs/My_Mod_ServerConfig.json', 'My_Mod', 'json'],
      ['tmodloader/ModConfigs/noname.json', null, 'json'],
    ]);
    const vanilla = await game('terraria', { ...TERRARIA, program: 'vanilla' });
    await put(vanilla, 'tmodloader/ModConfigs/A_B.json', '{}');
    expect(await found(vanilla)).toEqual([]);
  });

  it('Satisfactory: the file or folder is the mod reference, and .cfg is JSON', async () => {
    const server = await game('satisfactory', { branch: 'public', reliablePort: 8888 });
    await put(server, 'server/FactoryGame/Configs/SML.cfg', '{}');
    await put(server, 'server/FactoryGame/Configs/AreaActions/Main.cfg', '{}');
    expect(await found(server)).toEqual([
      ['server/FactoryGame/Configs/SML.cfg', 'SML', 'json'],
      ['server/FactoryGame/Configs/AreaActions/Main.cfg', 'AreaActions', 'json'],
    ]);
  });

  it('7 Days to Die: the files of a mod without its description', async () => {
    const server = await game('sevendays');
    await put(server, 'server/Mods/Loot/ModInfo.xml');
    await put(server, 'server/Mods/Loot/Config/loot.xml');
    await put(server, 'server/Mods/loose.xml');
    await put(server, 'server/serverconfig.xml');
    expect(await found(server)).toEqual([['server/Mods/Loot/Config/loot.xml', 'Loot', 'text']]);
    expect((await read(server, 'server/Mods/Loot/ModInfo.xml')).status).toBe(404);
  });

  it('Project Zomboid: the sandbox settings with the tables of the game named, and what mods write', async () => {
    const server = await game('zomboid', { profile: 'knox', branch: 'public', udpPort: 24_001, adminPassword: 'admin-password' });
    await put(server, 'data/Server/knox_SandboxVars.lua', 'SandboxVars = {\n}\n');
    await put(server, 'data/Server/knox.ini');
    await put(server, 'data/Server/other_SandboxVars.lua');
    await put(server, 'data/Lua/tweaks.ini');
    const { files } = await list(server);
    expect(files.map((file) => [file.path, file.mod, file.format])).toEqual([
      ['data/Server/knox_SandboxVars.lua', null, 'lua'],
      ['data/Lua/tweaks.ini', null, 'ini'],
    ]);
    expect(files[0]?.gameSections).toEqual(expect.arrayContaining(['', 'SandboxVars', 'ZombieLore', 'SandboxVars.ZombieLore']));
    expect(files[1]?.gameSections).toEqual([]);
    expect((await read(server, 'data/Server/knox.ini')).status).toBe(404);
  });

  it('both ARK games: the two settings files with the sections of the game named', async () => {
    for (const id of ['ark', 'asa'] as const) {
      const server = await game(id);
      const folder = `server/ShooterGame/Saved/Config/${id === 'asa' || process.platform === 'win32' ? 'WindowsServer' : 'LinuxServer'}`;
      expect(await list(server)).toEqual({ files: [], truncated: false });
      await put(server, `${folder}/GameUserSettings.ini`);
      await put(server, `${folder}/Game.ini`);
      await put(server, `${folder}/Engine.ini`);
      const { files } = await list(server);
      expect(files.map((file) => [file.path, file.name, file.format])).toEqual([
        [`${folder}/GameUserSettings.ini`, 'GameUserSettings.ini', 'ini'],
        [`${folder}/Game.ini`, 'Game.ini', 'ini'],
      ]);
      expect(files[0]?.gameSections).toEqual(expect.arrayContaining(['ServerSettings', '/Script/ShooterGame.*']));
      expect((await read(server, `${folder}/Engine.ini`)).status).toBe(404);
    }
  });

  it('Palworld and Astroneer have none', async () => {
    for (const id of ['palworld', 'astroneer'] as const) {
      const server = await game(id);
      await put(server, 'server/Pal/Content/Paks/~mods/a.ini');
      await put(server, 'config/a.ini');
      expect(await list(server)).toEqual({ files: [], truncated: false });
    }
    expect((await env.call<Failure>('GET', '/api/servers/nope/mod-configs')).body.error.code).toBe('SERVER_NOT_FOUND');
  });
});

describe('the mod a file belongs to', () => {
  it('takes equal names, else the longest beginning of at least four characters', () => {
    expect(matchInstalled('create', ['Create Deco', 'Create'])).toBe('Create');
    expect(matchInstalled('create_deco-client', ['Create', 'Create: Deco'])).toBe('Create: Deco');
    expect(matchInstalled('lithium', ['Lithium (Fabric/NeoForge)'])).toBe('Lithium (Fabric/NeoForge)');
    expect(matchInstalled('jei', ['JEI'])).toBe('JEI');
    expect(matchInstalled('jei-client', ['JEI'])).toBeNull();
    expect(matchInstalled('sodium', ['Lithium', '???'])).toBeNull();
    expect(matchInstalled('__', ['???'])).toBeNull();
    // several fit equally well
    expect(matchInstalled('create', ['Create Deco', 'Create Addition', 'Create Addition'])).toBeNull();
  });
});

describe('the list', () => {
  it('ends at its limit, with the files of the upper folders first', async () => {
    const server = await env.addServer({ loader: 'fabric' });
    const names = Array.from({ length: MAX_MOD_CONFIGS - 1 }, (_, index) => `config/a/${String(index).padStart(4, '0')}.toml`);
    for (const name of names) await put(server, name);
    await put(server, 'defaultconfigs/top.toml');
    let view = await list(server);
    expect([view.files.length, view.truncated, view.files[0]?.path]).toEqual([MAX_MOD_CONFIGS, false, 'defaultconfigs/top.toml']);
    await put(server, 'config/z.toml');
    view = await list(server);
    expect([view.files.length, view.truncated]).toEqual([MAX_MOD_CONFIGS, true]);
    expect(view.files.slice(0, 2).map((file) => file.path)).toEqual(['config/z.toml', 'defaultconfigs/top.toml']);
    expect(view.files.some((file) => file.path === names.at(-1))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('leaves out pipes, survives folder links in a circle and follows links inside the server folder', async () => {
    const server = await env.addServer({ loader: 'fabric' });
    const dir = env.serverDir(server.id);
    await put(server, 'config/good.toml');
    await put(server, 'shared/linked.toml');
    execFileSync('mkfifo', [path.join(dir, 'config', 'pipe.toml')]);
    await symlink('.', path.join(dir, 'config', 'circle'));
    await symlink('nowhere', path.join(dir, 'config', 'dead.toml'));
    await symlink('../shared', path.join(dir, 'config', 'shared'));
    expect((await found(server)).map(([file]) => file)).toEqual(['config/good.toml', 'config/shared/linked.toml']);
    expect((await read(server, 'config/pipe.toml')).body.error.code).toBe('SERVER_FILE_IRREGULAR');
  });

  it.skipIf(process.platform === 'win32')('follows only a limited number of links, and still shows the files behind them', async () => {
    const server = await env.addServer({ loader: 'fabric' });
    const dir = env.serverDir(server.id);
    await put(server, 'shared/x.toml');
    await put(server, 'config/z-last.toml');
    for (let index = 0; index < 600; index++) await symlink('../shared/none', path.join(dir, 'config', `link${index}`));
    const view = await list(server);
    expect([view.files.map((file) => file.path), view.truncated]).toEqual([['config/z-last.toml'], true]);
  });

  it('ends after its time and says so', async () => {
    const server = await env.addServer({ loader: 'fabric' });
    await put(server, 'config/a.toml');
    const { lock, games, manager } = env.services;
    const service = (maxListMs: number) => new ModConfigsService({ db: env.t.db, serversDir: env.config.serversDir, lock, games, guard: manager, maxListMs });
    expect(await service(0).list(server.id)).toEqual({ files: [], truncated: true });
    expect((await service(60_000).list(server.id)).truncated).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('does not lead to hidden files through a link inside the server folder', async () => {
    const server = await env.addServer({ loader: 'fabric' });
    const dir = env.serverDir(server.id);
    await put(server, '.worldfoundry/state.json', '{}');
    await put(server, 'config/good.toml');
    await symlink('../.worldfoundry', path.join(dir, 'config', 'wf'));
    await symlink('../.worldfoundry/state.json', path.join(dir, 'config', 'state.json'));
    await symlink('.worldfoundry', path.join(dir, 'defaultconfigs'));
    expect((await found(server)).map(([file]) => file)).toEqual(['config/good.toml']);
    for (const file of ['config/wf/state.json', 'config/state.json', 'defaultconfigs/state.json']) {
      expect((await read(server, file)).status, file).toBe(404);
      expect((await save(server, { path: file, text: '[]', version: hash('{}') })).status, file).toBe(404);
    }
    expect(await readFile(path.join(dir, '.worldfoundry', 'state.json'), 'utf8')).toBe('{}');
  });

  it('works when the folder of all servers lies below a hidden one', async () => {
    const serversDir = path.join(env.t.dir, '.hidden', 'servers');
    const server = await env.addServer({ loader: 'fabric' });
    const target = path.join(serversDir, server.id, 'config');
    await mkdir(target, { recursive: true });
    await writeFile(path.join(target, 'a.toml'), 'x = 1');
    const { lock, games, manager } = env.services;
    const service = new ModConfigsService({ db: env.t.db, serversDir, lock, games, guard: manager });
    expect((await service.list(server.id)).files.map((file) => file.path)).toEqual(['config/a.toml']);
    expect((await service.write(server.id, { path: 'config/a.toml', text: 'x = 2', version: hash('x = 1') })).text).toBe('x = 2');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('says so when a file or folder may not be read or written', async () => {
    const server = await env.addServer({ loader: 'fabric' });
    const dir = env.serverDir(server.id);
    await put(server, 'config/file.toml', 'x = 1');
    await put(server, 'config/closed/a.toml', 'x = 1');
    await put(server, 'config/fixed/a.toml', 'x = 1');
    await chmod(path.join(dir, 'config/file.toml'), 0o000);
    await chmod(path.join(dir, 'config/closed'), 0o000);
    await chmod(path.join(dir, 'config/fixed'), 0o500);
    try {
      expect((await found(server)).map(([file]) => file)).toEqual(['config/fixed/a.toml']);
      const refused = (name: string, action: string) => ({ status: 409, body: { error: { code: 'CONFIG_FILE_REFUSED', params: { name, action, reason: 'permission' } } } });
      for (const name of ['file.toml', 'closed/a.toml']) {
        const res = await read(server, `config/${name}`);
        expect(res).toMatchObject(refused(name, 'read'));
        expect(JSON.stringify(res.body)).not.toContain(dir);
        expect(await save(server, { path: `config/${name}`, text: 'x = 2', version: hash('x = 1') })).toMatchObject(refused(name, 'read'));
      }
      expect(await save(server, { path: 'config/fixed/a.toml', text: 'x = 2', version: hash('x = 1') })).toMatchObject(refused('fixed/a.toml', 'save'));
    } finally {
      await chmod(path.join(dir, 'config/closed'), 0o700);
      await chmod(path.join(dir, 'config/fixed'), 0o700);
    }
  });

  it('shows a file that is too large, which cannot be opened', async () => {
    const server = await env.addServer({ loader: 'fabric' });
    await put(server, 'config/big.json', Buffer.alloc(1024 * 1024 + 1, 0x20));
    expect((await list(server)).files[0]?.sizeBytes).toBe(1024 * 1024 + 1);
    const res = await read(server, 'config/big.json');
    expect([res.status, res.body.error.code]).toEqual([413, 'CONFIG_FILE_TOO_LARGE']);
  });
});

describe('reading and saving', () => {
  it('changes the text of a file and answers its new version', async () => {
    const server = await env.addServer({ loader: 'fabric' });
    await put(server, 'config/a.toml', '# note\r\nx = 1\r\n');
    const before = await read(server, 'config/a.toml');
    expect(before.body).toMatchObject({ file: { path: 'config/a.toml' }, text: '# note\r\nx = 1\r\n', version: hash('# note\r\nx = 1\r\n') });
    const text = '# note\r\nx = 22\r\n';
    const saved = await save(server, { path: 'config/a.toml', text, version: before.body.version });
    expect([saved.status, saved.body.text, saved.body.version, saved.body.file.sizeBytes]).toEqual([200, text, hash(text), text.length]);
    expect(await readFile(path.join(env.serverDir(server.id), 'config/a.toml'), 'utf8')).toBe(text);

    // somebody still has the old text
    const late = await save(server, { path: 'config/a.toml', text: 'x = 3', version: before.body.version });
    expect([late.status, late.body.error.code]).toEqual([409, 'CONFIG_FILE_CHANGED']);
    expect((await read(server, 'config/a.toml')).body.text).toBe(text);
  });

  it('checks the version inside the lock', async () => {
    const server = await env.addServer({ loader: 'fabric' });
    await put(server, 'config/a.toml', 'x = 1');
    const answers = await Promise.all(['x = 2', 'x = 3'].map((text) => save(server, { path: 'config/a.toml', text, version: hash('x = 1') })));
    expect(answers.map((res) => res.status).sort()).toEqual([200, 409]);
  });

  it('refuses while the server runs, also when it was started while the change waited', async () => {
    const server = await env.addServer({ loader: 'fabric' });
    await put(server, 'config/a.toml', 'x = 1');
    const body = { path: 'config/a.toml', text: 'x = 2', version: hash('x = 1') };
    const running = vi.spyOn(env.services.manager, 'isRunning');
    try {
      running.mockReturnValue(true);
      let res = await save(server, body);
      expect([res.status, res.body.error.code]).toEqual([409, 'SERVER_RUNNING']);
      expect((await read(server, body.path)).status).toBe(200);
      running.mockReset().mockReturnValueOnce(false).mockReturnValue(true);
      res = await save(server, body);
      expect([res.status, res.body.error.code]).toEqual([409, 'SERVER_RUNNING']);
    } finally {
      running.mockRestore();
    }
    expect((await read(server, body.path)).body.text).toBe('x = 1');
    expect((await save(server, body)).status).toBe(200);
  });

  it('keeps the byte order mark and the encoding', async () => {
    const server = await env.addServer({ loader: 'fabric' });
    const utf16 = (text: string): Buffer => Buffer.from(`\ufeff${text}`, 'utf16le');
    const cases: Array<[string, (text: string) => Buffer]> = [
      ['config/bom.toml', (text) => Buffer.from(`\ufeff${text}`)],
      ['config/le.ini', utf16],
      ['config/be.ini', (text) => utf16(text).swap16()],
      ['config/plain.ini', (text) => Buffer.from(text)],
    ];
    for (const [file, bytes] of cases) {
      await put(server, file, bytes('name = Höhle\r\n'));
      const { body } = await read(server, file);
      expect(body.text, file).toBe('name = Höhle\r\n');
      expect((await save(server, { path: file, text: 'name = Grüße\r\n', version: body.version })).body.text).toBe('name = Grüße\r\n');
      expect(await readFile(path.join(env.serverDir(server.id), file)), file).toEqual(bytes('name = Grüße\r\n'));
    }
    await put(server, 'config/binary.txt', Buffer.from([1, 0, 2, 0]));
    expect((await read(server, 'config/binary.txt')).body.error.code).toBe('CONFIG_FILE_INVALID');
  });

  it('keeps Windows-1252, and refuses characters it does not have', async () => {
    const server = await env.addServer({ loader: 'fabric' });
    const file = 'config/old.properties';
    const target = path.join(env.serverDir(server.id), file);
    // every byte but NUL, also the undefined ones
    const rest = Buffer.from(Array.from({ length: 255 }, (_, index) => index + 1));
    const bytes = (greeting: string): Buffer => Buffer.concat([Buffer.from(`greeting=${greeting}\r\n`, 'latin1'), rest]);
    await put(server, file, bytes('Grüße'));
    const { body } = await read(server, file);
    expect(body.text.startsWith('greeting=Grüße\r\n')).toBe(true);
    const text = body.text.replace('Grüße', 'Höhle');
    const saved = await save(server, { path: file, text, version: body.version });
    expect([saved.status, saved.body.text]).toEqual([200, text]);
    expect(await readFile(target)).toEqual(bytes('Höhle'));
    const refused = await save(server, { path: file, text: text.replace('Höhle', '洞😀'), version: saved.body.version });
    expect(refused).toMatchObject({ status: 422, body: { error: { code: 'CONFIG_FILE_CHARACTER', params: { name: 'old.properties', character: '洞' } } } });
    expect(await readFile(target)).toEqual(bytes('Höhle'));

    // these two characters would be read as one of UTF-8
    await put(server, file, Buffer.from('a=ü', 'latin1'));
    expect((await save(server, { path: file, text: 'a=Ã¼', version: hash(Buffer.from('a=ü', 'latin1')) })).body.error.code).toBe('CONFIG_FILE_INVALID');
    expect(await readFile(target)).toEqual(Buffer.from('a=ü', 'latin1'));
  });

  it('does not save a file whose bytes would not survive', async () => {
    const server = await env.addServer({ loader: 'fabric' });
    const odd = Buffer.concat([Buffer.from('\ufeffname = 1', 'utf16le'), Buffer.from([0x41])]);
    const mixed = Buffer.concat([Buffer.from('\ufeffname = '), Buffer.from([0xe4])]);
    for (const content of [odd, mixed]) {
      await put(server, 'config/a.ini', content);
      const { status, body } = await read(server, 'config/a.ini');
      expect(status).toBe(200);
      const res = await save(server, { path: 'config/a.ini', text: 'name = 2', version: body.version });
      expect([res.status, res.body.error.code]).toEqual([422, 'CONFIG_FILE_DAMAGED']);
      expect(await readFile(path.join(env.serverDir(server.id), 'config/a.ini'))).toEqual(content);
    }
  });

  it('refuses a text that is too large or has invalid characters', async () => {
    const server = await env.addServer({ loader: 'fabric' });
    await put(server, 'config/a.toml', 'x = 1');
    const body = { path: 'config/a.toml', version: hash('x = 1') };
    expect((await save(server, { ...body, text: 'ü'.repeat(600_000) })).body.error.code).toBe('CONFIG_FILE_TOO_LARGE');
    expect((await save(server, { ...body, text: 'a\u0000' })).body.error.code).toBe('CONFIG_FILE_INVALID');
    // twice as long in JSON, and still within the limit
    expect((await save(server, { ...body, text: '\n'.repeat(1024 * 1024) })).status).toBe(200);
  });

  it('answers 404 for every path that is not a settings file of a mod', async () => {
    const server = await env.addServer({ loader: 'fabric' });
    const dir = env.serverDir(server.id);
    await put(server, 'config/a.toml', 'x = 1');
    await put(server, 'server.properties', 'x = 1');
    await put(server, 'config/.env.txt', 'x = 1');
    await put(server, 'config/run.sh', 'x = 1');
    await put(server, 'config/1/2/3/4/5/deep.toml', 'x = 1');
    await put(server, 'mods/a.toml', 'x = 1');
    await mkdir(path.join(dir, 'config', 'folder.toml'));
    const paths = [
      '',
      '/',
      'config',
      'config/',
      'config/gone.toml',
      'config/folder.toml',
      'config/gone/a.toml',
      'config/a.toml/b.toml',
      'server.properties',
      'config/../server.properties',
      '../config/a.toml',
      'config/./a.toml',
      'config//a.toml',
      '/config/a.toml',
      path.join(dir, 'config', 'a.toml'),
      'config\\a.toml',
      'config/..\\..\\a.toml',
      'config/x\\..\\a.toml',
      'config/a.toml\u0000',
      'config/a\u0000.toml',
      'config/a.toml:b.toml',
      'config/a.toml.',
      'config/a.toml ',
      'config/.env.txt',
      'config/run.sh',
      'config/1/2/3/4/5/deep.toml',
      'mods/a.toml',
      `config/${'a'.repeat(300)}.toml`,
      `config/${'a/'.repeat(600)}a.toml`,
    ];
    const names = await readdir(dir, { recursive: true });
    for (const file of paths) {
      const answers = [await read(server, file), await save(server, { path: file, text: 'x = 2', version: hash('x = 1') })];
      expect(answers.map((res) => [res.status, res.body.error.code]), file).toEqual([[404, 'CONFIG_FILE_NOT_FOUND'], [404, 'CONFIG_FILE_NOT_FOUND']]);
    }
    expect(await readdir(dir, { recursive: true })).toEqual(names);
    expect(await readFile(path.join(dir, 'server.properties'), 'utf8')).toBe('x = 1');
    // never created again
    await rm(path.join(dir, 'config', 'a.toml'));
    expect((await save(server, { path: 'config/a.toml', text: 'x = 2', version: hash('x = 1') })).status).toBe(404);
  });
});
