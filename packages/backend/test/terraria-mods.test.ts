import { chmod, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client.js';
import { writeEnabled } from '../src/games/terraria/mod-store.js';
import { TerrariaModsService } from '../src/games/terraria/mods.js';
import { AppError } from '../src/http/errors.js';
import { KeyedLock } from '../src/lib/keyed-lock.js';
import { Leftovers } from '../src/lib/leftovers.js';
import { silentLogger } from '../src/lib/logger.js';
import { SteamCmd } from '../src/steam/steamcmd.js';
import { FakeTmlWorkshop, tmod } from './fake-tml-workshop.js';
import { serverRow } from './helpers.js';
import { scratchDir } from './server-env.js';

const STORAGE = '2563309347';
const LIB = '2908170107';

describe('mods of tModLoader from the Steam Workshop', () => {
  let base: string;
  let workshop: FakeTmlWorkshop;
  let service: TerrariaModsService;
  let lock: KeyedLock;
  let running: boolean;
  let settings: Record<string, unknown>;

  beforeEach(async () => {
    base = await scratchDir('wf-tmods-');
    running = false;
    settings = { world: 'World', size: 1, difficulty: 0, maxPlayers: 8, password: '', program: 'tmodloader', installedProgram: 'tmodloader', version: '2026.10.3.1' };
    await mkdir(mods(), { recursive: true });
    await writeFile(path.join(base, 'steamcmd'), '');
    workshop = new FakeTmlWorkshop();
    workshop.add(STORAGE, { name: 'MagicStorage', displayName: 'Magic Storage', version: '0.7', requires: ['SerousCommonLib@1.0.6'] }, { required: [LIB] });
    workshop.add(LIB, { name: 'SerousCommonLib', version: '1.0.6' });
    lock = new KeyedLock();
    const db = { select: () => ({ from: () => ({ where: () => Promise.resolve([{ ...serverRow('t', { game: 'terraria' }), gameSettings: JSON.stringify(settings) }]) }) }) } as unknown as Db;
    service = new TerrariaModsService({
      db,
      serversDir: path.join(base, 'servers'),
      tmpDir: path.join(base, 'tmp'),
      lock,
      leftovers: new Leftovers(silentLogger),
      guard: { isRunning: () => running },
      api: workshop.api,
      pages: workshop.pages,
      steam: new SteamCmd({ dir: path.join(base, 'steam'), configuredPath: path.join(base, 'steamcmd'), platform: 'linux', runner: workshop.runner }),
      freeSpace: () => Promise.resolve(Number.MAX_SAFE_INTEGER),
      logger: silentLogger,
    });
  });

  const server = (): string => path.join(base, 'servers', 't');
  const mods = (...parts: string[]): string => path.join(server(), 'tmodloader', 'Mods', ...parts);
  const files = async (): Promise<string[]> => (await readdir(mods())).filter((name) => name !== 'enabled.json').sort();
  const enabled = async (): Promise<string[]> => (JSON.parse(await readFile(mods('enabled.json'), 'utf8')) as string[]).sort();
  const view = async (name: string) => (await service.list('t')).mods.find((mod) => mod.name === name);
  const nothing = async (): Promise<void> => {
    expect(await readdir(mods())).toEqual([]);
    expect((await service.list('t')).mods).toEqual([]);
    expect(await readdir(path.join(base, 'tmp')).catch(() => [])).toEqual([]);
  };

  it('installs a mod by its link with what it needs, and leaves no download behind', async () => {
    const seen: unknown[] = [];
    workshop.during = async () => {
      const { task } = await service.list('t');
      seen.push(task);
      // others can work with the server meanwhile, but not change its mods
      lock.assertFree('t');
      await expect(service.install('t', LIB)).rejects.toMatchObject({ code: 'SERVER_BUSY' });
    };
    const change = await service.install('t', `https://steamcommunity.com/sharedfiles/filedetails/?id=${STORAGE}&searchtext=`);
    expect(change).toEqual({ mods: [{ name: 'MagicStorage', displayName: 'Magic Storage', version: '0.7' }, { name: 'SerousCommonLib', displayName: 'SerousCommonLib', version: '1.0.6' }], unchecked: [] });
    expect(seen).toEqual([{ step: 'download', names: ['Magic Storage'] }, { step: 'download', names: ['SerousCommonLib'] }]);
    expect(await files()).toEqual(['MagicStorage.tmod', 'SerousCommonLib.tmod']);
    expect(await enabled()).toEqual(['MagicStorage', 'SerousCommonLib']);
    expect(await readdir(path.join(base, 'tmp'))).toEqual([]);
    expect(await service.list('t')).toEqual({
      tmodloader: true,
      version: '2026.10.3.1',
      programUpdated: false,
      mods: [
        { name: 'MagicStorage', displayName: 'Magic Storage', version: '0.7', side: 'both', workshopId: STORAGE, enabled: true, updatedAt: 1000, neededBy: [] },
        { name: 'SerousCommonLib', displayName: 'SerousCommonLib', version: '1.0.6', side: 'both', workshopId: LIB, enabled: true, updatedAt: 1000, neededBy: ['Magic Storage'] },
      ],
      own: [],
      task: null,
    });
    await expect(service.install('t', STORAGE)).rejects.toMatchObject({ code: 'MOD_ALREADY_INSTALLED' });
  });

  it('refuses a vanilla server, one without tModLoader, a running and a busy one', async () => {
    const each = async (code: string): Promise<void> => {
      const runs: Array<() => Promise<unknown>> = [() => service.install('t', STORAGE), () => service.update('t'), () => service.setEnabled('t', 'X', true), () => service.remove('t', 'X')];
      for (const run of runs) await expect(run()).rejects.toMatchObject({ statusCode: 409, code });
    };
    settings = { ...settings, program: 'vanilla', installedProgram: 'vanilla', version: '1458' };
    await each('TMODLOADER_REQUIRED');
    await expect(service.updates('t')).rejects.toMatchObject({ code: 'TMODLOADER_REQUIRED' });
    expect(await service.list('t')).toMatchObject({ tmodloader: false, version: null });
    // chosen but not installed
    settings = { ...settings, program: 'tmodloader' };
    await each('TMODLOADER_NOT_INSTALLED');
    settings = { ...settings, installedProgram: 'tmodloader', version: '2026.10.3.1' };
    running = true;
    await each('SERVER_RUNNING');
    running = false;
    const release = lock.claim('t', () => new AppError(409, 'SERVER_BUSY', 'busy'));
    await each('SERVER_BUSY');
    release();
    expect(workshop.downloads).toEqual([]);
    // started while the download was running
    workshop.during = () => {
      running = true;
      return Promise.resolve();
    };
    await expect(service.install('t', STORAGE)).rejects.toMatchObject({ code: 'SERVER_RUNNING' });
    await nothing();
  });

  it('refuses what is no mod for tModLoader before it downloads anything', async () => {
    workshop.add('5', { name: 'Garry' }, { appId: 4000 });
    await expect(service.install('t', 'Magic Storage')).rejects.toMatchObject({ code: 'WORKSHOP_ID_INVALID' });
    await expect(service.install('t', '5')).rejects.toMatchObject({ code: 'TMOD_WRONG_APP' });
    await expect(service.install('t', '404')).rejects.toMatchObject({ code: 'WORKSHOP_NOT_FOUND' });
    expect(workshop.downloads).toEqual([]);
    await nothing();
  });

  it('takes the newest file that is not newer than tModLoader', async () => {
    const of = (version: string): Buffer => tmod({ name: 'Mod', version });
    const all = { '2022.9': of('1.0'), '2023.12': of('1.1'), '2026.9': of('1.2'), '2026.10': of('1.3'), '2026.11': of('1.4'), '1.4.3': of('9.0') };
    workshop.add('7', { name: 'Mod' }, { files: all });
    settings.version = '2026.9.5.0';
    await service.install('t', '7');
    expect((await view('Mod'))?.version).toBe('1.2');
    // the update of tModLoader makes the next one fit
    settings.version = '2026.10.3.1';
    expect((await service.list('t')).programUpdated).toBe(true);
    expect(await service.updates('t')).toEqual({ updates: ['Mod'], gone: [] });
    await service.update('t');
    expect((await view('Mod'))?.version).toBe('1.3');
    expect((await service.list('t')).programUpdated).toBe(false);
    workshop.add('8', { name: 'New' }, { files: { '2022.9': of('1.0'), '2026.11': of('1.4') } });
    await expect(service.install('t', '8')).rejects.toMatchObject({ statusCode: 422, code: 'TMOD_NO_VERSION', params: { name: 'New', version: '2026.10.3.1' } });
    expect(await files()).toEqual(['Mod.tmod']);
  });

  it('installs nothing when a file is hostile or does not arrive', async () => {
    for (const data of [Buffer.from('PK'), tmod({ name: '../../evil' }), tmod({ name: 'SerousCommonLib' }, { checksum: Buffer.alloc(20) })]) {
      workshop.add(LIB, { name: 'SerousCommonLib' }, { files: { '2026.9': data } });
      await expect(service.install('t', STORAGE)).rejects.toMatchObject({ statusCode: 422, code: 'TMOD_INVALID', params: { name: 'SerousCommonLib' } });
      await nothing();
    }
    workshop.add(LIB, { name: 'SerousCommonLib', version: '1.0.6' });
    workshop.failing.set(LIB, 2);
    await expect(service.install('t', STORAGE)).rejects.toMatchObject({ statusCode: 502, code: 'TMOD_DOWNLOAD_FAILED', params: { name: 'SerousCommonLib' } });
    await nothing();
    // one failure is made up for
    workshop.failing.set(LIB, 1);
    await service.install('t', STORAGE);
    expect(await files()).toHaveLength(2);
  });

  it('names a mod that is missing, and installs once the user has added it', async () => {
    workshop.add(STORAGE, { name: 'MagicStorage', displayName: 'Magic Storage', requires: ['SerousCommonLib@1.0.6'] });
    await expect(service.install('t', STORAGE)).rejects.toMatchObject({ statusCode: 422, code: 'TMOD_REFERENCE_MISSING', params: { name: 'Magic Storage', missing: 'SerousCommonLib' } });
    await nothing();
    await service.install('t', LIB);
    await service.install('t', STORAGE);
    expect(await files()).toHaveLength(2);
  });

  it('ends with mods that need each other, and with too many', async () => {
    workshop.add('1', { name: 'A', requires: ['B'] }, { required: ['2'] });
    workshop.add('2', { name: 'B', requires: ['A'] }, { required: ['1', '2'] });
    await service.install('t', '1');
    expect(await files()).toEqual(['A.tmod', 'B.tmod']);
    expect(workshop.downloads).toEqual([['1'], ['2']]);
    for (let id = 1000; id < 1200; id++) workshop.add(String(id), { name: `M${id}` }, { required: [String(id + 1), String(id + 2), String(id + 3)] });
    workshop.add('999', { name: 'Many' }, { required: Array.from({ length: 101 }, (_, index) => String(1000 + index)) });
    await expect(service.install('t', '999')).rejects.toMatchObject({ code: 'TMOD_TOO_MANY' });
    expect(await files()).toEqual(['A.tmod', 'B.tmod']);
  });

  it('goes on without a page of the Workshop when nothing is missing, and stops when something is', async () => {
    workshop.pageError = new AppError(502, 'UPSTREAM_ERROR', 'no');
    await expect(service.install('t', STORAGE)).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    await nothing();
    expect(await service.install('t', LIB)).toMatchObject({ unchecked: ['SerousCommonLib'] });
    expect(await service.install('t', STORAGE)).toMatchObject({ mods: [{ name: 'MagicStorage' }], unchecked: ['Magic Storage'] });
  });

  it('keeps a needed mod that is new enough, and replaces one that is too old', async () => {
    workshop.add(LIB, { name: 'SerousCommonLib', version: '1.0.5' });
    await service.install('t', LIB);
    workshop.add(LIB, { name: 'SerousCommonLib', version: '1.0.7' }, { updatedAt: 2000 });
    expect((await service.install('t', STORAGE)).mods.map((mod) => mod.version)).toEqual(['0.7', '1.0.7']);
    await service.remove('t', 'MagicStorage');
    workshop.downloads.length = 0;
    workshop.add(LIB, { name: 'SerousCommonLib', version: '1.0.8' }, { updatedAt: 3000 });
    await service.install('t', STORAGE);
    expect(workshop.downloads).toEqual([[STORAGE]]);
    expect((await view('SerousCommonLib'))?.version).toBe('1.0.7');
  });

  it('leaves files of the user alone and uses them', async () => {
    const mine = tmod({ name: 'SerousCommonLib', version: '1.0.9' });
    await writeFile(mods('SerousCommonLib.tmod'), mine);
    await writeFile(mods('broken.tmod'), 'x');
    await writeFile(mods('Own.tmod'), tmod({ name: 'Own', requires: ['MagicStorage'] }));
    await writeFile(mods('enabled.json'), '["Own", "Gone"]');
    expect((await service.install('t', STORAGE)).mods.map((mod) => mod.name)).toEqual(['MagicStorage']);
    expect(await readFile(mods('SerousCommonLib.tmod'))).toEqual(mine);
    // what the mod needs is switched on, and the names of the user stay
    expect(await enabled()).toEqual(['Gone', 'MagicStorage', 'Own', 'SerousCommonLib']);
    expect((await service.list('t')).own).toEqual(
      expect.arrayContaining([
        { file: 'SerousCommonLib.tmod', name: 'SerousCommonLib', version: '1.0.9', enabled: true },
        { file: 'broken.tmod', name: null, version: null, enabled: false },
      ]),
    );
    await expect(service.install('t', LIB)).rejects.toMatchObject({ statusCode: 409, code: 'TMOD_FILE_NOT_OURS', params: { file: 'SerousCommonLib.tmod' } });
    await expect(service.remove('t', 'SerousCommonLib')).rejects.toMatchObject({ code: 'TMOD_NOT_FOUND' });
    // a file of the user needs it too
    await expect(service.remove('t', 'MagicStorage')).rejects.toMatchObject({ code: 'MOD_REQUIRED_BY_OTHERS', params: { dependents: 'Own' } });
    workshop.add('3', { name: 'own' });
    await expect(service.install('t', '3')).rejects.toMatchObject({ code: 'TMOD_FILE_NOT_OURS' });
    workshop.add('4', { name: 'MagicStorage', displayName: 'Fake' });
    await expect(service.install('t', '4')).rejects.toMatchObject({ code: 'TMOD_NAME_TAKEN', params: { name: 'Fake', other: 'Magic Storage' } });
    expect(await readFile(mods('SerousCommonLib.tmod'))).toEqual(mine);
  });

  it('switches mods on and off, and removes only what no other mod needs', async () => {
    await service.install('t', STORAGE);
    await expect(service.setEnabled('t', 'SerousCommonLib', false)).rejects.toMatchObject({ code: 'MOD_REQUIRED_BY_OTHERS' });
    await expect(service.remove('t', 'SerousCommonLib')).rejects.toMatchObject({ statusCode: 409, code: 'MOD_REQUIRED_BY_OTHERS', params: { dependents: 'Magic Storage' } });
    expect(await service.setEnabled('t', 'MagicStorage', false)).toEqual({ changed: ['MagicStorage'] });
    await service.setEnabled('t', 'SerousCommonLib', false);
    expect(await enabled()).toEqual([]);
    expect(await view('MagicStorage')).toMatchObject({ enabled: false });
    // an update does not switch it on
    await service.update('t', 'MagicStorage');
    expect(await enabled()).toEqual([]);
    expect((await service.setEnabled('t', 'MagicStorage', true)).changed.sort()).toEqual(['MagicStorage', 'SerousCommonLib']);
    expect(await enabled()).toEqual(['MagicStorage', 'SerousCommonLib']);
    await service.remove('t', 'MagicStorage');
    await service.remove('t', 'SerousCommonLib');
    expect(await files()).toEqual([]);
    expect(await enabled()).toEqual([]);
  });

  it('writes the names again that tModLoader took out of enabled.json', async () => {
    await service.install('t', STORAGE);
    for (const left of ['["Mine"]', '', '{"a":1}']) {
      await writeFile(mods('enabled.json'), left);
      await writeEnabled(server());
      expect(await enabled()).toEqual(left === '["Mine"]' ? ['MagicStorage', 'Mine', 'SerousCommonLib'] : ['MagicStorage', 'SerousCommonLib']);
    }
  });

  it('finds updates by the time of the Workshop, and updates one or all', async () => {
    workshop.add('3', { name: 'Third' });
    await service.install('t', STORAGE);
    await service.install('t', '3');
    expect(await service.updates('t')).toEqual({ updates: [], gone: [] });
    expect(await service.update('t')).toEqual({ mods: [], unchecked: [] });
    workshop.add(STORAGE, { name: 'MagicStorage', version: '0.8', side: 1, requires: ['SerousCommonLib@1.0.6'] }, { updatedAt: 2000, required: [LIB] });
    workshop.add(LIB, { name: 'SerousCommonLib', version: '1.0.7' }, { updatedAt: 2000 });
    workshop.items.delete('3');
    expect(await service.updates('t')).toEqual({ updates: ['MagicStorage', 'SerousCommonLib'], gone: ['Third'] });
    expect((await service.update('t', 'MagicStorage')).mods.map((mod) => mod.name)).toEqual(['MagicStorage']);
    expect(await view('MagicStorage')).toMatchObject({ version: '0.8', side: 'client', updatedAt: 2000 });
    expect((await service.update('t')).mods.map((mod) => mod.name)).toEqual(['SerousCommonLib']);
    expect(await service.updates('t')).toEqual({ updates: [], gone: ['Third'] });
  });

  it('updates more mods at once than one installation may bring', async () => {
    const ids = Array.from({ length: 105 }, (_, index) => String(5000 + index));
    for (const id of ids) workshop.add(id, { name: `M${id}` });
    for (const id of ids) await service.install('t', id);
    for (const id of ids) workshop.add(id, { name: `M${id}`, version: '2.0' }, { updatedAt: 5000 });
    expect((await service.update('t')).mods).toHaveLength(105);
  });

  it('takes a damaged list for an empty one', async () => {
    await writeFile(path.join(server(), 'tmodloader', '.worldfoundry-mods.json'), 'null');
    expect((await service.list('t')).mods).toEqual([]);
  });

  it('keeps the old file when an update fails', async () => {
    await service.install('t', STORAGE);
    const old = await readFile(mods('SerousCommonLib.tmod'));
    const before = await service.list('t');
    const same = async (): Promise<void> => {
      expect(await readFile(mods('SerousCommonLib.tmod'))).toEqual(old);
      expect(await service.list('t')).toEqual(before);
    };
    workshop.add(LIB, { name: 'SerousCommonLib', version: '1.0.7' }, { updatedAt: 2000 });
    workshop.failing.set(LIB, 2);
    await expect(service.update('t')).rejects.toMatchObject({ code: 'TMOD_DOWNLOAD_FAILED' });
    await same();
    // the mod that is there would no longer load with it
    workshop.add(LIB, { name: 'SerousCommonLib', version: '2.0.0' }, { updatedAt: 2000 });
    await expect(service.update('t', 'SerousCommonLib')).rejects.toMatchObject({ code: 'TMOD_REFERENCE_VERSION', params: { name: 'Magic Storage', version: '2.0.0', needed: '1.0.6' } });
    await same();
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('agrees with the folder when a file cannot be written or deleted', async () => {
    await service.install('t', LIB);
    await chmod(mods(), 0o555);
    try {
      await expect(service.install('t', STORAGE)).rejects.toThrow();
      await expect(service.remove('t', 'SerousCommonLib')).rejects.toThrow();
    } finally {
      await chmod(mods(), 0o755);
    }
    expect(await files()).toEqual(['SerousCommonLib.tmod']);
    const { mods: left } = await service.list('t');
    expect(left).toHaveLength(1);
    expect(left[0]).not.toHaveProperty('incomplete');
  });

  it('shows a mod without its file as incomplete, and repairs it', async () => {
    await service.install('t', STORAGE);
    await rm(mods('SerousCommonLib.tmod'));
    expect(await view('SerousCommonLib')).toMatchObject({ incomplete: true });
    expect((await service.updates('t')).updates).toEqual(['SerousCommonLib']);
    await service.install('t', LIB);
    expect(await view('SerousCommonLib')).not.toHaveProperty('incomplete');
    expect(await files()).toHaveLength(2);
  });

  it.skipIf(process.platform === 'win32')('refuses a folder that is a link to somewhere else', async () => {
    const outside = await scratchDir('wf-outside-');
    await rm(mods(), { recursive: true });
    await symlink(outside, mods());
    await expect(service.install('t', STORAGE)).rejects.toMatchObject({ code: 'SERVER_FILE_OUTSIDE' });
    expect(await readdir(outside)).toEqual([]);
  });

  it('stops a download at the end of WorldFoundry', async () => {
    let started = (): void => undefined;
    const waiting = new Promise<void>((resolve) => (started = resolve));
    let go = (): void => undefined;
    workshop.during = () => {
      started();
      return new Promise((resolve) => (go = resolve));
    };
    const install = service.install('t', STORAGE);
    const failed = expect(install).rejects.toThrow();
    await waiting;
    const end = service.shutdown();
    go();
    await Promise.all([end, failed]);
    await nothing();
    await expect(service.install('t', STORAGE)).rejects.toMatchObject({ code: 'SHUTTING_DOWN' });
  });
});
