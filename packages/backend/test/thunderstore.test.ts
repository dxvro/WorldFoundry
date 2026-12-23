import { chmod, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client.js';
import { bepinexInstalled, VRISING_THUNDERSTORE } from '../src/games/thunderstore-profiles.js';
import { ThunderstoreService } from '../src/games/thunderstore.js';
import { KeyedLock } from '../src/lib/keyed-lock.js';
import { FakeThunderstore } from './fake-thunderstore.js';
import { scratchDir } from './server-env.js';

const LOADER = 'BepInEx-BepInExPack_V_Rising';
const MOD = 'odjit-KindredCommands';
const FRAMEWORK = 'deca-VampireCommandFramework';

describe('Thunderstore: what an installation leaves in the server folder', () => {
  let store: FakeThunderstore;
  let service: ThunderstoreService;
  let serverDir: string;

  beforeEach(async () => {
    const serversDir = await scratchDir('wf-thunderstore-');
    serverDir = path.join(serversDir, 'v');
    await mkdir(root(), { recursive: true });
    store = new FakeThunderstore();
    store.addVRisingBepInEx('1.0.0');
    store.add({ namespace: 'deca', name: 'VampireCommandFramework', version: '0.10.4', dependencies: [`${LOADER}-1.0.0`], files: [{ name: 'VampireCommandFramework.dll', content: 'vcf' }] });
    store.add({
      namespace: 'odjit',
      name: 'KindredCommands',
      version: '2.5.0',
      dependencies: [`${LOADER}-1.0.0`, `${FRAMEWORK}-0.10.4`],
      files: [
        { name: 'KindredCommands.dll', content: 'kindred' },
        { name: 'NetTopologySuite.dll', content: 'nts' },
      ],
    });
    const db = { select: () => ({ from: () => ({ where: () => Promise.resolve([{ id: 'v', game: 'vrising' }]) }) }) } as unknown as Db;
    service = new ThunderstoreService({ db, serversDir, lock: new KeyedLock(), guard: { isRunning: () => false }, api: store.api, fetch: store.fetch });
  });

  const root = (...parts: string[]): string => path.join(serverDir, 'server', ...parts);
  const write = async (text: string, ...parts: string[]): Promise<void> => {
    await mkdir(path.dirname(root(...parts)), { recursive: true });
    await writeFile(root(...parts), text);
  };
  const read = (...parts: string[]): Promise<string> => readFile(root(...parts), 'utf8');
  const listed = async (): Promise<Array<[string, string, boolean]>> => (await service.list('v')).mods.map((mod): [string, string, boolean] => [mod.fullName, mod.version, mod.incomplete === true]).sort();
  const newLoader = (): void => {
    store.addVRisingBepInEx('2.0.0');
    store.add({ namespace: 'zfolmt', name: 'Bloodcraft', version: '1.0.0', dependencies: [`${LOADER}-2.0.0`], files: [{ name: 'Bloodcraft.dll', content: 'blood' }] });
  };

  it('an update of the loader without its folder keeps the old one', async () => {
    await service.install('v', MOD);
    newLoader();
    store.add({ namespace: 'BepInEx', name: 'BepInExPack_V_Rising', version: '2.0.0', files: [{ name: 'Other/winhttp.dll', content: 'x' }] });
    const before = await listed();
    await expect(service.install('v', 'zfolmt-Bloodcraft')).rejects.toMatchObject({ statusCode: 502, code: 'DOWNLOAD_INVALID_FILE' });
    // a file in the place of the folder is no better
    store.add({ namespace: 'BepInEx', name: 'BepInExPack_V_Rising', version: '2.0.0', files: [{ name: 'BepInExPack_V_Rising', content: 'x' }] });
    await expect(service.install('v', 'zfolmt-Bloodcraft')).rejects.toMatchObject({ statusCode: 502, code: 'DOWNLOAD_INVALID_FILE' });
    expect(await listed()).toEqual(before);
    expect(await read('BepInEx', 'core', 'BepInEx.Unity.IL2CPP.dll')).toBe('il2cpp 1.0.0');
    expect(await read('winhttp.dll')).toBe('dll');
  });

  it('a package that cannot be placed leaves nothing of its own, and the installation can be repeated', async () => {
    // a folder of the user where the second file of the mod belongs
    await write('mine', 'BepInEx', 'plugins', MOD, 'NetTopologySuite.dll', 'notes.txt');
    await expect(service.install('v', MOD)).rejects.toMatchObject({ code: 'SERVER_FILE_IRREGULAR' });
    // the loader was complete and is listed; of the mod only what the user had is left
    expect(await listed()).toEqual([[LOADER, '1.0.0', false]]);
    expect((await service.list('v')).bepinex).toBe(true);
    expect(await readdir(root('BepInEx', 'plugins', MOD))).toEqual(['NetTopologySuite.dll']);
    expect(await read('BepInEx', 'plugins', MOD, 'NetTopologySuite.dll', 'notes.txt')).toBe('mine');

    await rm(root('BepInEx', 'plugins', MOD), { recursive: true });
    await service.install('v', MOD);
    expect(await listed()).toEqual([[LOADER, '1.0.0', false], [FRAMEWORK, '0.10.4', false], [MOD, '2.5.0', false]]);
    for (const name of [MOD, FRAMEWORK, LOADER]) await service.remove('v', name);
    expect(await readdir(root('BepInEx', 'plugins'))).toEqual([]);
    expect((await service.list('v')).bepinex).toBe(false);
  });

  it('a failure does not delete files that were there before under the same name', async () => {
    await write('mine', 'BepInEx', 'plugins', 'shared.dll');
    await write('mine', 'BepInEx', 'plugins', 'zz.dll', 'notes.txt');
    await write('my settings', 'BepInEx', 'config', 'mod.cfg');
    store.add({
      namespace: 'Some',
      name: 'Mod',
      version: '1.0.0',
      files: ['config/mod.cfg', 'plugins/new.dll', 'plugins/shared.dll', 'plugins/zz.dll'].map((name) => ({ name: `BepInEx/${name}`, content: 'package' })),
    });
    await expect(service.install('v', 'Some-Mod')).rejects.toMatchObject({ code: 'SERVER_FILE_IRREGULAR' });
    expect((await readdir(root('BepInEx', 'plugins'))).sort()).toEqual(['shared.dll', 'zz.dll']);
    expect(await read('BepInEx', 'config', 'mod.cfg')).toBe('my settings');
    expect(await listed()).toEqual([]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('what cannot be cleaned up stays listed as incomplete, with the first error, and is repaired by the next installation', async () => {
    await service.install('v', MOD);
    newLoader();
    await chmod(root('BepInEx', 'core'), 0o555);
    try {
      await expect(service.install('v', 'zfolmt-Bloodcraft')).rejects.toMatchObject({ code: 'DELETE_REFUSED' });
    } finally {
      await chmod(root('BepInEx', 'core'), 0o755);
    }
    expect(await listed()).toEqual([[LOADER, '2.0.0', true], [FRAMEWORK, '0.10.4', false], [MOD, '2.5.0', false]]);
    expect((await service.search('v', 'BepInExPack_V', 'newest', 0)).hits).toMatchObject([{ fullName: LOADER, installed: false }]);
    // asks for an older loader than the one that is listed, and still brings a complete one
    store.add({ namespace: 'Late', name: 'Mod', version: '1.0.0', dependencies: [`${LOADER}-1.0.0`], files: [{ name: 'Late.dll', content: 'late' }] });
    await service.install('v', 'Late-Mod');
    expect((await listed()).filter(([, , incomplete]) => incomplete)).toEqual([]);
    expect(await read('BepInEx', 'core', 'BepInEx.Unity.IL2CPP.dll')).toBe('il2cpp 2.0.0');
    expect(await read('winhttp.dll')).toBe('dll');
  });

  it.skipIf(process.platform === 'win32')('refuses links that lead out of the server folder', async () => {
    const outside = await scratchDir('wf-outside-');
    await writeFile(path.join(outside, 'BepInEx.Unity.IL2CPP.dll'), 'dll');
    await writeFile(path.join(outside, 'BepInEx.cfg'), 'other');
    await mkdir(root('BepInEx'), { recursive: true });
    const refused = { statusCode: 409, code: 'SERVER_FILE_OUTSIDE' };

    await symlink(outside, root('BepInEx', 'core'));
    await expect(bepinexInstalled(VRISING_THUNDERSTORE, serverDir)).rejects.toMatchObject(refused);
    await rm(root('BepInEx', 'core'));

    // the settings of the pack: an existing file behind the link does not count as one of the server
    await symlink(outside, root('BepInEx', 'config'));
    await expect(service.install('v', LOADER)).rejects.toMatchObject(refused);
    expect(await readFile(path.join(outside, 'BepInEx.cfg'), 'utf8')).toBe('other');
    expect(await service.list('v')).toEqual({ mods: [], bepinex: false });
    expect(await readdir(root())).toEqual(['BepInEx']);
  });

  it('a folder with the name of the loader file is no BepInEx', async () => {
    await mkdir(root('BepInEx', 'core', 'BepInEx.Unity.IL2CPP.dll'), { recursive: true });
    expect(await bepinexInstalled(VRISING_THUNDERSTORE, serverDir)).toBe(false);
  });

  it('only what lies in BepInEx/config is a setting, in any case of the letters', async () => {
    const pack = (version: string): void =>
      store.add({
        namespace: 'BepInEx',
        name: 'BepInExPack_V_Rising',
        version,
        files: ['BepInEx/config_default.ini', 'BepInEx/Config/Pack.cfg', 'BepInEx/core/BepInEx.Unity.IL2CPP.dll'].map((name) => ({ name: `BepInExPack_V_Rising/${name}`, content: version })),
      });
    pack('1.0.0');
    await write('edited', 'BepInEx', 'Config', 'Pack.cfg');
    await write('old', 'BepInEx', 'config_default.ini');
    await service.install('v', LOADER);
    expect(await read('BepInEx', 'Config', 'Pack.cfg')).toBe('edited');
    expect(await read('BepInEx', 'config_default.ini')).toBe('1.0.0');

    // a list from before named the settings as well, one from Windows with its own separator
    const manifest = root('.worldfoundry-thunderstore.json');
    const list = JSON.parse(await readFile(manifest, 'utf8')) as { mods: Array<{ paths: string[] }> };
    list.mods[0]?.paths.push(path.join('BepInEx', 'Config', 'Pack.cfg'), 'BepInEx\\Config\\Pack.cfg');
    await writeFile(manifest, JSON.stringify(list));
    await service.remove('v', LOADER);
    expect(await readdir(root('BepInEx'))).not.toContain('config_default.ini');
    expect(await read('BepInEx', 'Config', 'Pack.cfg')).toBe('edited');
  });

  it('takes its empty .tmp away', async () => {
    await service.install('v', LOADER);
    await expect(stat(path.join(serverDir, '.tmp'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
