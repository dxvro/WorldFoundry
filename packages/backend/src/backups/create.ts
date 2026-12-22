import type { BackupDto } from '../contract.js';
import type { BackupKind } from '../db/enums.js';
import type { Backup } from '../db/schema.js';
import { AppError, errorMsg } from '../http/errors.js';
import type { KeyedLock } from '../lib/keyed-lock.js';
import type { Logger } from '../lib/logger.js';
import { msg, type Msg } from '../messages.js';
import type { ProcessManager } from '../process/manager.js';
import type { BackupJobs } from './jobs.js';
import type { BackupLayouts } from './layouts.js';
import { toBackupDto, type BackupRecords } from './records.js';
import { delay, type SaveTimings } from './save.js';
import { BUSY_STATES, assertStopped, needsStop, whileRunningOf } from './server-state.js';
import { collectLayout, hasLayoutData } from './world.js';
import type { BackupWriter } from './writer.js';

export interface BackupCreatorOptions {
  manager: ProcessManager;
  lock: KeyedLock;
  layouts: BackupLayouts;
  records: BackupRecords;
  jobs: BackupJobs;
  writer: BackupWriter;
  timings: SaveTimings;
  logger: Logger;
}

// The ways a backup comes about: on request, by schedule, as a safety copy, or from a prepared folder
export class BackupCreator {
  constructor(private readonly options: BackupCreatorOptions) {}

  // Validates, records the backup as "running" and returns at once; the archive is written in the background.
  // `restart`: a running server of a game without a save command may be stopped for the backup and started again.
  async start(
    serverId: string,
    kind: Exclude<BackupKind, 'safety'>,
    includeConfig?: boolean,
    options: { restart?: boolean; note?: string | null } = {},
  ): Promise<BackupDto> {
    const { manager, lock, jobs, writer } = this.options;
    if (jobs.stopping) throw new AppError(503, 'SHUTTING_DOWN', 'The application is shutting down.');
    if (jobs.isRunning(serverId)) throw new AppError(409, 'BACKUP_IN_PROGRESS', 'A backup is already running for this server.');
    lock.assertFree(serverId);
    const slot = jobs.reserve(serverId);
    let queued = false;
    try {
      const server = await this.options.records.server(serverId);
      if (BUSY_STATES.has(manager.status(serverId).state)) {
        throw new AppError(409, 'BACKUP_SERVER_BUSY', 'The server is starting or stopping. Please wait until it is running or stopped.');
      }
      const layout = await this.options.layouts.checked(server);
      const withConfig = (includeConfig ?? server.backupIncludeConfig) && layout.configFiles.length + layout.configDirs.length > 0;
      const level = layout.levelName;
      const restart = whileRunningOf(layout) === 'restart' && manager.isRunning(serverId);
      if (restart && options.restart !== true) throw needsStop();
      // a server that is stopped for the backup may write its world only while stopping; the writer checks again then
      if (!restart && !(await hasLayoutData(layout, level, withConfig))) {
        throw new AppError(
          409,
          'BACKUP_NOTHING_TO_SAVE',
          `There is no world data to back up yet (folder "${level}" is missing). The server must have been started once.`,
        );
      }
      const row = await writer.begin(server, kind, withConfig, options.note ?? null);
      const run = (): Promise<unknown> => lock.run(serverId, () => writer.write(row));
      slot.fill(restart ? this.withRestart(row, run) : run());
      queued = true;
      return toBackupDto(row);
    } finally {
      if (!queued) slot.release();
    }
  }

  // runs one backup to completion (scheduler)
  async startAndWait(serverId: string, kind: Exclude<BackupKind, 'safety'>, options: { restart?: boolean } = {}): Promise<BackupDto> {
    const dto = await this.start(serverId, kind, undefined, options);
    await this.options.jobs.ended(serverId);
    return toBackupDto(await this.options.records.get(serverId, dto.id));
  }

  // A safety copy of the current world for another operation that is about to replace it (world import, a change
  // of the Minecraft version). The caller holds the server's lock; null means there was nothing to save. Throws when
  // the copy cannot be made.
  async safetyBackupLocked(serverId: string, note: Msg, includeConfig = false): Promise<BackupDto | null> {
    const { writer } = this.options;
    if (this.options.jobs.isRunning(serverId)) throw new AppError(409, 'BACKUP_IN_PROGRESS', 'A backup is currently running for this server.');
    const server = await this.options.records.server(serverId);
    const layout = await this.options.layouts.checked(server);
    const current = await collectLayout(layout, layout.levelName, false);
    if (current.worlds.length === 0) return null;
    return toBackupDto(await writer.write(await writer.begin(server, 'safety', includeConfig, note)));
  }

  // A running game without a save command: stop it, back up, start it again, even when the backup failed.
  private async withRestart(row: Backup, run: () => Promise<unknown>): Promise<unknown> {
    const { manager, jobs, timings, logger } = this.options;
    const serverId = row.serverId;
    manager.announce(serverId, msg('BACKUP_RESTART_STOPPING'));
    try {
      await manager.stop(serverId);
    } catch {
      // it stopped on its own in the meantime
    }
    const deadline = Date.now() + (timings.stopWaitMs ?? 3_900_000);
    while (manager.isRunning(serverId) && Date.now() < deadline && !jobs.stopping) await delay(Math.min(250, timings.pollMs ?? 250));
    try {
      return await run();
    } finally {
      if (!jobs.stopping && !manager.isRunning(serverId)) {
        manager.announce(serverId, msg('BACKUP_RESTART_STARTING'));
        await manager.start(serverId).catch((error: unknown) => {
          const reason = errorMsg(error, msg('UNEXPECTED_ERROR'));
          logger.error({ err: error, serverId }, 'The server could not be started again after the backup');
          manager.announce(serverId, msg('BACKUP_RESTART_FAILED', { reason }));
        });
      }
    }
  }

  // A world prepared in `folder`, laid out like a backup of this server, becomes a finished manual backup. The world
  // import of games other than Minecraft goes through it, so the import is restored like any backup (with the safety
  // copy of the current world) and stays available under Backups.
  async storeFolder(serverId: string, folder: string, note: Msg): Promise<BackupDto> {
    const { manager, records, writer } = this.options;
    assertStopped(manager, serverId);
    if (this.options.jobs.isRunning(serverId)) throw new AppError(409, 'BACKUP_IN_PROGRESS', 'A backup is currently running for this server.');
    return this.options.lock.run(serverId, async () => {
      assertStopped(manager, serverId);
      const server = await records.server(serverId);
      const layout = await this.options.layouts.checked(server);
      const row = await writer.begin(server, 'manual', true, note);
      try {
        return toBackupDto(await writer.write(row, { ...layout, root: folder, linkRoot: folder }));
      } catch (error) {
        // an import that could not be stored leaves no failed backup behind
        await records.delete(row).catch(() => undefined);
        throw error;
      }
    });
  }
}
