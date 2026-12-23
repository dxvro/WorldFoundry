import { randomUUID } from 'node:crypto';
import { mkdir, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { extractTarGz } from '../archive/tar.js';
import type { BackupDto } from '../contract.js';
import { AppError, errorMsg } from '../http/errors.js';
import { assertFreeSpace, type FreeSpaceReader } from '../lib/disk.js';
import type { KeyedLock } from '../lib/keyed-lock.js';
import type { Logger } from '../lib/logger.js';
import { removeFromServer } from '../lib/server-files.js';
import { msg, type MessageRef, type Msg } from '../messages.js';
import type { ProcessManager } from '../process/manager.js';
import type { BackupJobs } from './jobs.js';
import type { BackupLayouts } from './layouts.js';
import { MAX_ENTRIES, readManifest } from './manifest.js';
import type { BackupPaths } from './paths.js';
import { toBackupDto, type BackupRecords } from './records.js';
import { assertStopped } from './server-state.js';
import { MIB } from './space.js';
import { swapIn } from './swap.js';
import { assertLayoutInside, collectLayout } from './world.js';
import type { BackupWriter } from './writer.js';

export interface RestoreResult {
  backup: BackupDto;
  safety: BackupDto | null;
  warnings: string[];
  warningRefs: Array<MessageRef | null>;
}

export interface BackupRestorerOptions {
  manager: ProcessManager;
  lock: KeyedLock;
  paths: BackupPaths;
  layouts: BackupLayouts;
  records: BackupRecords;
  jobs: BackupJobs;
  // for the safety copy of what a restore replaces
  writer: BackupWriter;
  freeSpace: FreeSpaceReader;
  logger: Logger;
}

// Puts a backup in the place of the current world
export class BackupRestorer {
  constructor(private readonly options: BackupRestorerOptions) {}

  async restore(serverId: string, backupId: string): Promise<RestoreResult> {
    const { manager, lock, records, jobs } = this.options;
    assertStopped(manager, serverId);
    await records.server(serverId);
    if (jobs.isBusy(serverId)) throw new AppError(409, 'BACKUP_IN_PROGRESS', 'A backup is currently running for this server.');
    lock.assertFree(serverId);
    return jobs.whileRestoring(serverId, () => this.restoreLocked(serverId, backupId));
  }

  private restoreLocked(serverId: string, backupId: string): Promise<RestoreResult> {
    const { manager, paths, layouts, records, jobs, writer, logger } = this.options;
    // the restore tries the backup out itself
    return this.options.lock.run(serverId, () => records.withoutCheck(backupId, async () => {
      assertStopped(manager, serverId);
      const server = await records.server(serverId);
      const row = await records.get(serverId, backupId);
      if (row.status !== 'ok') throw new AppError(409, 'BACKUP_NOT_READY', 'This backup is not finished and cannot be restored.');
      const archive = await paths.archiveFile(row);
      if ((await stat(archive).catch(() => null)) === null) {
        throw new AppError(404, 'BACKUP_FILE_MISSING', 'The backup file is missing from the data folder.');
      }
      const layout = await layouts.checked(server);
      const serverDir = layout.root;
      await mkdir(serverDir, { recursive: true });
      const staging = path.join(serverDir, `.restore-new-${randomUUID()}`);
      const trash = path.join(serverDir, `.restore-old-${randomUUID()}`);
      const warnings: Msg[] = [];
      let swapped = false;
      manager.announce(serverId, msg('BACKUP_RESTORING'));
      try {
        await assertFreeSpace(this.options.freeSpace, serverDir, row.rawBytes + 64 * MIB, 'restore');
        // rawBytes counts file bytes only; backups with many long or non-ASCII paths can exceed the 1 MiB headroom in PAX headers
        await extractTarGz(archive, staging, { maxBytes: row.rawBytes + MIB, maxEntries: MAX_ENTRIES, countMetadata: false, checkpoint: () => jobs.assertNotStopping() });
        const manifest = await readManifest(staging, layout);
        layout.assertUsable?.(manifest.levelName);

        // the safety copy of what is about to be replaced; a failure here stops the restore
        const currentLevel = layout.levelName;
        const current = await collectLayout(layout, currentLevel, row.includesConfig);
        let safety: BackupDto | null = null;
        if (current.worlds.length > 0 || current.configItems.length > 0) {
          const safetyRow = await writer.begin(server, 'safety', row.includesConfig, msg('BACKUP_NOTE_BEFORE_RESTORE', { fileName: row.fileName }));
          safety = toBackupDto(await writer.write(safetyRow));
        }

        // unpacking and the safety copy take a while
        await assertLayoutInside(layout, paths.serverDir(serverId));
        await swapIn(serverDir, staging, trash, manifest, currentLevel, layout);
        swapped = true;
        const levelNow = await layouts.checked(server).then((next) => next.levelName, () => manifest.levelName);
        if (levelNow !== manifest.levelName) {
          warnings.push(msg('RESTORE_LEVEL_MISMATCH', { restored: manifest.levelName, current: levelNow }));
        }
        manager.announce(serverId, msg('BACKUP_RESTORED'));
        return { backup: toBackupDto(row), safety, warnings: warnings.map((w) => w.text), warningRefs: warnings.map((w) => w.ref) };
      } catch (error) {
        manager.announce(serverId, msg('RESTORE_FAILED_REASON', { reason: errorMsg(error, msg('UNEXPECTED_ERROR')) }));
        throw error;
      } finally {
        await removeFromServer(serverDir, staging).catch(() => undefined);
        // after a failed swap the folder may hold the only copy of the old data, so it is only removed after success
        if (swapped) {
          await removeFromServer(serverDir, trash).catch((error: unknown) =>
            logger.warn({ err: error, serverId }, 'Old world data could not be removed after the restore'),
          );
        } else {
          // rmdir only succeeds on an empty folder, which is the case when everything was put back
          await rmdir(trash).catch(() => undefined);
        }
      }
    }));
  }
}
