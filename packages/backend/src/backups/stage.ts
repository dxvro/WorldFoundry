import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { TarSource } from '../archive/tar.js';
import { AppError } from '../http/errors.js';
import type { FreeSpaceReader } from '../lib/disk.js';
import { takeServerFile } from '../lib/server-files.js';
import { archiveSpace } from './space.js';
import type { Collected } from './world.js';

// the copy of a running world that is compressed after save-on; removed after the backup and at the next start
export const STAGE_PREFIX = '.backup-stage-';
// how much its files may grow between the look at the free space and the copy
const STAGE_GROWTH = 64 * 1024 * 1024;

export interface StageOptions {
  serversDir: string;
  backupId: string;
  freeSpace: FreeSpaceReader;
  // called before each file; throws when the backup must end
  checkpoint: () => void;
}

// Copies every file that is still read from disk into a folder beside the servers: on the same file system, so a clone
// is possible, but not in the folder of the server. It is running, and could lead the copy elsewhere with a link.
// null: not enough free space for the copy and the archive together.
export async function stageFiles(collected: Collected, { serversDir, backupId, freeSpace, checkpoint }: StageOptions): Promise<{ dir: string; collected: Collected } | null> {
  let onDisk = 0;
  for (const source of collected.sources) if (source.kind === 'file') onDisk += source.size;
  if (onDisk === 0) return null;
  const free = await freeSpace(serversDir);
  const archive = archiveSpace(collected.rawBytes);
  if (free !== null && free < onDisk + archive + STAGE_GROWTH) return null;
  const dir = path.join(serversDir, `${STAGE_PREFIX}${backupId}`);
  let left = onDisk + STAGE_GROWTH;
  let rawBytes = collected.rawBytes;
  try {
    await mkdir(dir, { mode: 0o700 });
    const sources: TarSource[] = [];
    for (const source of collected.sources) {
      if (source.kind !== 'file') {
        sources.push(source);
        continue;
      }
      checkpoint();
      const target = path.join(dir, source.name);
      await mkdir(path.dirname(target), { recursive: true });
      const size = await takeServerFile(source.root ?? path.dirname(source.file), source.file, target, left);
      // the second check: it grew while it was copied
      if (size === null || size > left) throw new AppError(409, 'ARCHIVE_SOURCE_CHANGED', `The file "${path.basename(source.file)}" changed during the backup.`, undefined, { file: path.basename(source.file) });
      left -= size;
      // the recorded size is the one of the archive: a restore and a check of the backup go by it
      rawBytes += size - source.size;
      sources.push({ kind: 'file', name: source.name, file: target, size, mtimeMs: source.mtimeMs, mode: source.mode });
    }
    return { dir, collected: { ...collected, sources, rawBytes } };
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
