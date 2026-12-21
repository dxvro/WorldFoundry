import { eq } from 'drizzle-orm';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AccountView, AuthStatus, StorageResponse } from '../src/contract.js';
import { backups, servers } from '../src/db/schema.js';
import { permits, type Principal } from '../src/http/permissions.js';
import { DEFAULT_STORAGE_CACHE_MS, StorageUsage, measureFolder, type FolderFs } from '../src/system/storage.js';
import { createTestDb, serverRow, type TestDb } from './helpers.js';
import { ServerEnv } from './server-env.js';

const posix = process.platform !== 'win32';

const errno = (code: string, message = code): NodeJS.ErrnoException => Object.assign(new Error(message), { code });

const statEntry = (kind: 'file' | 'dir' | 'symlink', size = 0) => ({
  isSymbolicLink: () => kind === 'symlink',
  isDirectory: () => kind === 'dir',
  isFile: () => kind === 'file',
  size,
});

const dirEntry = (name: string, kind: 'file' | 'dir' | 'symlink') => ({
  name,
  isSymbolicLink: () => kind === 'symlink',
  isDirectory: () => kind === 'dir',
  isFile: () => kind === 'file',
  isBlockDevice: () => false,
  isCharacterDevice: () => false,
  isFIFO: () => false,
  isSocket: () => false,
});

describe('measureFolder', () => {
  let t: TestDb | null = null;
  afterEach(async () => {
    await t?.cleanup();
    t = null;
  });

  it('sums regular files including nested folders and treats a missing folder as 0', async () => {
    t = await createTestDb();
    const dir = path.join(t.dir, 'srv-a');
    await mkdir(path.join(dir, 'world', 'region'), { recursive: true });
    await writeFile(path.join(dir, 'server.jar'), Buffer.alloc(120));
    await writeFile(path.join(dir, 'world', 'level.dat'), Buffer.alloc(45));
    await writeFile(path.join(dir, 'world', 'region', 'r.0.0.mca'), Buffer.alloc(335));

    expect(await measureFolder(dir)).toBe(500);
    expect(await measureFolder(path.join(t.dir, 'does-not-exist'))).toBe(0);
  });

  it.runIf(posix)('does not follow symbolic links to files, folders or the root folder', async () => {
    t = await createTestDb();
    const outside = path.join(t.dir, 'outside');
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, 'huge.bin'), Buffer.alloc(10_000));

    const dir = path.join(t.dir, 'srv-links');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'real.bin'), Buffer.alloc(250));
    await symlink(path.join(outside, 'huge.bin'), path.join(dir, 'file-link.bin'));
    await symlink(outside, path.join(dir, 'dir-link'));
    await symlink(dir, path.join(dir, 'loop-link'));

    expect(await measureFolder(dir)).toBe(250);

    const rootLink = path.join(t.dir, 'srv-root-link');
    await symlink(outside, rootLink);
    expect(await measureFolder(rootLink)).toBe(0);
  });

  it('ignores symlinks and entries that vanish mid-walk, and returns null on read errors', async () => {
    const root = '/virtual/srv';
    const sub = path.join(root, 'sub');
    const vanishedDir = path.join(root, 'vanished-dir');
    const kept = path.join(root, 'kept.bin');
    const vanishedFile = path.join(root, 'vanished.bin');
    const nested = path.join(sub, 'nested.bin');

    let inFlight = 0;
    let peakInFlight = 0;
    const okFs: FolderFs = {
      lstat: async (target) => {
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await Promise.resolve();
        inFlight--;
        if (target === root || target === sub) return statEntry('dir');
        if (target === vanishedDir || target === vanishedFile) throw errno('ENOENT');
        if (target === kept) return statEntry('file', 300);
        if (target === nested) return statEntry('file', 700);
        throw errno('ENOENT');
      },
      readdir: async (target) => {
        if (target === root) {
          return [
            dirEntry('kept.bin', 'file'),
            dirEntry('vanished.bin', 'file'),
            dirEntry('link.bin', 'symlink'),
            dirEntry('sub', 'dir'),
            dirEntry('vanished-dir', 'dir'),
          ];
        }
        if (target === sub) return [dirEntry('nested.bin', 'file')];
        throw errno('ENOENT');
      },
    };
    expect(await measureFolder(root, okFs, 2)).toBe(1000);
    expect(peakInFlight).toBeLessThanOrEqual(2);

    const deniedFs: FolderFs = {
      ...okFs,
      lstat: async (target) => {
        if (target === kept) throw errno('EACCES');
        return okFs.lstat(target);
      },
    };
    expect(await measureFolder(root, deniedFs, 2)).toBeNull();
  });
});

describe('StorageUsage service', () => {
  let t: TestDb | null = null;
  afterEach(async () => {
    await t?.cleanup();
    t = null;
  });

  const addBackup = async (db: TestDb['db'], id: string, serverId: string, sizeBytes: number): Promise<void> => {
    await db.insert(backups).values({
      id,
      serverId,
      kind: 'manual',
      status: 'ok',
      fileName: `${id}.tar.gz`,
      sizeBytes,
      levelName: 'world',
      createdAt: new Date(),
    });
  };

  it('caches folder sizes until expiry, keeps backups and disk fresh, and handles new and deleted servers', async () => {
    t = await createTestDb();
    const serversDir = path.join(t.dir, 'servers');
    const backupsDir = path.join(t.dir, 'backups');
    await t.db.insert(servers).values([serverRow('s1'), serverRow('s2')]);
    await addBackup(t.db, 'b1', 's1', 400);
    await addBackup(t.db, 'b2', 's1', 600);

    let clock = 1_000_000;
    let free = 50_000;
    let same: boolean | null = null;
    const folderCalls: string[] = [];
    const sizes: Record<string, number | null> = { s1: 1200, s2: null, s3: 900 };

    const service = new StorageUsage({
      db: t.db,
      serversDir,
      backupsDir,
      now: () => clock,
      reader: {
        folderSize: async (dir) => {
          const id = path.basename(dir);
          folderCalls.push(id);
          const value = sizes[id];
          return value === undefined ? 0 : value;
        },
        disk: async () => ({ totalBytes: 100_000, freeBytes: free }),
        sameVolume: async () => same,
      },
    });

    const first = await service.snapshot();
    expect(first).toEqual({
      measuredAt: 1_000_000,
      disk: { totalBytes: 100_000, freeBytes: 50_000 },
      backupsOnSameDisk: true,
      servers: [
        { serverId: 's1', filesBytes: 1200, backupsBytes: 1000 },
        { serverId: 's2', filesBytes: null, backupsBytes: 0 },
      ],
    });
    expect(folderCalls).toEqual(['s1', 's2']);

    // warm cache: disk, backups and sameVolume are fresh, existing server folders are not rescanned
    clock += DEFAULT_STORAGE_CACHE_MS - 1;
    free = 42_000;
    same = false;
    await addBackup(t.db, 'b3', 's1', 250);
    const second = await service.snapshot();
    expect(second.measuredAt).toBe(1_000_000);
    expect(second.disk).toEqual({ totalBytes: 100_000, freeBytes: 42_000 });
    expect(second.backupsOnSameDisk).toBe(false);
    expect(second.servers).toEqual([
      { serverId: 's1', filesBytes: 1200, backupsBytes: 1250 },
      { serverId: 's2', filesBytes: null, backupsBytes: 0 },
    ]);
    expect(folderCalls).toEqual(['s1', 's2']);

    // new and deleted servers with a warm cache: new server is measured, deleted server is gone, existing stays cached
    await t.db.insert(servers).values(serverRow('s3'));
    await t.db.delete(servers).where(eq(servers.id, 's2'));
    const third = await service.snapshot();
    expect(third.servers).toEqual([
      { serverId: 's1', filesBytes: 1200, backupsBytes: 1250 },
      { serverId: 's3', filesBytes: 900, backupsBytes: 0 },
    ]);
    expect(folderCalls).toEqual(['s1', 's2', 's3']);

    // after expiry, every server is scanned again
    clock = 1_000_000 + DEFAULT_STORAGE_CACHE_MS;
    sizes['s1'] = 2400;
    const fourth = await service.snapshot();
    expect(fourth.measuredAt).toBe(clock);
    expect(fourth.servers).toEqual([
      { serverId: 's1', filesBytes: 2400, backupsBytes: 1250 },
      { serverId: 's3', filesBytes: 900, backupsBytes: 0 },
    ]);
    expect(folderCalls).toEqual(['s1', 's2', 's3', 's1', 's3']);
  });

  it('shares one running scan across concurrent requests and never caches a failed scan', async () => {
    t = await createTestDb();
    await t.db.insert(servers).values(serverRow('s1'));

    let calls = 0;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let failNext = true;

    const service = new StorageUsage({
      db: t.db,
      serversDir: path.join(t.dir, 'servers'),
      backupsDir: path.join(t.dir, 'backups'),
      now: () => 5000,
      reader: {
        folderSize: async () => {
          calls++;
          if (failNext) {
            failNext = false;
            throw new Error('scan exploded');
          }
          entered();
          await gate;
          return 777;
        },
        disk: async () => ({ totalBytes: 1000, freeBytes: 500 }),
        sameVolume: async () => true,
      },
    });

    // first scan fails and must not be cached
    await expect(service.snapshot()).rejects.toThrow('scan exploded');
    expect(calls).toBe(1);

    // two concurrent callers share the next scan
    const a = service.snapshot();
    const b = service.snapshot();
    await started;
    expect(calls).toBe(2);
    release();
    const [resA, resB] = await Promise.all([a, b]);
    expect(calls).toBe(2);
    expect(resA.servers).toEqual([{ serverId: 's1', filesBytes: 777, backupsBytes: 0 }]);
    expect(resB.servers).toEqual([{ serverId: 's1', filesBytes: 777, backupsBytes: 0 }]);
  });
});

describe('GET /api/system/storage', () => {
  const TOKEN = 'machine-token-123';
  const owner = { authorization: `Bearer ${TOKEN}` };
  let env: ServerEnv | null = null;
  afterEach(async () => {
    await env?.close();
    env = null;
  });

  const cookieOf = (headers: Record<string, unknown>): string => {
    const header = headers['set-cookie'];
    return (Array.isArray(header) ? String(header[0]) : String(header)).split(';')[0] ?? '';
  };

  it('returns measured folder sizes and backup totals, and refuses restricted operators', async () => {
    const restricted: Principal = { role: 'operator', kind: 'member', userId: 'u1', name: 'Ann', servers: ['a'] };
    const unrestricted: Principal = { ...restricted, servers: null };
    const guest: Principal = { role: 'guest', kind: 'member', userId: 'u2', name: 'Bob', servers: null };
    expect(permits(restricted, 'GET', '/api/system/storage')).toBe(false);
    expect(permits(unrestricted, 'GET', '/api/system/storage')).toBe(true);
    expect(permits(guest, 'GET', '/api/system/storage')).toBe(false);

    env = await ServerEnv.create({ authToken: TOKEN });
    const a = await env.addServer({ name: 'Alpha' });
    const b = await env.addServer({ name: 'Beta' });
    await writeFile(path.join(env.serverDir(a.id), 'world.bin'), Buffer.alloc(1024));
    await env.t.db.insert(backups).values({
      id: 'bak-1',
      serverId: a.id,
      kind: 'manual',
      status: 'ok',
      fileName: 'bak-1.tar.gz',
      sizeBytes: 2048,
      levelName: 'world',
      createdAt: new Date(),
    });

    await env.call<AccountView>('POST', '/api/auth/users', { name: 'Ann', password: 'ann-password-1', role: 'operator', servers: [a.id] }, owner);
    await env.call<AccountView>('POST', '/api/auth/users', { name: 'Cleo', password: 'cleo-password-1', role: 'operator', servers: null }, owner);
    const annLogin = await env.call<AuthStatus>('POST', '/api/auth/login', { username: 'Ann', password: 'ann-password-1' });
    const cleoLogin = await env.call<AuthStatus>('POST', '/api/auth/login', { username: 'Cleo', password: 'cleo-password-1' });
    const ann = { cookie: cookieOf(annLogin.headers) };
    const cleo = { cookie: cookieOf(cleoLogin.headers) };

    expect((await env.call('GET', '/api/system/storage', undefined, ann)).status).toBe(403);

    const ownerRes = await env.call<StorageResponse>('GET', '/api/system/storage', undefined, owner);
    expect(ownerRes.status).toBe(200);
    expect(ownerRes.body.measuredAt).toBeGreaterThan(0);
    expect(ownerRes.body.backupsOnSameDisk).toBe(true);
    // addServer writes a 3-byte 'jar' file in addition to our 1024-byte file
    const byId = new Map(ownerRes.body.servers.map((entry) => [entry.serverId, entry]));
    expect(byId.get(a.id)).toEqual({ serverId: a.id, filesBytes: 1027, backupsBytes: 2048 });
    expect(byId.get(b.id)).toEqual({ serverId: b.id, filesBytes: 3, backupsBytes: 0 });

    const cleoRes = await env.call<StorageResponse>('GET', '/api/system/storage', undefined, cleo);
    expect(cleoRes.status).toBe(200);
    expect(cleoRes.body.servers).toHaveLength(2);
  });
});
