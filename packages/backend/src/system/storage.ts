import type { Dirent, Stats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { sum } from 'drizzle-orm';
import type { StorageResponse } from '../contract.js';
import type { Db } from '../db/client.js';
import { backups, servers } from '../db/schema.js';
import { diskUsage, sameVolume } from '../lib/disk.js';

export const DEFAULT_STORAGE_CACHE_MS = 5 * 60_000;
const STAT_CONCURRENCY = 16;

type StatLike = Pick<Stats, 'isSymbolicLink' | 'isDirectory' | 'isFile' | 'size'>;
type DirentLike = Pick<Dirent, 'name' | 'isSymbolicLink' | 'isDirectory' | 'isFile' | 'isBlockDevice' | 'isCharacterDevice' | 'isFIFO' | 'isSocket'>;

export interface FolderFs {
  lstat: (target: string) => Promise<StatLike>;
  readdir: (target: string, options: { withFileTypes: true }) => Promise<DirentLike[]>;
}

const defaultFs: FolderFs = {
  lstat: (target) => lstat(target),
  readdir: (target, options) => readdir(target, options),
};

const isEnoent = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';

// Sums apparent file sizes under `rootDir` without following symlinks. Missing entries (including files or
// subfolders that vanish mid-walk) count as 0; any other read error returns null for this folder.
export async function measureFolder(rootDir: string, fsOps: FolderFs = defaultFs, concurrency = STAT_CONCURRENCY): Promise<number | null> {
  let rootInfo: StatLike;
  try {
    rootInfo = await fsOps.lstat(rootDir);
  } catch (error) {
    return isEnoent(error) ? 0 : null;
  }
  if (rootInfo.isSymbolicLink()) return 0;
  if (!rootInfo.isDirectory()) return rootInfo.isFile() ? rootInfo.size : 0;

  let total = 0;
  const stack: string[] = [rootDir];
  const maxWorkers = Math.max(1, concurrency);

  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    if (current !== rootDir) {
      try {
        const info = await fsOps.lstat(current);
        if (info.isSymbolicLink() || !info.isDirectory()) continue;
      } catch (error) {
        if (isEnoent(error)) continue;
        return null;
      }
    }

    let entries: DirentLike[];
    try {
      entries = await fsOps.readdir(current, { withFileTypes: true });
    } catch (error) {
      if (isEnoent(error)) continue;
      return null;
    }

    const toStat: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(entryPath);
      } else if (entry.isFile()) {
        toStat.push(entryPath);
      } else if (!entry.isBlockDevice() && !entry.isCharacterDevice() && !entry.isFIFO() && !entry.isSocket()) {
        // filesystems without d_type: inspect with lstat without following symlinks
        toStat.push(entryPath);
      }
    }

    if (toStat.length === 0) continue;
    let cursor = 0;
    let failed = false;
    const worker = async (): Promise<void> => {
      while (!failed) {
        const index = cursor++;
        const target = toStat[index];
        if (target === undefined) return;
        try {
          const info = await fsOps.lstat(target);
          if (info.isSymbolicLink()) continue;
          if (info.isDirectory()) stack.push(target);
          else if (info.isFile()) total += info.size;
        } catch (error) {
          if (isEnoent(error)) continue;
          failed = true;
          return;
        }
      }
    };
    const workerCount = Math.min(maxWorkers, toStat.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    if (failed) return null;
  }

  return total;
}

export interface StorageReader {
  folderSize: (dir: string) => Promise<number | null>;
  disk: (dir: string) => Promise<{ totalBytes: number; freeBytes: number } | null>;
  sameVolume: (a: string, b: string) => Promise<boolean | null>;
}

export interface StorageUsageOptions {
  db: Db;
  serversDir: string;
  backupsDir: string;
  cacheMs?: number;
  now?: () => number;
  reader?: Partial<StorageReader>;
}

interface FolderCache {
  measuredAt: number;
  sizes: Map<string, number | null>;
}

// Measures disk space taken by every server folder (cached for 5 minutes) alongside fresh backup sums and volume info.
export class StorageUsage {
  private readonly db: Db;
  private readonly serversDir: string;
  private readonly backupsDir: string;
  private readonly cacheMs: number;
  private readonly now: () => number;
  private readonly reader: StorageReader;
  private cache: FolderCache | null = null;
  private inFlight: Promise<FolderCache> | null = null;
  private missingTail: Promise<void> = Promise.resolve();

  constructor(options: StorageUsageOptions) {
    this.db = options.db;
    this.serversDir = options.serversDir;
    this.backupsDir = options.backupsDir;
    this.cacheMs = options.cacheMs ?? DEFAULT_STORAGE_CACHE_MS;
    this.now = options.now ?? Date.now;
    this.reader = {
      folderSize: options.reader?.folderSize ?? ((dir) => measureFolder(dir)),
      disk: options.reader?.disk ?? diskUsage,
      sameVolume: options.reader?.sameVolume ?? sameVolume,
    };
  }

  async snapshot(): Promise<StorageResponse> {
    const cache = await this.folderSizes();
    const [serverRows, backupRows, disk, same] = await Promise.all([
      this.db.select({ id: servers.id }).from(servers),
      this.db.select({ serverId: backups.serverId, bytes: sum(backups.sizeBytes) }).from(backups).groupBy(backups.serverId),
      this.reader.disk(this.serversDir),
      this.reader.sameVolume(this.serversDir, this.backupsDir),
    ]);

    const missing = serverRows.map((row) => row.id).filter((id) => !cache.sizes.has(id));
    if (missing.length > 0) await this.measureMissing(cache, missing);

    const backupsByServer = new Map<string, number>();
    for (const row of backupRows) {
      backupsByServer.set(row.serverId, Number(row.bytes ?? 0));
    }

    return {
      measuredAt: cache.measuredAt,
      disk,
      backupsOnSameDisk: same ?? true,
      servers: serverRows.map((row) => ({
        serverId: row.id,
        filesBytes: cache.sizes.get(row.id) ?? null,
        backupsBytes: backupsByServer.get(row.id) ?? 0,
      })),
    };
  }

  private folderSizes(): Promise<FolderCache> {
    if (this.cache !== null && this.now() - this.cache.measuredAt < this.cacheMs) {
      return Promise.resolve(this.cache);
    }
    this.inFlight ??= this.scanAll().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async scanAll(): Promise<FolderCache> {
    const rows = await this.db.select({ id: servers.id }).from(servers);
    const sizes = new Map<string, number | null>();
    for (const row of rows) {
      sizes.set(row.id, await this.reader.folderSize(path.join(this.serversDir, row.id)));
    }
    const fresh: FolderCache = { measuredAt: this.now(), sizes };
    this.cache = fresh;
    return fresh;
  }

  private measureMissing(cache: FolderCache, ids: readonly string[]): Promise<void> {
    const run = this.missingTail.then(async () => {
      for (const id of ids) {
        if (cache.sizes.has(id)) continue;
        const bytes = await this.reader.folderSize(path.join(this.serversDir, id));
        cache.sizes.set(id, bytes);
      }
    });
    this.missingTail = run.catch(() => undefined);
    return run;
  }
}
