import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// what a running server does the moment WorldFoundry copies a file aside
const game = vi.hoisted(() => ({
  onCopy: null as (() => Promise<void>) | null,
  // before WorldFoundry lists, moves or removes a folder
  onList: null as ((folder: string) => Promise<void>) | null,
  onMove: null as (() => Promise<void>) | null,
  onRemove: null as ((folder: string) => Promise<void>) | null,
  // the file system does not record when a folder was made
  noBirthtime: false,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    copyFile: async (...args: Parameters<typeof actual.copyFile>) => {
      const act = game.onCopy;
      game.onCopy = null;
      await act?.();
      return actual.copyFile(...args);
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (game.noBirthtime) {
        const stat = handle.stat.bind(handle);
        handle.stat = (async () => Object.assign(await stat(), { birthtimeMs: 0 })) as typeof handle.stat;
      }
      return handle;
    },
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      await game.onList?.(String(args[0]));
      return actual.readdir(...args);
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      await game.onMove?.();
      return actual.rename(...args);
    },
    rmdir: async (...args: Parameters<typeof actual.rmdir>) => {
      await game.onRemove?.(String(args[0]));
      return actual.rmdir(...args);
    },
  };
});

import { execFileSync, spawn } from 'node:child_process';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { extractTarGz, writeTarGz } from '../src/archive/tar.js';
import { writeZip } from '../src/archive/zip-writer.js';
import { collectSources, snapshotSmallFiles } from '../src/backups/world.js';
import type { BackupDto, BackupListResponse } from '../src/contract.js';
import { removeFromServer, ServerFileReader } from '../src/lib/server-files.js';
import { servers } from '../src/db/schema.js';
import { ServerEnv, freePort, scratchDir, waitFor, type EnvOptions } from './server-env.js';

// A running server exchanges files and folders for links while WorldFoundry works on them: the check at the beginning
// is not enough. Every exchange happens at a fixed point of the work.
const OUTSIDE = { statusCode: 409, code: 'SERVER_FILE_OUTSIDE' };
const exchange = async (place: string, target: string): Promise<void> => {
  await rename(place, `${place}.away`);
  await symlink(target, place);
};
const put = async (file: string, data: string | Buffer): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, data);
};

describe.skipIf(process.platform === 'win32')('files exchanged after the list of a world was made', () => {
  let dir: string;
  let outside: string;
  let out: string;
  beforeEach(async () => {
    [dir, outside, out] = [await scratchDir('wf-live-'), await scratchDir('wf-live-outside-'), await scratchDir('wf-live-out-')];
    await put(path.join(dir, 'world', 'region', 'r.0.0.mca'), 'region');
    await put(path.join(dir, 'world', 'level.dat'), 'level');
    await put(path.join(outside, 'r.0.0.mca'), 'secret');
    await put(path.join(outside, 'level.dat'), 'secret');
  });

  it.each(['file', 'folder'])('are not archived through a link in the place of a %s', async (kind) => {
    const { sources } = await collectSources(dir, 'world', false);
    const region = path.join(dir, 'world', 'region');
    await (kind === 'file' ? exchange(path.join(region, 'r.0.0.mca'), path.join(outside, 'r.0.0.mca')) : exchange(region, outside));
    await expect(writeTarGz(path.join(out, 'a.tar.gz'), sources)).rejects.toMatchObject(OUTSIDE);
    await expect(writeZip(path.join(out, 'a.zip'), sources)).rejects.toMatchObject(OUTSIDE);
  });

  it('are not archived when only a later file of the same folder is exchanged', async () => {
    await put(path.join(dir, 'world', 'region', 'r.0.1.mca'), 'region');
    const { sources } = await collectSources(dir, 'world', false);
    // the archive asks before each entry: the first region file is written, the next one is about to be opened
    let entry = 0;
    async function* playing(): AsyncGenerator<(typeof sources)[number]> {
      for (const source of sources) {
        if (source.name.endsWith('r.0.1.mca')) {
          entry++;
          await exchange(path.join(dir, 'world', 'region', 'r.0.1.mca'), path.join(outside, 'r.0.0.mca'));
        }
        yield source;
      }
    }
    await expect(writeTarGz(path.join(out, 'a.tar.gz'), playing())).rejects.toMatchObject(OUTSIDE);
    expect(entry).toBe(1);
  });

  it('are left out of the files read into memory, and reported', async () => {
    const collected = await collectSources(dir, 'world', false);
    await exchange(path.join(dir, 'world', 'level.dat'), path.join(outside, 'level.dat'));
    const refused: string[] = [];
    const snap = await snapshotSmallFiles(collected, undefined, undefined, (name) => refused.push(name));
    expect(snap.sources.map((source) => source.name)).toEqual(['world', 'world/region', 'world/region/r.0.0.mca']);
    expect(refused).toEqual(['world/level.dat']);
    expect(snap.skipped).toEqual(['world/level.dat']);
    expect(snap.fileCount).toBe(1);
  });

  it('do not stop the work when a pipe is in their place', async () => {
    const collected = await collectSources(dir, 'world', false);
    for (const name of ['level.dat', path.join('region', 'r.0.0.mca')]) {
      await rm(path.join(dir, 'world', name));
      execFileSync('mkfifo', [path.join(dir, 'world', name)]);
    }
    expect((await snapshotSmallFiles(collected)).skipped).toEqual(['world/level.dat']);
    await expect(writeTarGz(path.join(out, 'a.tar.gz'), collected.sources)).rejects.toMatchObject({ code: 'SERVER_FILE_IRREGULAR' });
    await expect(writeZip(path.join(out, 'a.zip'), collected.sources)).rejects.toMatchObject({ code: 'SERVER_FILE_IRREGULAR' });
  });
});

describe.skipIf(process.platform === 'win32')('the backup of a running server', () => {
  let env: ServerEnv;
  let outside: string;
  // called when the free space for the copy is looked at: the list exists, nothing is copied yet
  let beforeCopy: (() => Promise<void>) | null = null;
  beforeEach(async () => {
    outside = await scratchDir('wf-live-outside-');
    env = await ServerEnv.create({
      saveTimings: { saveOffMs: 1000, flushMs: 3000, saveOnMs: 1000 },
      freeSpace: async (folder) => {
        // the list of backups asks as well, for another folder
        if (folder.startsWith(env.config.serversDir) && beforeCopy !== null) {
          const act = beforeCopy;
          beforeCopy = null;
          await act();
        }
        return 1e12;
      },
    });
  });
  afterEach(async () => {
    beforeCopy = null;
    game.onCopy = null;
    await env.close();
  });

  let id = '';
  const online = async (): Promise<string> => {
    ({ id } = await env.addServer());
    const dir = env.serverDir(id);
    await put(path.join(dir, 'world', 'level.dat'), 'level');
    for (const name of ['r.0.0.mca', 'r.0.1.mca', 'r.0.2.mca']) await put(path.join(dir, 'world', 'region', name), 'region');
    await env.call('POST', `/api/servers/${id}/start`);
    await env.waitState(id, 'online');
    return dir;
  };
  const backup = async (): Promise<BackupDto> => {
    expect((await env.call('POST', `/api/servers/${id}/backups`, {})).status).toBeLessThan(300);
    return waitFor(async () => {
      const { backups } = (await env.call<BackupListResponse>('GET', `/api/servers/${id}/backups`)).body;
      return backups[0] !== undefined && backups[0].status !== 'running' ? backups[0] : undefined;
    }, 10_000);
  };

  it('fails when a file became a link to outside, and saving is switched on again', async () => {
    const dir = await online();
    await put(path.join(outside, 'secret.key'), 'secret');
    beforeCopy = () => exchange(path.join(dir, 'world', 'region', 'r.0.1.mca'), path.join(outside, 'secret.key'));
    expect(await backup()).toMatchObject({ status: 'failed', error: expect.stringContaining('leads out of the server folder') as string });
    expect(beforeCopy).toBeNull();
    expect(env.services.manager.history(id).map((line) => line.text)).toContain('save-on');
    expect((await readdir(env.config.serversDir)).filter((name) => name.startsWith('.'))).toEqual([]);
  });

  it('writes its copy where the server cannot reach it', async () => {
    const dir = await online();
    let found: string[] | null = null;
    game.onCopy = async () => {
      found = (await readdir(dir)).filter((name) => name.startsWith('.backup-stage-'));
      for (const name of found) await exchange(path.join(dir, name, 'world', 'region'), outside);
    };
    expect(await backup()).toMatchObject({ status: 'ok' });
    expect(found).toEqual([]);
    expect(await readdir(outside)).toEqual([]);
    expect((await readdir(env.config.serversDir)).filter((name) => name.startsWith('.'))).toEqual([]);
  });

  it('does not copy a file that became far larger than the list says', async () => {
    const dir = await online();
    let copied = false;
    game.onCopy = async () => {
      copied = true;
    };
    beforeCopy = async () => {
      // one that takes no room on the disk: only its size is large
      for (const name of ['r.0.0.mca', 'r.0.1.mca', 'r.0.2.mca']) await truncate(path.join(dir, 'world', 'region', name), 2 ** 40);
    };
    expect(await backup()).toMatchObject({ status: 'failed', error: expect.stringContaining('changed during the backup') as string });
    expect(copied).toBe(false);
  });

  it('leaves no copy behind after a crash, also none of an earlier version', async () => {
    const server = await env.addServer();
    const places = [path.join(env.config.serversDir, '.backup-stage-1'), path.join(env.serverDir(server.id), '.backup-stage-2')];
    for (const place of places) await put(path.join(place, 'world', 'a'), 'a');
    await env.services.backups.recoverInterrupted();
    await env.services.leftovers.idle();
    for (const place of places) await expect(lstat(place)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe.skipIf(process.platform === 'win32')('a folder that is deleted', () => {
  it('is not left through a subfolder that becomes a link meanwhile', async () => {
    const root = await scratchDir('wf-live-');
    const outside = await scratchDir('wf-live-outside-');
    const names = Array.from({ length: 4000 }, (_, index) => `f${index}`);
    const sub = path.join(root, 'mods', 'sub');
    for (const folder of [sub, outside]) {
      await mkdir(folder, { recursive: true });
      for (let start = 0; start < names.length; start += 200) await Promise.all(names.slice(start, start + 200).map((name) => writeFile(path.join(folder, name), 'x')));
    }
    // another process, as the game is one: it waits until the first files are gone, so the folder is being emptied
    const script = 'import os,sys\nsub,outside,count=sys.argv[1],sys.argv[2],int(sys.argv[3])\nprint("ready",flush=True)\nwhile len(os.listdir(sub))==count: pass\nos.rename(sub,sub+".away")\nos.symlink(outside,sub)\nprint("exchanged",flush=True)';
    const attacker = spawn('python3', ['-c', script, sub, outside, String(names.length)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let said = '';
    attacker.stdout.on('data', (chunk: Buffer) => (said += chunk.toString()));
    const ended = new Promise((resolve) => attacker.once('close', resolve));
    await waitFor(() => said.includes('ready'));
    await removeFromServer(root, path.join(root, 'mods')).catch(() => undefined);
    await ended;
    expect(said).toContain('exchanged');
    expect((await readdir(outside)).length).toBe(names.length);
  });

  it('may be nested deeper than any path can be long, and hold names that are no text', async () => {
    const root = await scratchDir('wf-live-');
    // 300 levels of 200 characters: only reachable step by step
    execFileSync('python3', ['-c', 'import os,sys\nos.chdir(sys.argv[1])\nos.mkdir("deep")\nos.chdir("deep")\nfor i in range(300):\n  open(b"\\xff\\xfe" + str(i).encode(), "w").close()\n  os.mkdir("d"*200)\n  os.chdir("d"*200)', root]);
    await removeFromServer(root, path.join(root, 'deep'));
    expect(await readdir(root)).toEqual([]);
  });
});

describe.skipIf(process.platform !== 'linux')('a folder the game keeps filling while it is deleted', () => {
  const FILLING = { statusCode: 409, code: 'DELETE_KEEPS_FILLING', cause: { code: 'ENOTEMPTY' } };
  // the clock runs on by one second with every step of the game, so nobody has to wait for the time limit
  let steps = 0;
  // the limit keeps a deletion that does not end from filling the disk
  const step = (): boolean => ++steps <= 100;
  beforeEach(() => {
    steps = 0;
    const real = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => real() + steps * 1000);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    game.onList = game.onMove = game.onRemove = null;
    game.noBirthtime = false;
  });
  const chain = (folder: string, name: string): Promise<unknown> => mkdir(path.join(folder, name, ...Array.from({ length: 40 }, () => 'd')), { recursive: true });

  it('is given up when new deep folders appear again and again', async () => {
    const root = await scratchDir('wf-live-');
    await chain(path.join(root, 'mods'), 'first');
    game.onMove = async () => {
      if (step()) await chain(path.join(root, 'mods'), `more${steps}`);
    };
    await expect(removeFromServer(root, path.join(root, 'mods'))).rejects.toMatchObject(FILLING);
    expect(steps).toBeLessThan(20);
    // the game has stopped: the next attempt gets through
    game.onMove = null;
    await removeFromServer(root, path.join(root, 'mods'));
    expect(await readdir(root)).toEqual([]);
  });

  it('is deleted completely, however long that takes, when nobody touches it', async () => {
    const root = await scratchDir('wf-live-');
    // made and moved immediately before, as a restore does with the old world
    await mkdir(path.join(root, 'mods', ...Array.from({ length: 200 }, () => 'd')), { recursive: true });
    await writeFile(path.join(root, 'mods', 'd', 'file'), 'x');
    await rename(path.join(root, 'mods'), path.join(root, 'old'));
    game.onList = async () => {
      steps++;
    };
    await removeFromServer(root, path.join(root, 'old'));
    expect(steps).toBeGreaterThan(200);
    expect(await readdir(root)).toEqual([]);
  });

  it('is given up when the folders that were moved up are filled again', async () => {
    const root = await scratchDir('wf-live-');
    const mods = path.join(root, 'mods');
    await chain(mods, 'first');
    game.onList = async () => {
      const moved = execFileSync('ls', ['-A', mods]).toString().split('\n').find((name) => name.startsWith('.'));
      if (moved !== undefined && step()) await chain(path.join(mods, moved), `more${steps}`);
    };
    await expect(removeFromServer(root, mods)).rejects.toMatchObject(FILLING);
    // the old folders in there may be listed first, which takes a few steps more
    expect(steps).toBeLessThan(40);
  });

  it.each([
    ['a file system that records when a folder was made', false],
    ['one that does not', true],
  ])('is given up when every folder gets new folders before it is listed, on %s', async (_name, noBirthtime) => {
    game.noBirthtime = noBirthtime;
    const root = await scratchDir('wf-live-');
    await mkdir(path.join(root, 'mods'));
    game.onList = async (folder) => {
      if (!step()) return;
      for (const name of ['a', 'b']) await mkdir(path.join(folder, `${name}${steps}`));
      // times of files can be as coarse as the timer of the kernel
      await new Promise((resolve) => setTimeout(resolve, 5));
    };
    await expect(removeFromServer(root, path.join(root, 'mods'))).rejects.toMatchObject(FILLING);
    expect(steps).toBeLessThan(20);
  });

  it('is not tried anew on every level', async () => {
    vi.restoreAllMocks();
    const root = await scratchDir('wf-live-');
    await mkdir(path.join(root, 'mods', 'a', 'b', 'c', 'd', 'e'), { recursive: true });
    game.onRemove = async (folder) => {
      if (step()) await writeFile(path.join(folder, 'new'), 'x');
    };
    await expect(removeFromServer(root, path.join(root, 'mods'))).rejects.toMatchObject(FILLING);
    expect(steps).toBeLessThan(40);
  });

  it('leaves the server unlocked, so that it can be deleted later', async () => {
    const env = await ServerEnv.create();
    try {
      const { id } = await env.addServer();
      const dir = env.serverDir(id);
      await chain(path.join(dir, '.backup-stage-1'), 'first');
      game.onMove = async () => {
        if (step()) await chain(path.join(dir, '.backup-stage-1'), `more${steps}`);
      };
      expect(await env.services.backups.recoverInterrupted()).toBe(0);
      await env.services.leftovers.idle();
      expect(steps).toBeLessThan(20);
      steps = 0;
      const failed = await env.call<{ error: { code: string } }>('DELETE', `/api/servers/${id}?confirm=true`);
      expect(failed.status).toBe(409);
      expect(failed.body.error.code).toBe('DELETE_KEEPS_FILLING');
      expect(steps).toBeGreaterThan(5);
      expect(steps).toBeLessThan(20);
      expect((await env.call('GET', `/api/servers/${id}`)).status).toBe(200);
      game.onMove = null;
      expect((await env.call('DELETE', `/api/servers/${id}?confirm=true`)).status).toBeLessThan(300);
      await expect(lstat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await env.close();
    }
  });
});

describe.skipIf(process.platform !== 'linux')('what an interrupted run left behind', () => {
  const id = '11111111-2222-4333-8444-555555555555';
  let env: ServerEnv;
  let release = (): void => undefined;
  // a server with half a restore, and half an upload
  const start = async (options: EnvOptions = {}, folders = 1): Promise<string> => {
    env = await ServerEnv.create({
      ...options,
      prepare: async ({ t, config }) => {
        const now = new Date();
        const dir = path.join(config.serversDir, id);
        await t.db.insert(servers).values({
          id,
          name: 'Half',
          loader: 'vanilla',
          mcVersion: '1.21.1',
          installState: 'installed',
          launchSpec: JSON.stringify({ kind: 'jar', jar: 'server.jar' }),
          requiredJavaMajor: 21,
          eulaAccepted: true,
          port: await freePort(),
          createdAt: now,
          updatedAt: now,
        });
        await put(path.join(dir, 'server.jar'), 'jar');
        await put(path.join(dir, 'world', 'level.dat'), 'level');
        for (let index = 0; index < folders; index++) await put(path.join(dir, '.restore-new-1', String(index), 'level.dat'), 'new');
        await put(path.join(config.dataDir, 'tmp', 'imports', 'old', 'content', 'a'), 'a');
      },
    });
    return env.serverDir(id);
  };
  // every deletion of a folder waits until release()
  const hold = (): void => {
    const gate = new Promise<void>((resolve) => (release = resolve));
    game.onRemove = () => gate;
  };
  const left = async (dir: string): Promise<string[]> => (await readdir(dir)).filter((name) => name.startsWith('.restore-'));
  afterEach(async () => {
    release();
    game.onRemove = null;
    await env.close();
  });

  it('is deleted after the start, which does not wait, and is in nobody\'s way', async () => {
    hold();
    const dir = await start();
    expect((await env.call('GET', `/api/servers/${id}`)).status).toBe(200);
    expect(await left(dir)).toEqual(['.restore-new-1']);
    // made by a restore that begins now
    await put(path.join(dir, '.restore-new-2', 'level.dat'), 'new');
    expect(await env.services.backups.startAndWait(id, 'manual')).toMatchObject({ status: 'ok' });
    await env.call('POST', `/api/servers/${id}/start`);
    await env.waitState(id, 'online');
    release();
    await env.services.leftovers.idle();
    expect(await left(dir)).toEqual(['.restore-new-2']);
    expect(await readFile(path.join(dir, 'world', 'level.dat'), 'utf8')).toBe('level');
    expect(await readdir(path.join(env.config.dataDir, 'tmp', 'imports'))).toEqual([]);
  });

  it('is tried again when it could not be deleted', async () => {
    let writes = 0;
    game.onRemove = async (folder) => {
      if (++writes <= 100) await writeFile(path.join(folder, 'again'), 'x').catch(() => undefined);
    };
    const dir = await start({ leftoverRetryMs: 50 });
    expect((await env.call('GET', `/api/servers/${id}`)).status).toBe(200);
    await waitFor(() => writes > 25);
    game.onRemove = null;
    await waitFor(async () => (await left(dir)).length === 0);
  });

  it('is left to the deletion of the server', async () => {
    // two deletions of the same files would get in each other's way
    let [removed, atOnce, most] = [0, 0, 0];
    game.onRemove = async (folder) => {
      // the rest of the upload may be deleted meanwhile
      if (!(await realpath(folder)).includes(id)) return;
      removed++;
      most = Math.max(most, ++atOnce);
      await new Promise((resolve) => setTimeout(resolve, 10));
      atOnce--;
    };
    const dir = await start({}, 50);
    await waitFor(() => removed > 3);
    expect((await env.call('DELETE', `/api/servers/${id}?confirm=true`)).status).toBeLessThan(300);
    expect(most).toBe(1);
    await env.services.leftovers.idle();
    await expect(lstat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('is not touched any more when the application was closed', async () => {
    let removed = 0;
    game.onRemove = async () => {
      removed++;
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    // 10 seconds of work
    const dir = await start({}, 500);
    await waitFor(() => removed > 3);
    const began = performance.now();
    await env.app.close();
    expect(performance.now() - began).toBeLessThan(5000);
    const now = removed;
    expect(now).toBeLessThan(500);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(removed).toBe(now);
    expect(await left(dir)).toEqual(['.restore-new-1']);
  });
});

it.skipIf(process.platform !== 'linux')('a reader checks a folder again for another server folder', async () => {
  const dir = await scratchDir('wf-live-');
  await put(path.join(dir, 'one', 'file'), 'text');
  await mkdir(path.join(dir, 'two'));
  const reader = new ServerFileReader();
  try {
    await (await reader.open(path.join(dir, 'one'), path.join(dir, 'one', 'file'))).close();
    await expect(reader.open(path.join(dir, 'two'), path.join(dir, 'one', 'file'))).rejects.toMatchObject(OUTSIDE);
  } finally {
    await reader.close();
  }
});

it('unpacks what it packed', async () => {
  const dir = await scratchDir('wf-live-');
  await put(path.join(dir, 'world', 'region', 'r.0.0.mca'), 'region');
  const out = await scratchDir('wf-live-out-');
  await writeTarGz(path.join(out, 'a.tar.gz'), (await collectSources(dir, 'world', false)).sources);
  await extractTarGz(path.join(out, 'a.tar.gz'), path.join(out, 'x'), { maxBytes: 1e6, maxEntries: 10 });
  expect(await readFile(path.join(out, 'x', 'world', 'region', 'r.0.0.mca'), 'utf8')).toBe('region');
});
