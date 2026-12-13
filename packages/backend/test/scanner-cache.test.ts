import { createHash } from 'node:crypto';
import { mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mods } from '../src/db/schema.js';
import { hashFile } from '../src/mods/files.js';
import { requireLoaderProfile } from '../src/mods/profile.js';
import { clearHashCache, hashCacheSize, scanServer } from '../src/mods/scanner.js';
import { ModEnv } from './mod-env.js';

const sha512 = (text: string): string => createHash('sha512').update(text).digest('hex');

describe('scanner hash cache', () => {
  let env: ModEnv;

  beforeEach(async () => {
    clearHashCache();
    env = await ModEnv.create();
    await env.addServer('s1');
  });

  afterEach(async () => {
    await env.close();
    clearHashCache();
  });

  const scan = (options: { fresh?: boolean; now?: () => number; hashFile?: typeof hashFile } = {}) =>
    scanServer({
      db: env.t.db,
      modrinth: env.fake.api(),
      profile: requireLoaderProfile('fabric'),
      serverDir: env.serverDir('s1'),
      serverId: 's1',
      ...options,
    });

  it('reuses cached hashes for settled files, skips caching files changed within 2 s and always hashes on fresh scans', async () => {
    await env.writeJar('s1', 'alpha.jar', 'content-a');
    let hashed = 0;
    const countingHash: typeof hashFile = async (filePath) => {
      hashed++;
      return hashFile(filePath);
    };

    // within 2 seconds of writing: hashed but not cached
    const rightNow = Date.now();
    await scan({ now: () => rightNow + 500, hashFile: countingHash });
    expect(hashed).toBe(1);
    expect(hashCacheSize()).toBe(0);

    await scan({ now: () => rightNow + 1000, hashFile: countingHash });
    expect(hashed).toBe(2);
    expect(hashCacheSize()).toBe(0);

    // more than 2 seconds after the last change: hashed once and cached
    const settled = () => rightNow + 10_000;
    await scan({ now: settled, hashFile: countingHash });
    expect(hashed).toBe(3);
    expect(hashCacheSize()).toBe(1);

    // unchanged file: served from cache without reading the file again
    await scan({ now: settled, hashFile: countingHash });
    expect(hashed).toBe(3);

    // explicit scan always hashes again
    await scan({ fresh: true, now: settled, hashFile: countingHash });
    expect(hashed).toBe(4);
  });

  it('notices a file replaced with different content of the exact same size', async () => {
    const dir = path.join(env.serverDir('s1'), 'mods');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, 'same-size.jar');
    await writeFile(file, 'aaaa');

    let hashed = 0;
    const countingHash: typeof hashFile = async (filePath) => {
      hashed++;
      return hashFile(filePath);
    };

    // populate cache with settled timestamp
    const base = Date.now();
    await scan({ now: () => base + 10_000, hashFile: countingHash });
    expect(hashed).toBe(1);
    await scan({ now: () => base + 10_000, hashFile: countingHash });
    expect(hashed).toBe(1);
    expect((await env.t.db.select().from(mods))[0]?.sha512).toBe(sha512('aaaa'));

    // overwrite with the exact same byte length; shift mtime too in case the file system has coarse timestamps
    await writeFile(file, 'bbbb');
    const shifted = new Date(base + 2_000);
    await utimes(file, shifted, shifted);

    const report = await scan({ now: () => base + 20_000, hashFile: countingHash });
    expect(hashed).toBe(2);
    expect(report.replaced).toBe(1);
    expect((await env.t.db.select().from(mods))[0]?.sha512).toBe(sha512('bbbb'));

    // a same-size rewrite right after a scan within the 2-second window is noticed too (was never cached)
    await writeFile(file, 'cccc');
    await scan({ hashFile: countingHash });
    expect((await env.t.db.select().from(mods))[0]?.sha512).toBe(sha512('cccc'));
    await writeFile(file, 'dddd');
    const immediate = await scan({ hashFile: countingHash });
    expect(immediate.replaced).toBe(1);
    expect((await env.t.db.select().from(mods))[0]?.sha512).toBe(sha512('dddd'));
  });

  it('drops cache entries of files that disappeared and always hashes on POST /mods/scan', async () => {
    const dir = path.join(env.serverDir('s1'), 'mods');
    await env.writeJar('s1', 'one.jar', '1111');
    await env.writeJar('s1', 'two.jar', '2222');
    const settled = () => Date.now() + 10_000;

    await scan({ now: settled });
    expect(hashCacheSize()).toBe(2);

    // removing one file drops its entry from the cache
    await rm(path.join(dir, 'one.jar'));
    await scan({ now: settled });
    expect(hashCacheSize()).toBe(1);

    // POST /mods/scan succeeds and picks up a fresh change even if cached before
    await writeFile(path.join(dir, 'two.jar'), '3333');
    const res = await env.call<{ replaced: number; scanned: number }>('POST', '/api/servers/s1/mods/scan');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ scanned: 1, replaced: 1 });
    expect((await env.t.db.select().from(mods))[0]?.sha512).toBe(sha512('3333'));

    // removing the last file empties the cache for this folder
    await rm(path.join(dir, 'two.jar'));
    await scan({ now: settled });
    expect(hashCacheSize()).toBe(0);
  });
});
