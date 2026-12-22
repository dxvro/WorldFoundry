import { createReadStream } from 'node:fs';
import { lstat } from 'node:fs/promises';
import type { BackupCheckSettings, BackupDto, BackupListResponse, BackupSchedule, BackupWhileRunning } from '../contract.js';
import type { Db } from '../db/client.js';
import type { BackupKind } from '../db/enums.js';
import type { Backup, Server } from '../db/schema.js';
import type { EventBus } from '../events/bus.js';
import { AppError } from '../http/errors.js';
import { freeBytes, type FreeSpaceReader } from '../lib/disk.js';
import type { KeyedLock } from '../lib/keyed-lock.js';
import type { Leftovers } from '../lib/leftovers.js';
import { silentLogger, type Logger } from '../lib/logger.js';
import type { Msg } from '../messages.js';
import type { ProcessManager } from '../process/manager.js';
import { SettingsStore } from '../settings/store.js';
import { BackupAdoption } from './adopt.js';
import { BackupChecks } from './check.js';
import { BackupCleanup, type BackupDisposal } from './cleanup.js';
import { BackupCreator } from './create.js';
import { BackupJobs } from './jobs.js';
import { BackupLayouts, type LayoutSource } from './layouts.js';
import { BackupPaths } from './paths.js';
import { BackupRecords, toBackupDto } from './records.js';
import { BackupRestorer, type RestoreResult } from './restore.js';
import { BackupRetention } from './retention.js';
import { DEFAULT_SAVE_TIMINGS, type SaveTimings } from './save.js';
import { BackupPlanner } from './schedule.js';
import type { BackupScheduleInput } from './schemas.js';
import { whileRunningOf } from './server-state.js';
import { BackupWriter } from './writer.js';

export { BACKUP_NOTE_MAX, BACKUP_SCHEDULE_MODES, BackupScheduleSchema, CreateBackupSchema, UpdateBackupNoteSchema, type BackupScheduleInput, type BackupScheduleMode } from './schemas.js';
export { BackupCheckSettingsSchema } from './check.js';
export type { BackupDisposal } from './cleanup.js';
export { toBackupDto } from './records.js';
export type { RestoreResult } from './restore.js';
export { RESTART_POSTPONE_MAX_MS } from './schedule.js';
export { whileRunningOf } from './server-state.js';

export interface BackupServiceOptions {
  db: Db;
  serversDir: string;
  backupsDir: string;
  // working folder for checking backups, used by nothing else
  checksDir: string;
  lock: KeyedLock;
  bus: EventBus;
  manager: ProcessManager;
  // deletes what an interrupted run left behind, after the start
  leftovers: Leftovers;
  logger?: Logger;
  freeSpace?: FreeSpaceReader;
  saveTimings?: SaveTimings;
  // the folders a backup of a server holds, per game; Minecraft when absent (tests)
  layoutOf?: LayoutSource;
  // a backup was written: copies to the backup target start from here
  onArchived?: (row: Backup) => Promise<void>;
  // a check found a backup that cannot be restored
  onBroken?: (row: Backup, reason: string) => Promise<void>;
  // how often a waiting check looks whether the backups are done (tests)
  checkPollMs?: number;
}

// What the rest of the application uses of the backups. The work is done by the modules next to this one,
// where the methods are described.
export class BackupService {
  private readonly lock: KeyedLock;
  private readonly freeSpace: FreeSpaceReader;
  private readonly jobs = new BackupJobs();
  private readonly paths: BackupPaths;
  private readonly layouts: BackupLayouts;
  private readonly records: BackupRecords;
  private readonly checks: BackupChecks;
  private readonly creator: BackupCreator;
  private readonly retention: BackupRetention;
  private readonly planner: BackupPlanner;
  private readonly restorer: BackupRestorer;
  private readonly adoption: BackupAdoption;
  private readonly cleanup: BackupCleanup;

  constructor(options: BackupServiceOptions) {
    const { db, bus, manager, lock } = options;
    const logger = options.logger ?? silentLogger;
    const measured = options.freeSpace ?? freeBytes;
    const timings = options.saveTimings ?? DEFAULT_SAVE_TIMINGS;
    const jobs = this.jobs;
    const paths = new BackupPaths(options.serversDir, options.backupsDir);
    const layouts = new BackupLayouts(paths, options.layoutOf);
    const records = new BackupRecords(db, bus, paths);
    const checks = new BackupChecks({
      dir: options.checksDir,
      manager,
      paths,
      layouts,
      records,
      jobs,
      bus,
      settings: new SettingsStore(db),
      leftovers: options.leftovers,
      freeSpace: measured,
      logger,
      onBroken: options.onBroken,
      // an older one that stayed because of it can go now
      onFine: async (row, stopping) => {
        if (row.kind !== 'auto' || !(await checks.settings()).automatic) return;
        await lock.run(row.serverId, async () => {
          // the wait for the lock can last into the end of the application; the next scheduled backup does it then
          if (!stopping.aborted) await this.retention.pruneAutomatic(row.serverId);
        });
      },
      pollMs: options.checkPollMs,
    });
    records.withoutCheck = (backupId, task) => checks.without(backupId, task);
    // for everything that makes or restores a backup: a running check gives its space back first
    const freeSpace: FreeSpaceReader = async (dir) => {
      await checks.makeWay();
      return measured(dir);
    };
    const writer = new BackupWriter({ db, manager, paths, layouts, records, jobs, freeSpace, timings, logger, onArchived: options.onArchived });
    this.lock = lock;
    this.freeSpace = measured;
    this.paths = paths;
    this.layouts = layouts;
    this.records = records;
    this.checks = checks;
    this.creator = new BackupCreator({ manager, lock, layouts, records, jobs, writer, timings, logger });
    this.retention = new BackupRetention(paths, layouts, records, freeSpace, logger, async () => (await checks.settings()).automatic);
    this.planner = new BackupPlanner({ db, bus, manager, lock, layouts, records, jobs, creator: this.creator, retention: this.retention, logger, onScheduled: (backup) => checks.afterScheduled(backup) });
    this.restorer = new BackupRestorer({ manager, lock, paths, layouts, records, jobs, writer, freeSpace, logger });
    this.adoption = new BackupAdoption({ db, bus, lock, paths, layouts, records });
    this.cleanup = new BackupCleanup({ db, paths, records, checks, leftovers: options.leftovers, logger });
  }

  // folder holding all backup archives (the import checks its free space for the safety backup)
  get directory(): string {
    return this.paths.backupsDir;
  }

  // ---- queries -----------------------------------------------------------------------------

  async list(serverId: string): Promise<BackupListResponse> {
    const server = await this.records.server(serverId);
    const rows = await this.records.list(serverId);
    return {
      backups: rows.map((row) => toBackupDto(row, this.checks.progress(row.id))),
      schedule: await this.schedule(server),
      totalBytes: rows.reduce((sum, row) => sum + row.sizeBytes, 0),
      freeBytes: await this.freeSpace(this.paths.backupsDir),
      running: this.jobs.isRunning(serverId),
      // a damaged layout (an invalid level-name) must not hide the list; the start of a backup reports it. "restart"
      // is the careful guess: the interface asks first, and the backend decides by the real layout anyway.
      whileRunning: await this.layouts.describe(server).then(whileRunningOf, (): BackupWhileRunning => (server.game === 'minecraft' ? 'pause' : 'restart')),
    };
  }

  async summary(serverId: string): Promise<{ count: number; sizeBytes: number }> {
    const rows = await this.records.list(serverId);
    return { count: rows.length, sizeBytes: rows.reduce((sum, row) => sum + row.sizeBytes, 0) };
  }

  isBusy(serverId: string): boolean {
    return this.jobs.isBusy(serverId);
  }

  idle(): Promise<void> {
    return this.jobs.idle();
  }

  async shutdown(timeoutMs?: number): Promise<void> {
    await Promise.all([this.jobs.shutdown(timeoutMs), this.checks.shutdown(timeoutMs)]);
  }

  // a lookup for the download route: validated row and absolute file
  async locate(serverId: string, backupId: string): Promise<{ row: Backup; file: string; size: number }> {
    const row = await this.records.get(serverId, backupId);
    if (row.status !== 'ok') throw new AppError(409, 'BACKUP_NOT_READY', 'This backup is not finished and cannot be downloaded.');
    const file = await this.paths.archiveFile(row);
    const info = await lstat(file).catch(() => null);
    if (info === null || info.isSymbolicLink() || !info.isFile()) {
      throw new AppError(404, 'BACKUP_FILE_MISSING', 'The backup file is missing from the data folder.');
    }
    return { row, file, size: info.size };
  }

  openDownload(file: string): ReturnType<typeof createReadStream> {
    return createReadStream(file);
  }

  // ---- creating ----------------------------------------------------------------------------

  start(
    serverId: string,
    kind: Exclude<BackupKind, 'safety'>,
    includeConfig?: boolean,
    options: { restart?: boolean; note?: string | null } = {},
  ): Promise<BackupDto> {
    return this.creator.start(serverId, kind, includeConfig, options);
  }

  startAndWait(serverId: string, kind: Exclude<BackupKind, 'safety'>, options: { restart?: boolean } = {}): Promise<BackupDto> {
    return this.creator.startAndWait(serverId, kind, options);
  }

  safetyBackupLocked(serverId: string, note: Msg, includeConfig = false): Promise<BackupDto | null> {
    return this.creator.safetyBackupLocked(serverId, note, includeConfig);
  }

  storeFolder(serverId: string, folder: string, note: Msg): Promise<BackupDto> {
    return this.creator.storeFolder(serverId, folder, note);
  }

  // ---- changing and deleting ---------------------------------------------------------------

  pruneAutomatic(serverId: string): Promise<number> {
    return this.retention.pruneAutomatic(serverId);
  }

  remove(serverId: string, backupId: string): Promise<void> {
    return this.lock.run(serverId, async () => {
      const row = await this.records.get(serverId, backupId);
      if (row.status === 'running') throw new AppError(409, 'BACKUP_IN_PROGRESS', 'This backup is currently being created and cannot be deleted.');
      await this.records.delete(row);
    });
  }

  async updateNote(serverId: string, backupId: string, note: string | null): Promise<BackupDto> {
    return toBackupDto(await this.records.updateNote(serverId, backupId, note), this.checks.progress(backupId));
  }

  // ---- checking ----------------------------------------------------------------------------

  check(serverId: string, backupId: string): Promise<BackupDto> {
    return this.checks.request(serverId, backupId);
  }

  checkSettings(): Promise<BackupCheckSettings> {
    return this.checks.settings();
  }

  setCheckSettings(settings: BackupCheckSettings): Promise<BackupCheckSettings> {
    return this.checks.setSettings(settings);
  }

  // for a task that measures the free space: a running check gives back what it has unpacked, and starts again later
  makeWay(): Promise<void> {
    return this.checks.makeWay();
  }

  // before the servers are stopped, which can take minutes
  stopChecks(): void {
    this.checks.stop();
  }

  checksIdle(): Promise<void> {
    return this.checks.idle();
  }

  // ---- schedule ----------------------------------------------------------------------------

  schedule(server: Server, now?: number): Promise<BackupSchedule> {
    return this.planner.schedule(server, now);
  }

  setSchedule(serverId: string, input: BackupScheduleInput, now?: number): Promise<BackupSchedule> {
    return this.planner.setSchedule(serverId, input, now);
  }

  runDue(now?: number): Promise<number> {
    return this.planner.runDue(now);
  }

  // ---- boot and removal --------------------------------------------------------------------

  recoverInterrupted(): Promise<number> {
    return this.cleanup.recoverInterrupted();
  }

  dispose(server: Pick<Server, 'id' | 'name' | 'loader' | 'mcVersion'>, mode: BackupDisposal): Promise<void> {
    return this.cleanup.dispose(server, mode);
  }

  // ---- restoring ---------------------------------------------------------------------------

  restore(serverId: string, backupId: string): Promise<RestoreResult> {
    return this.restorer.restore(serverId, backupId);
  }

  findArchive(serverId: string, fileName: string): Promise<{ row: Backup; present: boolean } | null> {
    return this.adoption.findArchive(serverId, fileName);
  }

  adoptArchive(serverId: string, part: string, source: { fileName: string; createdAt: Date; note: Msg }, checkpoint: () => void): Promise<BackupDto> {
    return this.adoption.adoptArchive(serverId, part, source, checkpoint);
  }
}
