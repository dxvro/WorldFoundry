import { and, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { lstat, rm, stat } from 'node:fs/promises';
import { inspectTarGz } from '../archive/tar.js';
import type { BackupDto } from '../contract.js';
import type { Db } from '../db/client.js';
import { backups, type Backup } from '../db/schema.js';
import type { EventBus } from '../events/bus.js';
import { AppError } from '../http/errors.js';
import { renameWithRetry } from '../lib/fs-retry.js';
import type { KeyedLock } from '../lib/keyed-lock.js';
import { serializeRef, type Msg } from '../messages.js';
import type { BackupLayouts } from './layouts.js';
import { MAX_ENTRIES, MAX_MANIFEST_BYTES, checkManifest } from './manifest.js';
import type { BackupPaths } from './paths.js';
import { NOT_CHECKED, toBackupDto, type BackupRecords } from './records.js';
import { MANIFEST_NAME } from './world.js';

// a backup from the target has no known unpacked size; the restore checks the free space against the measured one
const MAX_FETCHED_BYTES = 4 * 1024 ** 4;

export interface BackupAdoptionOptions {
  db: Db;
  bus: EventBus;
  lock: KeyedLock;
  paths: BackupPaths;
  layouts: BackupLayouts;
  records: BackupRecords;
}

// Backups brought back from the backup target (copies.ts)
export class BackupAdoption {
  constructor(private readonly options: BackupAdoptionOptions) {}

  // the finished backup of a server with this file name, and whether its archive is still there
  async findArchive(serverId: string, fileName: string): Promise<{ row: Backup; present: boolean } | null> {
    const row = (await this.options.db.select().from(backups).where(and(eq(backups.serverId, serverId), eq(backups.fileName, fileName))))[0];
    if (row === undefined) return null;
    const info = await lstat(await this.options.paths.archiveFile(row)).catch(() => null);
    return { row, present: row.status === 'running' || info?.isFile() === true };
  }

  // Takes over a downloaded archive (`part`, in the backup folder of the server) as a backup of this server, after the
  // same checks a restore makes. A row whose file was lost gets its file back; otherwise a manual backup is added: the
  // schedule only ever deletes automatic ones, so an old copy is not removed again with the next backup.
  async adoptArchive(serverId: string, part: string, source: { fileName: string; createdAt: Date; note: Msg }, checkpoint: () => void): Promise<BackupDto> {
    const { paths, layouts, records } = this.options;
    const server = await records.server(serverId);
    const layout = await layouts.describe(server);
    const summary = await inspectTarGz(part, { file: MANIFEST_NAME, maxFileBytes: MAX_MANIFEST_BYTES, maxBytes: MAX_FETCHED_BYTES, maxEntries: MAX_ENTRIES, checkpoint });
    const manifest = checkManifest(summary.file, summary.topLevel.filter((name) => name !== MANIFEST_NAME), layout);
    if (manifest.game !== undefined && manifest.game !== server.game) {
      throw new AppError(422, 'BACKUP_OTHER_GAME', 'This backup belongs to a server of another game.');
    }
    const sizeBytes = (await stat(part)).size;
    return this.options.lock.run(serverId, async () => {
      checkpoint();
      await records.server(serverId);
      const found = await this.findArchive(serverId, source.fileName);
      if (found?.present === true) throw new AppError(409, 'BACKUP_COPY_PRESENT', 'This backup is already here.');
      const content = { status: 'ok' as const, sizeBytes, rawBytes: summary.bytes, includesConfig: manifest.configItems.length > 0, levelName: manifest.levelName, worlds: JSON.stringify(manifest.worlds), error: null, errorRef: null, ...NOT_CHECKED };
      const offsite = { offsiteState: 'copied' as const, offsiteError: null, offsiteAt: new Date() };
      const final = await paths.archiveFile({ serverId, fileName: source.fileName });
      if (found !== null) {
        const { row } = found;
        return records.withoutCheck(row.id, async () => {
          await renameWithRetry(part, final);
          return toBackupDto(await records.settle(row, { ...content, ...offsite }));
        });
      }
      await renameWithRetry(part, final);
      const row: Backup = {
        id: randomUUID(),
        serverId,
        kind: 'manual',
        fileName: source.fileName,
        note: source.note.text,
        noteRef: serializeRef(source.note.ref),
        createdAt: source.createdAt,
        finishedAt: new Date(),
        ...content,
        ...offsite,
      };
      try {
        await this.options.db.transaction((tx) => tx.insert(backups).values(row));
      } catch (error) {
        await rm(final, { force: true }).catch(() => undefined);
        throw error;
      }
      this.options.bus.emit({ type: 'backup.changed', serverId, backupId: row.id, kind: row.kind, status: row.status, error: null, errorRef: null });
      return toBackupDto(row);
    });
  }
}
