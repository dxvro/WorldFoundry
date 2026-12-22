import { and, eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readlinkSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackupCheckSettings, BackupDto, BackupListResponse } from '../src/contract.js';
import { stageFiles } from '../src/backups/stage.js';
import type { Collected } from '../src/backups/world.js';
import { extractTarGz } from '../src/archive/tar.js';
import { openDb } from '../src/db/client.js';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/db/migrate.js';
import { activity, backups, type Backup, type Server } from '../src/db/schema.js';
import type { AppEvent } from '../src/events/bus.js';
import { msg } from '../src/messages.js';
import { buildTar, buildTarGz, type TarEntry } from './archive-builders.js';
import { ServerEnv, scratchDir, wait, waitFor, type EnvOptions } from './server-env.js';
import { levelDat } from './world-fixtures.js';

// A check can be held in the middle of unpacking, so that what ends it meets it there every time
const hold = vi.hoisted(() => {
  const state = {
    armed: false,
    reached: 0,
    release: () => undefined as void,
    gate: Promise.resolve(),
    arm(): void {
      state.armed = true;
      state.gate = new Promise<void>((resolve) => {
        state.release = () => {
          state.armed = false;
          resolve();
        };
      });
    },
  };
  return state;
});

vi.mock('../src/archive/tar.js', async (original) => {
  const real = await original<typeof import('../src/archive/tar.js')>();
  const extractTarGz: typeof real.extractTarGz = (archive, root, options) => {
    const { pace } = options;
    if (pace === undefined) return real.extractTarGz(archive, root, options);
    return real.extractTarGz(archive, root, {
      ...options,
      pace: async () => {
        if (hold.armed) {
          hold.reached++;
          await hold.gate;
        }
        await pace();
      },
    });
  };
  return { ...real, extractTarGz };
});

interface ErrorBody {
  error: { code: string; message: string };
}

const HOUR = 3_600_000;
const PLENTY = 1024 ** 4;

let env: ServerEnv;
let events: AppEvent[];

async function setup(options: EnvOptions = {}): Promise<void> {
  env = await ServerEnv.create(options);
  events = [];
  env.services.bus.subscribe((event) => events.push(event));
}

beforeEach(async () => {
  hold.reached = 0;
  await setup();
});
afterEach(async () => {
  hold.release();
  await env.close();
});

const checksDir = (): string => path.join(env.config.dataDir, 'tmp', 'backup-checks');
const archiveOf = (backup: Pick<BackupDto, 'serverId' | 'fileName'>): string => path.join(env.config.dataDir, 'backups', backup.serverId, backup.fileName);
// the parts of the backup service a test has to look at to know how far something is
interface Inner {
  checks: { current: { abort: AbortController } | null; options: { pollMs: number } };
  jobs: { whileWriting(work: () => Promise<void>): Promise<void> };
  records: { withoutCheck: <T>(id: string, task: () => Promise<T>) => Promise<T> };
}
const inner = (): Inner => env.services.backups as unknown as Inner;
// the held check was told to end or to give way
const toldToEnd = (): Promise<unknown> => waitFor(() => inner().checks.current?.abort.signal.aborted === true, 8000, 'the end of the check');
const workFolders = (): Promise<string[]> => readdir(checksDir()).catch(() => []);
const listOf = async (serverId: string): Promise<BackupDto[]> => (await env.call<BackupListResponse>('GET', `/api/servers/${serverId}/backups`)).body.backups;
const dtoOf = async (backup: BackupDto): Promise<BackupDto> => (await listOf(backup.serverId)).find((entry) => entry.id === backup.id) as BackupDto;
const verify = (backup: BackupDto, headers: Record<string, string> = {}) =>
  env.call<{ backup: BackupDto } & ErrorBody>('POST', `/api/servers/${backup.serverId}/backups/${backup.id}/verify`, undefined, headers);
const rowOf = async (id: string): Promise<Backup | undefined> => (await env.t.db.select().from(backups).where(eq(backups.id, id)))[0];

const write = async (serverId: string, relative: string, content: string | Buffer): Promise<void> => {
  const file = path.join(env.serverDir(serverId), ...relative.split('/'));
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
};

async function minecraft(): Promise<Server> {
  const server = await env.addServer();
  await write(server.id, 'server.properties', 'level-name=world\n');
  await write(server.id, 'world/level.dat', levelDat());
  // does not compress, so that a changed byte in the middle of the archive lies in it
  await write(server.id, 'world/region/r.0.0.mca', createHash('sha512').update('seed').digest().toString('hex').repeat(300));
  await write(server.id, 'world_nether/DIM-1/region/r.0.0.mca', 'nether');
  return server;
}

async function backupOf(serverId: string): Promise<BackupDto> {
  const res = await env.call<{ backup: BackupDto }>('POST', `/api/servers/${serverId}/backups`, {});
  expect(res.status).toBe(202);
  await env.services.backups.idle();
  return dtoOf(res.body.backup);
}

async function checked(backup: BackupDto): Promise<BackupDto> {
  expect((await verify(backup)).status).toBe(202);
  await env.services.backups.checksIdle();
  expect(await workFolders()).toEqual([]);
  return dtoOf(backup);
}

const stateOf = (backup: BackupDto) => ({ state: backup.check.state, key: backup.check.errorRef?.key ?? null });

// every file with its content and time
async function fingerprint(folder: string): Promise<string[]> {
  const names = await readdir(folder, { recursive: true, withFileTypes: true });
  const files = names.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
  return Promise.all(files.sort().map(async (file) => `${file} ${(await stat(file)).mtimeMs} ${createHash('sha256').update(await readFile(file)).digest('hex')}`));
}

const description = (over: Record<string, unknown> = {}): TarEntry => ({
  name: 'worldfoundry-backup.json',
  content: JSON.stringify({ format: 1, levelName: 'world', worlds: ['world', 'world_nether'], configItems: [], ...over }),
});

// puts another archive in place of the one of the backup, with a recorded size that fits it
async function replaceArchive(backup: BackupDto, entries: TarEntry[]): Promise<void> {
  await writeFile(archiveOf(backup), buildTarGz(entries));
  const rawBytes = entries.reduce((sum, entry) => sum + Buffer.from(entry.content ?? '').length, 0);
  await env.t.db.update(backups).set({ rawBytes }).where(eq(backups.id, backup.id));
}

describe('checking a backup', () => {
  it('finds a good one fine, and touches neither the archive nor the server', async () => {
    const server = await minecraft();
    const backup = await backupOf(server.id);
    expect(backup.check).toEqual({ progress: null, state: null, at: null, error: null, errorRef: null });
    const before = [...(await fingerprint(env.serverDir(server.id))), ...(await fingerprint(path.dirname(archiveOf(backup))))];
    events.length = 0;

    const res = await verify(backup);
    expect(res.status).toBe(202);
    expect(res.body.backup.check.progress).not.toBeNull();
    await env.services.backups.checksIdle();
    const after = await dtoOf(backup);
    expect(after.check).toMatchObject({ progress: null, state: 'ok', error: null, errorRef: null });
    expect(new Date(after.check.at ?? 0).getTime()).toBeGreaterThan(Date.now() - 60_000);

    expect([...(await fingerprint(env.serverDir(server.id))), ...(await fingerprint(path.dirname(archiveOf(backup))))]).toEqual(before);
    expect(await workFolders()).toEqual([]);
    expect(events.filter((event) => event.type === 'backup.changed').length).toBeGreaterThanOrEqual(2);
    expect(events.some((event) => event.type === 'backup.broken')).toBe(false);
  });

  it('shows that it is running, and refuses a second one', async () => {
    const backup = await backupOf((await minecraft()).id);
    const other = await backupOf((await minecraft()).id);
    hold.arm();
    await verify(backup);
    await waitFor(() => hold.reached > 0);
    expect((await dtoOf(backup)).check.progress).toBe('running');
    expect((await verify(backup)).body.error.code).toBe('BACKUP_CHECK_IN_PROGRESS');
    // only one at a time on the whole machine
    await verify(other);
    // time for a second one to begin, which must not happen
    await wait(100);
    expect((await dtoOf(other)).check.progress).toBe('waiting');
    expect(await workFolders()).toHaveLength(1);
    hold.release();
    await env.services.backups.checksIdle();
    expect((await dtoOf(backup)).check.state).toBe('ok');
    expect((await dtoOf(other)).check.state).toBe('ok');
  });

  it('does not hold the lock of the server: it can be started meanwhile', async () => {
    const server = await minecraft();
    const backup = await backupOf(server.id);
    hold.arm();
    await verify(backup);
    await waitFor(() => hold.reached > 0);
    expect((await env.call('POST', `/api/servers/${server.id}/start`)).status).toBe(200);
    await env.waitState(server.id, 'online');
    hold.release();
    await env.services.backups.checksIdle();
    expect((await dtoOf(backup)).check.state).toBe('ok');
  });

  it('refuses unfinished, unknown and missing backups', async () => {
    const backup = await backupOf((await minecraft()).id);
    expect((await verify({ ...backup, id: 'unknown' })).body.error.code).toBe('BACKUP_NOT_FOUND');
    await rm(archiveOf(backup));
    expect((await verify(backup)).body.error.code).toBe('BACKUP_FILE_MISSING');
    await env.t.db.update(backups).set({ status: 'failed' }).where(eq(backups.id, backup.id));
    expect((await verify(backup)).body.error.code).toBe('BACKUP_NOT_READY');
    expect((await dtoOf(backup)).check.state).toBeNull();
  });
});

describe('a broken archive', () => {
  const damage: Array<[string, (file: string, size: number) => Promise<void>]> = [
    ['cut off in the middle', (file, size) => truncate(file, Math.floor(size / 2))],
    // everything can be unpacked, only the checksum at the end is missing
    ['cut off in its last bytes', (file, size) => truncate(file, size - 4)],
    ['empty', (file) => truncate(file, 0)],
    ['with a changed byte in the middle', (file, size) => flip(file, Math.floor(size / 2))],
    ['with a wrong checksum', (file, size) => flip(file, size - 8)],
  ];
  async function flip(file: string, at: number): Promise<void> {
    const data = await readFile(file);
    data[at] = (data[at] as number) ^ 0xff;
    await writeFile(file, data);
  }

  it.each(damage)('%s is found', async (_name, harm) => {
    const backup = await backupOf((await minecraft()).id);
    const file = archiveOf(backup);
    await harm(file, (await stat(file)).size);
    const before = await readFile(file);
    const after = await checked(backup);
    expect(after.check.state).toBe('broken');
    expect(after.check.error).not.toBeNull();
    expect((await readFile(file)).equals(before)).toBe(true);
    expect(events.filter((event) => event.type === 'backup.broken')).toMatchObject([{ backupId: backup.id, serverId: backup.serverId }]);
    const [entry] = await env.t.db.select().from(activity).where(eq(activity.action, 'backup.broken'));
    expect(entry).toMatchObject({ serverId: backup.serverId });
    expect(JSON.stringify(entry?.detail)).toContain(backup.fileName);
  });

  it('without a valid description, or with more than it says, is found', async () => {
    const backup = await backupOf((await minecraft()).id);
    const world: TarEntry[] = [
      { name: 'world/level.dat', content: levelDat() },
      { name: 'world_nether/a', content: 'x' },
    ];
    for (const entries of [
      world,
      [{ name: 'worldfoundry-backup.json', content: '{"format":' }, ...world],
      [description({ format: 2 }), ...world],
      [description({ worlds: ['world', 'other'] }), ...world],
      [description(), ...world, { name: 'server.jar', content: 'x' }],
    ]) {
      await replaceArchive(backup, entries);
      expect(stateOf(await checked(backup))).toEqual({ state: 'broken', key: 'BACKUP_INVALID' });
    }
    await replaceArchive(backup, [description(), ...world]);
    expect(stateOf(await checked(backup))).toEqual({ state: 'ok', key: null });
  });

  it('without a world it should hold is found, by its description and by the database', async () => {
    const backup = await backupOf((await minecraft()).id);
    const world = { name: 'world/level.dat', content: levelDat() };
    await replaceArchive(backup, [description(), world]);
    const missing = await checked(backup);
    expect(stateOf(missing)).toEqual({ state: 'broken', key: 'BACKUP_CHECK_MISSING' });
    expect(missing.check.error).toContain('world_nether');
    // an archive that is right in itself but not the one that was made
    await replaceArchive(backup, [description({ worlds: ['world'] }), world]);
    expect(stateOf(await checked(backup))).toEqual({ state: 'broken', key: 'BACKUP_CHECK_MISSING' });
  });

  it('with much less or much more than was recorded is found', async () => {
    const backup = await backupOf((await minecraft()).id);
    const real = (await rowOf(backup.id))?.rawBytes as number;
    await env.t.db.update(backups).set({ rawBytes: real + 3 * 1024 ** 2 }).where(eq(backups.id, backup.id));
    expect(stateOf(await checked(backup))).toEqual({ state: 'broken', key: 'BACKUP_CHECK_INCOMPLETE' });
    await write(backup.serverId, 'world/big', Buffer.alloc(3 * 1024 ** 2));
    const big = await backupOf(backup.serverId);
    await env.t.db.update(backups).set({ rawBytes: 1000 }).where(eq(backups.id, big.id));
    expect(stateOf(await checked(big))).toEqual({ state: 'broken', key: 'ARCHIVE_TOO_LARGE' });
  });
});

describe('the main world file', () => {
  it('of Minecraft must be readable, or the copy the game falls back to', async () => {
    const backup = await backupOf((await minecraft()).id);
    const nether = { name: 'world_nether/a', content: 'x' };
    await replaceArchive(backup, [description(), nether, { name: 'world/level.dat', content: 'no NBT' }]);
    expect(stateOf(await checked(backup))).toEqual({ state: 'broken', key: 'BACKUP_CHECK_WORLD_FILE' });
    await replaceArchive(backup, [description(), nether, { name: 'world/level.dat', content: gzipSync('no NBT') }]);
    expect(stateOf(await checked(backup))).toEqual({ state: 'broken', key: 'BACKUP_CHECK_WORLD_FILE' });
    await replaceArchive(backup, [description(), nether, { name: 'world/level.dat', content: '' }, { name: 'world/level.dat_old', content: levelDat() }]);
    expect(stateOf(await checked(backup))).toEqual({ state: 'ok', key: null });
  });

  it('of Project Zomboid must be a SQLite database when it is there', async () => {
    const { checkWorldFiles } = await import('../src/backups/world-check.js');
    const root = await scratchDir('zomboid-');
    const folder = path.join(root, 'Saves', 'Multiplayer', 'servertest');
    await mkdir(folder, { recursive: true });
    const check = () => checkWorldFiles('zomboid', root, { format: 1, levelName: 'servertest', worlds: ['Saves'], configItems: [] });
    await check();
    await writeFile(path.join(folder, 'players.db'), 'SQLite format 3\0 and pages');
    await writeFile(path.join(folder, 'vehicles.db'), '');
    await check();
    await writeFile(path.join(folder, 'vehicles.db'), 'zeros instead of a database');
    await expect(check()).rejects.toMatchObject({ code: 'BACKUP_CHECK_WORLD_FILE' });
  });

  it('of ARK: Survival Ascended must be a SQLite database when it is there', async () => {
    const { checkWorldFiles } = await import('../src/backups/world-check.js');
    const root = await scratchDir('asa-');
    const folder = path.join(root, 'SavedArks', 'TheIsland_WP');
    await mkdir(folder, { recursive: true });
    const check = () => checkWorldFiles('asa', root, { format: 1, levelName: 'SavedArks', worlds: ['SavedArks'], configItems: [] });
    await check();
    await writeFile(path.join(folder, 'TheIsland_WP.ark'), 'SQLite format 3\0 and pages');
    await check();
    await writeFile(path.join(folder, 'TheIsland_WP.ark'), Buffer.alloc(100));
    await expect(check()).rejects.toMatchObject({ code: 'BACKUP_CHECK_WORLD_FILE' });
  });
});

describe('something else in place of a world file', () => {
  it('is a fault of the archive', async () => {
    const { checkWorldFiles } = await import('../src/backups/world-check.js');
    const about = (levelName: string, worlds: string[]) => ({ format: 1 as const, levelName, worlds, configItems: [] });
    const fault = { code: 'BACKUP_CHECK_WORLD_FILE' };
    const root = await scratchDir('kinds-');
    // a folder, also when the older copy is good
    await mkdir(path.join(root, 'world', 'level.dat'), { recursive: true });
    await writeFile(path.join(root, 'world', 'level.dat_old'), levelDat());
    await expect(checkWorldFiles('minecraft', root, about('world', ['world']))).rejects.toMatchObject(fault);
    await mkdir(path.join(root, 'SavedArks', 'Map', 'Map.ark'), { recursive: true });
    await expect(checkWorldFiles('asa', root, about('SavedArks', ['SavedArks']))).rejects.toMatchObject(fault);
    await mkdir(path.join(root, 'Saves', 'Multiplayer', 'one', 'players.db'), { recursive: true });
    await expect(checkWorldFiles('zomboid', root, about('one', ['Saves']))).rejects.toMatchObject(fault);
    // a file where the folder of the profile belongs
    await writeFile(path.join(root, 'Saves', 'Multiplayer', 'two'), 'x');
    await expect(checkWorldFiles('zomboid', root, about('two', ['Saves']))).rejects.toMatchObject(fault);
  });

  it('is not missed in an ASA backup that holds only settings', async () => {
    const { checkWorldFiles } = await import('../src/backups/world-check.js');
    const root = await scratchDir('asa-config-');
    await mkdir(path.join(root, 'Config'));
    await checkWorldFiles('asa', root, { format: 1, levelName: 'SavedArks', worlds: [], configItems: ['Config'] });
  });
});

describe('reading the archive', () => {
  const limits = { maxBytes: 1e6, maxEntries: 10, complete: true };

  it.skipIf(process.platform !== 'linux')('has closed it when the unpacking ends, well or not', async () => {
    const dir = await scratchDir('handle-');
    // at once: a file that is closed a moment later is what Windows would not delete
    const open = (file: string): boolean =>
      readdirSync('/proc/self/fd').some((name) => {
        try {
          return readlinkSync(`/proc/self/fd/${name}`) === file;
        } catch {
          return false;
        }
      });
    // larger than what is read ahead, so that it is still open when the unpacking is ended early
    const file = path.join(dir, 'a.tar.gz');
    await writeFile(file, buildTarGz([{ name: 'a', content: randomBytes(900_000) }]));
    let seen = false;
    const stop = async (): Promise<void> => {
      seen ||= open(file);
      throw new Error('stop');
    };
    // looked at in the moment it ends
    const after = (work: Promise<unknown>): Promise<boolean> => work.then(() => open(file), () => open(file));
    expect(await after(extractTarGz(file, path.join(dir, 'stopped'), { ...limits, pace: stop }))).toBe(false);
    expect(seen).toBe(true);
    expect(await after(extractTarGz(file, path.join(dir, 'whole'), limits))).toBe(false);
  });

  it('does not read endless data behind the last entry', async () => {
    const dir = await scratchDir('trailer-');
    const file = path.join(dir, 'a.tar.gz');
    const tar = buildTar([{ name: 'a', content: 'x' }]);
    await writeFile(file, gzipSync(Buffer.concat([tar, Buffer.alloc(100_000)])));
    await extractTarGz(file, path.join(dir, 'padded'), limits);
    await writeFile(file, gzipSync(Buffer.concat([tar, Buffer.alloc(3 * 1024 ** 2)])));
    await expect(extractTarGz(file, path.join(dir, 'endless'), limits)).rejects.toMatchObject({ code: 'ARCHIVE_TOO_LARGE' });
  });
});

describe('a check that cannot be made', () => {
  // free space as the checks see it
  let free: number;
  beforeEach(async () => {
    await env.close();
    free = PLENTY;
    await setup({ freeSpace: async (dir) => (dir.endsWith('backup-checks') ? free : PLENTY) });
  });

  it('is refused by hand without enough space, and changes nothing', async () => {
    const backup = await backupOf((await minecraft()).id);
    free = 10 * 1024 ** 2;
    const res = await verify(backup);
    expect(res.status).toBe(507);
    expect(res.body.error.code).toBe('DISK_FULL');
    expect((await dtoOf(backup)).check.state).toBeNull();
  });

  it('says so when its turn comes, and keeps an earlier result', async () => {
    const backup = await backupOf((await minecraft()).id);
    free = 10 * 1024 ** 2;
    await env.services.backups.setCheckSettings({ automatic: true });
    const run = async (): Promise<BackupDto> => {
      // the way of a scheduled backup, which does not look at the space beforehand
      await (env.services.backups as unknown as { checks: { afterScheduled(row: BackupDto): Promise<void> } }).checks.afterScheduled(backup);
      await env.services.backups.checksIdle();
      return dtoOf(backup);
    };
    expect(stateOf(await run())).toEqual({ state: 'failed', key: 'DISK_FULL' });
    free = PLENTY;
    const good = await run();
    expect(good.check).toMatchObject({ state: 'ok', error: null });
    free = 10 * 1024 ** 2;
    expect((await run()).check).toEqual(good.check);
    free = PLENTY;
    await truncate(archiveOf(backup), 50);
    const broken = await run();
    expect(broken.check.state).toBe('broken');
    free = 10 * 1024 ** 2;
    expect((await run()).check).toEqual(broken.check);
    expect(events.filter((event) => event.type === 'backup.broken')).toHaveLength(1);
  });

  describe('because of the settings of the server', () => {
    const settings = (port: number, content = 'settings'): TarEntry => ({ name: `ServerSettings.${port}.sav`, content });
    const save: TarEntry = { name: 'server/Factory.sav', content: 'save' };
    const about = (items: string[], worlds = ['server']): TarEntry => description({ levelName: 'server', worlds, configItems: items });

    async function satisfactory(entries: TarEntry[]): Promise<BackupDto> {
      const server = await env.addServer({ game: 'satisfactory', port: 7778 });
      const backup = await backupOf((await minecraft()).id);
      const target = path.join(env.config.dataDir, 'backups', server.id);
      await mkdir(target, { recursive: true });
      await cp(archiveOf(backup), path.join(target, backup.fileName));
      await env.t.db.update(backups).set({ serverId: server.id, levelName: 'server', worlds: '["server"]' }).where(eq(backups.id, backup.id));
      const moved = { ...backup, serverId: server.id };
      await replaceArchive(moved, entries);
      return moved;
    }

    it('is told apart from a broken archive: Satisfactory settings of another port', async () => {
      const item = 'ServerSettings.7777.sav';
      const backup = await satisfactory([about([item]), save, settings(7777)]);
      expect(stateOf(await checked(backup))).toEqual({ state: 'failed', key: 'BACKUP_CHECK_SETTINGS' });
      for (const [entries, key] of [
        // named, but not there; and a world that is not there
        [[about([item]), save], 'BACKUP_CHECK_MISSING'],
        [[about([item]), settings(7777)], 'BACKUP_CHECK_MISSING'],
        // not one of the files the game takes with any port
        [[about(['server.jar']), save, { name: 'server.jar', content: 'x' }], 'BACKUP_INVALID'],
        [[about([item, 'server.jar']), save, settings(7777), { name: 'server.jar', content: 'x' }], 'BACKUP_INVALID'],
        [[about(['bogus.cfg']), save], 'BACKUP_INVALID'],
      ] as Array<[TarEntry[], string]>) {
        await replaceArchive(backup, entries);
        expect(stateOf(await checked(backup))).toEqual({ state: 'broken', key });
      }
      await replaceArchive(backup, [about(['ServerSettings.7778.sav']), save, settings(7778)]);
      expect(stateOf(await checked(backup))).toEqual({ state: 'ok', key: null });
    });

    it('is no way out for the other games', async () => {
      const backup = await backupOf((await minecraft()).id);
      const world: TarEntry[] = [{ name: 'world/level.dat', content: levelDat() }, { name: 'world_nether/a', content: 'x' }];
      await replaceArchive(backup, [description({ configItems: ['ServerSettings.7777.sav'] }), ...world, settings(7777)]);
      expect(stateOf(await checked(backup))).toEqual({ state: 'broken', key: 'BACKUP_INVALID' });
    });
  });
});

describe('what ends a check', () => {
  async function held(): Promise<BackupDto> {
    const backup = await backupOf((await minecraft()).id);
    hold.arm();
    await verify(backup);
    await waitFor(() => hold.reached > 0);
    expect(await workFolders()).toHaveLength(1);
    return backup;
  }

  it('deleting the backup', async () => {
    const backup = await held();
    const deleted = env.call('DELETE', `/api/servers/${backup.serverId}/backups/${backup.id}`);
    await toldToEnd();
    // the archive stays until the check has let go of it
    expect((await stat(archiveOf(backup))).isFile()).toBe(true);
    hold.release();
    expect((await deleted).status).toBe(200);
    expect(await workFolders()).toEqual([]);
    expect(await listOf(backup.serverId)).toEqual([]);
    await expect(stat(archiveOf(backup))).rejects.toMatchObject({ code: 'ENOENT' });
    await env.services.backups.checksIdle();
  });

  it('the retention, which deletes the backup afterwards', async () => {
    const backup = await held();
    await env.t.db.update(backups).set({ kind: 'auto' }).where(eq(backups.id, backup.id));
    const { id: _id, ...rest } = (await rowOf(backup.id)) as Backup;
    await env.t.db.insert(backups).values({ ...rest, id: 'newer', fileName: 'newer.tar.gz', createdAt: new Date(Date.now() + 1000) });
    const pruned = env.call('PATCH', `/api/servers/${backup.serverId}/backups/schedule`, { keepLast: 1 });
    await toldToEnd();
    expect((await stat(archiveOf(backup))).isFile()).toBe(true);
    hold.release();
    expect((await pruned).status).toBe(200);
    expect((await listOf(backup.serverId)).map((entry) => entry.id)).toEqual(['newer']);
    expect(await workFolders()).toEqual([]);
    await env.services.backups.checksIdle();
  });

  it('restoring the backup, which works', async () => {
    const backup = await held();
    await write(backup.serverId, 'world/region/r.0.0.mca', 'changed');
    const restored = env.call('POST', `/api/servers/${backup.serverId}/backups/${backup.id}/restore`);
    await toldToEnd();
    hold.release();
    expect((await restored).status).toBe(200);
    expect(await readFile(path.join(env.serverDir(backup.serverId), 'world', 'region', 'r.0.0.mca'), 'utf8')).not.toBe('changed');
    await env.services.backups.checksIdle();
    expect(stateOf(await dtoOf(backup))).toEqual({ state: 'failed', key: 'BACKUP_CHECK_ENDED' });
    expect(await workFolders()).toEqual([]);
  });

  it('the end of the application, without a wrong result', async () => {
    const backup = await held();
    const done = env.services.backups.shutdown(5000);
    hold.release();
    await done;
    expect(await workFolders()).toEqual([]);
    const row = await rowOf(backup.id);
    expect(row).toMatchObject({ checkState: 'failed' });
    expect(row?.checkErrorRef).toContain('BACKUP_CHECK_SHUTDOWN');
    expect((await verify(backup)).status).toBe(503);
  });

  it('and none starts until the backup is deleted', async () => {
    const backup = await held();
    const deleted = env.call('DELETE', `/api/servers/${backup.serverId}/backups/${backup.id}`);
    await toldToEnd();
    const refused = await verify(backup);
    expect([refused.status, refused.body.error.code]).toEqual([409, 'SERVER_BUSY']);
    hold.release();
    expect((await deleted).status).toBe(200);
    expect((await verify(backup)).status).toBe(404);
  });

  it('is told for a waiting one too', async () => {
    const first = await backupOf((await minecraft()).id);
    const waiting = await backupOf((await minecraft()).id);
    hold.arm();
    await verify(first);
    await waitFor(() => hold.reached > 0);
    await verify(waiting);
    expect((await dtoOf(waiting)).check.progress).toBe('waiting');
    events.length = 0;
    const restored = env.call('POST', `/api/servers/${waiting.serverId}/backups/${waiting.id}/restore`);
    await waitFor(() => events.some((event) => event.type === 'backup.changed' && event.backupId === waiting.id));
    expect((await dtoOf(waiting)).check.progress).toBeNull();
    hold.release();
    expect((await restored).status).toBe(200);
    await env.services.backups.checksIdle();
    expect((await dtoOf(waiting)).check.state).toBeNull();
  });

  it('the end of the application at once, also while it waits for backups', async () => {
    const backup = await backupOf((await minecraft()).id);
    inner().checks.options.pollMs = 60_000;
    let finish = (): void => undefined;
    const writing = inner().jobs.whileWriting(() => new Promise<void>((resolve) => (finish = resolve)));
    await verify(backup);
    expect((await dtoOf(backup)).check.progress).toBe('waiting');
    env.services.backups.stopChecks();
    await env.services.backups.checksIdle();
    finish();
    await writing;
    expect((await dtoOf(backup)).check).toMatchObject({ progress: null, state: null });
  });

  it('backups that never stop coming, after some tries', async () => {
    const backup = await held();
    const other = await minecraft();
    for (let round = 1; round <= 5; round++) {
      await waitFor(() => hold.reached >= round);
      const created = env.call('POST', `/api/servers/${other.id}/backups`, {});
      await toldToEnd();
      hold.release();
      if (round < 5) hold.arm();
      expect((await created).status).toBe(202);
      await env.services.backups.idle();
    }
    await env.services.backups.checksIdle();
    expect(stateOf(await dtoOf(backup))).toEqual({ state: 'failed', key: 'BACKUP_CHECK_GAVE_WAY' });
    expect(await workFolders()).toEqual([]);
    // the button tries again
    expect((await checked(backup)).check.state).toBe('ok');
  });

  it('another backup only delays it', async () => {
    const backup = await held();
    const other = await minecraft();
    const created = await env.call<{ backup: BackupDto }>('POST', `/api/servers/${other.id}/backups`, {});
    expect(created.status).toBe(202);
    await toldToEnd();
    hold.release();
    await env.services.backups.idle();
    expect((await dtoOf(created.body.backup)).status).toBe('ok');
    await env.services.backups.checksIdle();
    expect(stateOf(await dtoOf(backup))).toEqual({ state: 'ok', key: null });
    expect(await workFolders()).toEqual([]);
  });

  it('an export only delays it, and has the space the check had taken', async () => {
    await env.close();
    await setup({ freeSpace: async (dir) => (!dir.endsWith('backup-checks') && (await workFolders()).length > 0 ? 1024 : PLENTY) });
    const backup = await held();
    const other = await minecraft();
    const started = env.call<{ export: { id: string } }>('POST', `/api/servers/${other.id}/exports`, {});
    await toldToEnd();
    hold.release();
    const { status, body } = await started;
    expect(status).toBe(202);
    const done = await waitFor(async () => {
      const job = (await env.call<{ export: { status: string; error: unknown } }>('GET', `/api/exports/${body.export.id}`)).body.export;
      return job.status === 'running' ? undefined : job;
    });
    expect(done).toMatchObject({ status: 'ready', error: null });
    await env.services.backups.checksIdle();
    expect(stateOf(await dtoOf(backup))).toEqual({ state: 'ok', key: null });
  });

  it('a crash: the next start deletes what was left behind', async () => {
    await env.close();
    let left = '';
    await setup({
      prepare: async ({ config }) => {
        left = path.join(config.dataDir, 'tmp', 'backup-checks', 'left-over');
        await mkdir(path.join(left, 'world'), { recursive: true });
        await writeFile(path.join(left, 'world', 'level.dat'), 'x');
      },
    });
    await env.services.leftovers.idle();
    await waitFor(async () => (await workFolders()).length === 0);
    await expect(stat(left)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('scheduled backups', () => {
  const sent: string[] = [];
  let since: number;
  let server: Server;

  beforeEach(async () => {
    await env.close();
    sent.length = 0;
    await setup({
      checkScheduledBackups: true,
      notifyFetch: (async (_url: unknown, init?: RequestInit) => {
        sent.push(String(init?.body));
        return new Response('{}');
      }),
    });
    server = await minecraft();
    await env.call('PATCH', `/api/servers/${server.id}/backups/schedule`, { intervalHours: 1, keepLast: 2 });
    since = (await env.row(server.id))?.backupScheduleSince?.getTime() as number;
  });

  const autos = async (): Promise<BackupDto[]> => (await listOf(server.id)).filter((entry) => entry.kind === 'auto');
  async function next(hours: number, change = true): Promise<number> {
    await wait(20);
    if (change) await write(server.id, 'world/region/r.1.0.mca', `state-${hours}`);
    const made = await env.services.backupScheduler.tick(since + hours * HOUR + 1000);
    await env.services.backups.checksIdle();
    return made;
  }
  const mark = (id: string, checkState: 'ok' | 'broken') => env.t.db.update(backups).set({ checkState }).where(eq(backups.id, id));

  it('are checked by themselves; a good result makes no notification', async () => {
    const target = await env.call('POST', '/api/system/notifications/targets', { name: 'Hook', url: 'https://hooks.example/x' });
    expect(target.status).toBe(201);
    expect(await next(1)).toBe(1);
    expect((await autos()).map((entry) => entry.check.state)).toEqual(['ok']);
    // time for a message to be sent, which must not happen
    await wait(200);
    expect(sent).toEqual([]);

    // the next one saves a damaged world
    await write(server.id, 'world/level.dat', 'damaged');
    expect(await next(3)).toBe(1);
    expect((await autos()).map((entry) => entry.check.state)).toEqual(['broken', 'ok']);
    await waitFor(() => sent.length > 0);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('is broken');
  });

  it('are not checked when that is switched off, nor are backups made by hand', async () => {
    await backupOf(server.id);
    await env.services.backups.checksIdle();
    expect((await listOf(server.id))[0]?.check.state).toBeNull();
    expect((await env.call<BackupCheckSettings>('PUT', '/api/system/backup-check', { automatic: false })).body).toEqual({ automatic: false });
    expect(await next(1)).toBe(1);
    expect((await autos())[0]?.check).toMatchObject({ state: null, progress: null });
  });

  it('lose the broken ones first, so that a good one stays', async () => {
    await env.services.backups.setCheckSettings({ automatic: false });
    await next(1);
    const [good] = await autos();
    await next(3);
    const [second] = await autos();
    await mark(good?.id as string, 'ok');
    await mark(second?.id as string, 'broken');
    await next(5);
    const kept = (await autos()).map((entry) => entry.id);
    expect(kept).toHaveLength(2);
    expect(kept).toContain(good?.id);
    expect(kept).not.toContain(second?.id);
  });

  it('keep the good one while every newer one is broken', async () => {
    await next(1);
    const [good] = await autos();
    await write(server.id, 'world/level.dat', 'damaged');
    for (const hours of [3, 5, 7]) await next(hours);
    const kept = await autos();
    expect(kept).toHaveLength(2);
    expect(kept.map((entry) => entry.check.state)).toEqual(['broken', 'ok']);
    expect(kept[1]?.id).toBe(good?.id);
  });

  it.each([1, 3])('are not made again for a damaged world that does not change (keep %i)', async (keepLast) => {
    await env.call('PATCH', `/api/servers/${server.id}/backups/schedule`, { keepLast });
    // a full list first
    for (let index = 0; index < keepLast; index++) expect(await next(1 + index * 2)).toBe(1);
    await write(server.id, 'world/level.dat', 'damaged');
    expect(await next(11)).toBe(1);
    const before = (await autos()).map((entry) => entry.id);
    for (const hours of [13, 15, 17, 19]) expect(await next(hours, false)).toBe(0);
    expect((await autos()).map((entry) => entry.id)).toEqual(before);
    expect(events.filter((event) => event.type === 'backup.broken')).toHaveLength(1);
  });

  it('replace the good one last when the disk has no room for one more', async () => {
    await env.close();
    let folder = '';
    let most = 2;
    // full as soon as there are so many archives
    await setup({
      checkScheduledBackups: true,
      freeSpace: async () => ((await readdir(folder).catch(() => [])).filter((name) => name.includes('-auto-')).length >= most ? 1024 : PLENTY),
    });
    server = await minecraft();
    folder = path.join(env.config.dataDir, 'backups', server.id);
    await env.call('PATCH', `/api/servers/${server.id}/backups/schedule`, { intervalHours: 1, keepLast: 2 });
    since = (await env.row(server.id))?.backupScheduleSince?.getTime() as number;
    await next(1);
    const [good] = await autos();
    await next(3);
    // no room to check the second one
    expect((await autos()).map((entry) => entry.check.state)).toEqual(['failed', 'ok']);
    const [second] = await autos();
    await next(5);
    const kept = (await autos()).filter((entry) => entry.status === 'ok').map((entry) => entry.id);
    expect(kept).toHaveLength(2);
    expect(kept).toContain(good?.id);
    expect(kept).not.toContain(second?.id);

    most = 1;
    await env.call('PATCH', `/api/servers/${server.id}/backups/schedule`, { keepLast: 1 });
    await next(7);
    const last = (await autos()).filter((entry) => entry.status === 'ok');
    expect(last).toHaveLength(1);
    expect(kept).not.toContain(last[0]?.id);
  });

  describe('with one to keep', () => {
    beforeEach(async () => {
      await env.call('PATCH', `/api/servers/${server.id}/backups/schedule`, { keepLast: 1 });
    });

    it('keep the good one beside a broken one, until the next is fine', async () => {
      await next(1);
      const [good] = await autos();
      await write(server.id, 'world/level.dat', 'damaged');
      for (const hours of [3, 5, 7]) {
        await next(hours);
        const kept = await autos();
        expect(kept.map((entry) => entry.check.state)).toEqual(['broken', 'ok']);
        expect(kept[1]?.id).toBe(good?.id);
      }
      await write(server.id, 'world/level.dat', levelDat());
      await next(9);
      const last = await autos();
      expect(last.map((entry) => entry.check.state)).toEqual(['ok']);
      expect(last[0]?.id).not.toBe(good?.id);
    });

    it('keep the good one until the new one was checked', async () => {
      await next(1);
      const [good] = await autos();
      await wait(20);
      await write(server.id, 'world/region/r.2.0.mca', 'more');
      hold.arm();
      expect(await env.services.backupScheduler.tick(since + 3 * HOUR)).toBe(1);
      expect(await autos()).toHaveLength(2);
      expect((await autos())[1]?.id).toBe(good?.id);
      hold.release();
      await env.services.backups.checksIdle();
      expect((await autos()).map((entry) => entry.check.state)).toEqual(['ok']);
      expect((await autos())[0]?.id).not.toBe(good?.id);
    });

    describe('and the end of the application right after a good check', () => {
      // the good one from before, and a newer one whose check is held
      async function two(): Promise<BackupDto> {
        await next(1);
        const [old] = await autos();
        await wait(20);
        await write(server.id, 'world/region/r.2.0.mca', 'more');
        hold.arm();
        expect(await env.services.backupScheduler.tick(since + 3 * HOUR)).toBe(1);
        await waitFor(() => hold.reached > 0);
        return old as BackupDto;
      }
      const present = async (backup: BackupDto): Promise<[boolean, boolean]> => [
        (await rowOf(backup.id)) !== undefined,
        await stat(archiveOf(backup)).then(
          () => true,
          () => false,
        ),
      ];

      it('wait for the old one that is being deleted', async () => {
        const old = await two();
        let begun = false;
        let goOn = (): void => undefined;
        const gate = new Promise<void>((resolve) => (goOn = resolve));
        const { records } = inner();
        const { withoutCheck } = records;
        records.withoutCheck = async (id, task) => {
          begun = true;
          await gate;
          return withoutCheck(id, task);
        };
        hold.release();
        await waitFor(() => begun);
        let over = false;
        const end = env.services.backups.shutdown(10_000).then(() => (over = true));
        // time for a shutdown that does not wait
        await wait(100);
        const early = over;
        goOn();
        await end;
        expect(early).toBe(false);
        expect(await present(old)).toEqual([false, false]);
      });

      it('begin no deletion after it', async () => {
        const old = await two();
        let unlock = (): void => undefined;
        const locked = env.services.lock.run(server.id, () => new Promise<void>((resolve) => (unlock = resolve)));
        hold.release();
        // the check is over, what follows it waits for the lock
        await waitFor(async () => (await autos())[0]?.check.state === 'ok' && inner().checks.current === null);
        const end = env.services.backups.shutdown(10_000);
        unlock();
        await Promise.all([end, locked]);
        expect(await present(old)).toEqual([true, true]);
      });
    });

    it('keep only the newest when they are not checked', async () => {
      await next(1);
      expect((await autos())[0]?.check.state).toBe('ok');
      await env.services.backups.setCheckSettings({ automatic: false });
      await next(3);
      expect((await autos()).map((entry) => entry.check.state)).toEqual([null]);
    });
  });
});

describe('who may do what', () => {
  it('operators check the backups of their servers, only owners see and change the setting', async () => {
    await env.close();
    const token = 'owner-secret-token-123';
    await setup({ authToken: token });
    const owner = { authorization: `Bearer ${token}` };
    const mine = await minecraft();
    const other = await minecraft();
    const make = async (serverId: string): Promise<BackupDto> => {
      const res = await env.call<{ backup: BackupDto }>('POST', `/api/servers/${serverId}/backups`, {}, owner);
      await env.services.backups.idle();
      return res.body.backup;
    };
    const backup = await make(mine.id);
    const foreign = await make(other.id);
    const login = async (name: string, role: string): Promise<Record<string, string>> => {
      await env.call('POST', '/api/auth/users', { name, password: `${name}-password-1`, role, servers: [mine.id] }, owner);
      const cookie = (await env.call('POST', '/api/auth/login', { username: name, password: `${name}-password-1` })).headers['set-cookie'];
      return { cookie: String(Array.isArray(cookie) ? cookie[0] : cookie).split(';')[0] ?? '' };
    };
    const operator = await login('Operator', 'operator');
    const guest = await login('Guest', 'guest');

    expect((await verify(backup, guest)).status).toBe(403);
    expect((await verify(foreign, operator)).status).toBe(403);
    expect((await verify(backup)).status).toBe(401);
    expect((await verify(backup, operator)).status).toBe(202);
    await env.services.backups.checksIdle();
    expect((await rowOf(backup.id))?.checkState).toBe('ok');

    for (const who of [operator, guest]) {
      expect((await env.call('GET', '/api/system/backup-check', undefined, who)).status).toBe(403);
      expect((await env.call('PUT', '/api/system/backup-check', { automatic: true }, who)).status).toBe(403);
    }
    expect((await env.call('PUT', '/api/system/backup-check', { automatic: 'yes' }, owner)).status).toBe(400);
    expect((await env.call('PUT', '/api/system/backup-check', { automatic: true }, owner)).body).toEqual({ automatic: true });
  });

  it('is on until it is switched off', async () => {
    await env.close();
    await setup({ checkScheduledBackups: true });
    expect((await env.call('GET', '/api/system/backup-check')).body).toEqual({ automatic: true });
  });
});

describe('backups from elsewhere', () => {
  it('from before this version stay as they are and count as not checked', async () => {
    const dir = await scratchDir('check-upgrade-');
    const before = path.join(dir, 'migrations');
    await mkdir(path.join(before, 'meta'), { recursive: true });
    const journal = JSON.parse(await readFile(path.join(MIGRATIONS_FOLDER, 'meta', '_journal.json'), 'utf8')) as { entries: Array<{ idx: number; tag: string }> };
    const entries = journal.entries.filter((entry) => entry.idx < 21);
    for (const entry of entries) await cp(path.join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), path.join(before, `${entry.tag}.sql`));
    await writeFile(path.join(before, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }));
    const handle = await openDb(path.join(dir, 'worldfoundry.db'));
    try {
      await migrate(handle.db, { migrationsFolder: before });
      const now = Date.now();
      await handle.client.execute({
        sql: `INSERT INTO servers (id, name, loader, mc_version, install_state, port, min_ram_mb, max_ram_mb, use_aikar_flags, extra_jvm_args, eula_accepted, created_at, updated_at)
              VALUES ('s-1', 'Old', 'vanilla', '1.21.1', 'installed', 25571, 1024, 2048, 0, '', 1, ?, ?)`,
        args: [now, now],
      });
      await handle.client.execute({
        sql: `INSERT INTO backups (id, server_id, kind, status, file_name, size_bytes, raw_bytes, level_name, worlds, note, created_at) VALUES ('b-1', 's-1', 'auto', 'ok', 'x.tar.gz', 5, 9, 'world', '["world"]', 'Kept', ?)`,
        args: [now],
      });
      await runMigrations(handle.db);
      expect(await handle.db.select().from(backups)).toMatchObject([
        { id: 'b-1', serverId: 's-1', kind: 'auto', status: 'ok', fileName: 'x.tar.gz', sizeBytes: 5, rawBytes: 9, note: 'Kept', checkState: null, checkError: null, checkErrorRef: null, checkedAt: null },
      ]);
    } finally {
      handle.close();
    }
  });

  it('brought back from the backup target are not checked, also when they replace a checked one', async () => {
    const server = await minecraft();
    const backup = await backupOf(server.id);
    expect((await checked(backup)).check.state).toBe('ok');
    const part = path.join(path.dirname(archiveOf(backup)), 'copy.part');
    await cp(archiveOf(backup), part);
    await rm(archiveOf(backup));
    const adopted = await env.services.backups.adoptArchive(server.id, part, { fileName: backup.fileName, createdAt: new Date(backup.createdAt), note: msg('BACKUP_FINISHED') }, () => undefined);
    expect(adopted.check).toMatchObject({ state: null, at: null, progress: null });
    const [row] = await env.t.db.select().from(backups).where(and(eq(backups.serverId, server.id), eq(backups.fileName, backup.fileName)));
    expect(row?.checkState).toBeNull();
    expect((await checked(adopted)).check.state).toBe('ok');
  });
});

it('the recorded size of a running world is the one of the copy that is archived', async () => {
  const dir = await scratchDir('stage-');
  const file = path.join(dir, 'level.dat');
  await writeFile(file, 'x'.repeat(50));
  // it had 20 bytes when the files were listed
  const collected: Collected = {
    fileCount: 1,
    sources: [{ kind: 'file', name: 'world/level.dat', file, size: 20, mtimeMs: 0, mode: 0o644 }],
    worlds: ['world'],
    configItems: [],
    rawBytes: 20,
    skipped: [],
  };
  const stage = await stageFiles(collected, { serversDir: dir, backupId: 'b-1', freeSpace: async () => PLENTY, checkpoint: () => undefined });
  expect(stage?.collected.rawBytes).toBe(50);
});
