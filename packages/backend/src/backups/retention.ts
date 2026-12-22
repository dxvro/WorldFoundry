import { eq } from 'drizzle-orm';
import { mkdir } from 'node:fs/promises';
import { backups, type Backup, type Server } from '../db/schema.js';
import type { FreeSpaceReader } from '../lib/disk.js';
import type { Logger } from '../lib/logger.js';
import type { BackupLayouts } from './layouts.js';
import type { BackupPaths } from './paths.js';
import type { BackupRecords } from './records.js';
import { archiveSpace } from './space.js';
import { collectLayout } from './world.js';

const KEEP_FAILED_AUTO = 5;

// The backups beyond `keep`, in the order they are deleted: broken ones first, then the oldest. So a good or unchecked
// backup is never deleted while a broken one is kept. `rows`: newest first; `last` goes after all others.
function beyond(rows: readonly Backup[], keep: number, last?: Backup): Backup[] {
  const oldestFirst = rows.filter((row) => row !== last).reverse();
  const broken = oldestFirst.filter((row) => row.checkState === 'broken');
  const others = oldestFirst.filter((row) => row.checkState !== 'broken');
  return [...broken, ...others, ...(last === undefined ? [] : [last])].slice(0, Math.max(0, rows.length - keep));
}

// Which backups go to keep to the limits of a server. Only automatic backups are ever deleted here; manual and safety
// backups stay until the user deletes them. The caller holds the server's lock.
export class BackupRetention {
  constructor(
    private readonly paths: BackupPaths,
    private readonly layouts: BackupLayouts,
    private readonly records: BackupRecords,
    private readonly freeSpace: FreeSpaceReader,
    private readonly logger: Logger,
    // whether scheduled backups are checked
    private readonly checked: () => Promise<boolean>,
  ) {}

  // While scheduled backups are checked, the newest one that was found fine is worth more than a newer one nobody has
  // tried out yet, or that is broken
  private async lastGood(rows: readonly Backup[]): Promise<Backup | undefined> {
    return (await this.checked()) ? rows.find((row) => row.checkState === 'ok') : undefined;
  }

  async pruneAutomatic(serverId: string): Promise<number> {
    const server = await this.records.server(serverId);
    const rows = await this.records.list(serverId, eq(backups.kind, 'auto'));
    const good = rows.filter((row) => row.status === 'ok');
    const failed = rows.filter((row) => row.status === 'failed');
    // it stays until a newer one is fine: one more than the limit at most
    const kept = await this.lastGood(good);
    const doomed = [...beyond(good, server.backupKeepLast).filter((row) => row !== kept), ...failed.slice(KEEP_FAILED_AUTO)];
    for (const row of doomed) await this.records.delete(row);
    return doomed.length;
  }

  // Before an automatic backup: when the disk has no room for one more archive, the automatic backups that
  // would be pruned afterwards anyway (everything beyond keepLast - 1, broken ones first) are deleted first. With "keep 1" this replaces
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
    // the newest one that was found fine has to go too when there is no room, but only when nothing else is left
    const removable = beyond(rows, server.backupKeepLast - 1, await this.lastGood(rows));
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
