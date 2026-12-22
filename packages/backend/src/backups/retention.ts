import { eq } from 'drizzle-orm';
import { mkdir } from 'node:fs/promises';
import { backups, type Server } from '../db/schema.js';
import type { FreeSpaceReader } from '../lib/disk.js';
import type { Logger } from '../lib/logger.js';
import type { BackupLayouts } from './layouts.js';
import type { BackupPaths } from './paths.js';
import type { BackupRecords } from './records.js';
import { archiveSpace } from './space.js';
import { collectLayout } from './world.js';

const KEEP_FAILED_AUTO = 5;

// Which backups go to keep to the limits of a server. Only automatic backups are ever deleted here; manual and safety
// backups stay until the user deletes them. The caller holds the server's lock.
export class BackupRetention {
  constructor(
    private readonly paths: BackupPaths,
    private readonly layouts: BackupLayouts,
    private readonly records: BackupRecords,
    private readonly freeSpace: FreeSpaceReader,
    private readonly logger: Logger,
  ) {}

  async pruneAutomatic(serverId: string): Promise<number> {
    const server = await this.records.server(serverId);
    const rows = await this.records.list(serverId, eq(backups.kind, 'auto'));
    const good = rows.filter((row) => row.status === 'ok');
    const failed = rows.filter((row) => row.status === 'failed');
    const doomed = [...good.slice(server.backupKeepLast), ...failed.slice(KEEP_FAILED_AUTO)];
    for (const row of doomed) await this.records.delete(row);
    return doomed.length;
  }

  // Before an automatic backup: when the disk has no room for one more archive, the oldest automatic backups that
  // would be pruned afterwards anyway (everything beyond keepLast - 1) are deleted first. With "keep 1" this replaces
  // the old backup instead of failing for lack of space. Manual and safety backups are never touched.
  async makeRoomForAutomatic(server: Server): Promise<number> {
    const layout = await this.layouts.checked(server);
    const collected = await collectLayout(layout, layout.levelName, server.backupIncludeConfig);
    const needed = archiveSpace(collected.rawBytes);
    const dir = this.paths.archiveDir(server.id);
    await mkdir(dir, { recursive: true });
    const free = await this.freeSpace(dir);
    // unknown free space: nothing is deleted, the backup itself checks again
    if (free === null || free >= needed) return 0;
    const rows = await this.records.list(server.id, eq(backups.kind, 'auto'), eq(backups.status, 'ok'));
    const removable = rows.slice(Math.max(0, server.backupKeepLast - 1)).reverse();
    let removed = 0;
    for (const row of removable) {
      await this.records.delete(row);
      removed++;
      this.logger.info({ serverId: server.id, backupId: row.id }, 'Deleted the oldest automatic backup to make room for the next one');
      if (((await this.freeSpace(dir)) ?? 0) >= needed) break;
    }
    return removed;
  }
}
