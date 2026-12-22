import { eq } from 'drizzle-orm';
import { readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from '../db/client.js';
import { backups, servers, type Server } from '../db/schema.js';
import type { Leftovers } from '../lib/leftovers.js';
import type { Logger } from '../lib/logger.js';
import { msg } from '../messages.js';
import type { BackupChecks } from './check.js';
import type { BackupPaths } from './paths.js';
import { failedPatch, type BackupRecords } from './records.js';
import { STAGE_PREFIX } from './stage.js';

export type BackupDisposal = 'delete' | 'keep';

export interface BackupCleanupOptions {
  db: Db;
  paths: BackupPaths;
  records: BackupRecords;
  checks: BackupChecks;
  // deletes what an interrupted run left behind, after the start
  leftovers: Leftovers;
  logger: Logger;
}

// What remains of backups and restores: after an interrupted run, and after the deletion of a server
export class BackupCleanup {
  constructor(private readonly options: BackupCleanupOptions) {}

  // Backups that were running when the application ended are marked failed and their partial files removed. Whole folders are
  // only collected here and deleted after the start.
  async recoverInterrupted(): Promise<number> {
    const { db, paths, records, leftovers } = this.options;
    const stuck = await db.select().from(backups).where(eq(backups.status, 'running'));
    for (const row of stuck) {
      await records.settle(row, failedPatch(msg('BACKUP_INTERRUPTED_SHUTDOWN'), new Date()));
    }
    for (const name of await readdir(paths.backupsDir).catch(() => [])) {
      const dir = path.join(paths.backupsDir, name);
      // working folders of the backup target
      if (name.startsWith('.index-')) {
        leftovers.add(paths.backupsDir, dir);
        continue;
      }
      for (const file of await readdir(dir).catch(() => [])) {
        if (file.endsWith('.part') || /\.part\..*partial$/.test(file)) await rm(path.join(dir, file), { force: true }).catch(() => undefined);
      }
    }
    for (const entry of await readdir(paths.serversDir).catch(() => [])) {
      if (entry.startsWith(STAGE_PREFIX)) leftovers.add(paths.serversDir, path.join(paths.serversDir, entry));
    }
    for (const server of await db.select({ id: servers.id }).from(servers)) {
      const serverDir = paths.serverDir(server.id);
      for (const entry of await readdir(serverDir).catch(() => [])) {
        // version 0.13 and older kept the copy of a running world in the server folder
        if (entry.startsWith(STAGE_PREFIX) || entry.startsWith('.restore-new-')) leftovers.add(serverDir, path.join(serverDir, entry));
        else if (entry.startsWith('.restore-old-')) {
          this.options.logger.warn({ serverId: server.id, entry }, 'An interrupted restore left behind a folder with the old data. It is not deleted automatically.');
        }
      }
    }
    await this.options.checks.collectLeftovers();
    return stuck.length;
  }

  // What happens to the archives of a deleted server: removed, or kept with a note about whose they were
  dispose(server: Pick<Server, 'id' | 'name' | 'loader' | 'mcVersion'>, mode: BackupDisposal): Promise<void> {
    return this.options.checks.withoutServer(server.id, () => this.disposeNow(server, mode));
  }

  private async disposeNow(server: Pick<Server, 'id' | 'name' | 'loader' | 'mcVersion'>, mode: BackupDisposal): Promise<void> {
    const dir = this.options.paths.archiveDir(server.id);
    try {
      if (mode === 'delete') {
        await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } else if ((await stat(dir).catch(() => null)) !== null) {
        const note = { id: server.id, name: server.name, loader: server.loader, mcVersion: server.mcVersion, removedAt: new Date().toISOString() };
        await writeFile(path.join(dir, 'server.json'), JSON.stringify(note, null, 2), 'utf8');
      }
    } catch (error) {
      this.options.logger.warn({ err: error, serverId: server.id }, 'The backups of a deleted server could not be processed');
    }
  }
}
