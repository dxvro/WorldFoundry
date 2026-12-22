import { randomUUID } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { extractTarGz } from '../archive/tar.js';
import type { BackupCheck, BackupCheckSettings, BackupDto } from '../contract.js';
import type { Backup } from '../db/schema.js';
import type { EventBus } from '../events/bus.js';
import { AppError, errorMsg } from '../http/errors.js';
import { assertFreeSpace, type FreeSpaceReader } from '../lib/disk.js';
import type { Leftovers } from '../lib/leftovers.js';
import type { Logger } from '../lib/logger.js';
import { removeFromServer } from '../lib/server-files.js';
import { msg, serializeRef, type Msg } from '../messages.js';
import { lockedFileError } from '../mods/fs-errors.js';
import type { ProcessManager } from '../process/manager.js';
import type { SettingsStore } from '../settings/store.js';
import type { BackupJobs } from './jobs.js';
import type { BackupLayouts } from './layouts.js';
import { MAX_ENTRIES, readManifest, readManifestOfOtherSettings, type Manifest } from './manifest.js';
import type { BackupPaths } from './paths.js';
import { parseWorlds, toBackupDto, type BackupRecords } from './records.js';
import { MIB } from './space.js';
import { checkWorldFiles } from './world-check.js';
import { MANIFEST_NAME, type BackupLayout } from './world.js';

export const BackupCheckSettingsSchema = z.object({ automatic: z.boolean() }).strict();

// 'true' or 'false'; missing: on
const AUTOMATIC_SETTING = 'backups.check';
// the same reserve a restore leaves free
const RESERVE = 64 * MIB;
// how often the free space is looked at while unpacking
const SPACE_EVERY = 64 * MIB;
// after this much work the check rests as long as the work took, so that it takes half of a disk or a core at most
const WORK_MS = 50;
const MAX_REST_MS = 250;
const POLL_MS = 1000;
// a check that had to give way this often in a row is given up
const MAX_TRIES = 5;

// The errors that are the fault of the archive. Everything else (no space, no permission, a failing disk, settings of the
// server that cannot be read) says nothing about it.
const ARCHIVE_FAULTS: ReadonlySet<string> = new Set([
  'ARCHIVE_CORRUPT',
  'ARCHIVE_TOO_LARGE',
  'ARCHIVE_UNSAFE',
  'BACKUP_INVALID',
  'BACKUP_LEVEL_INVALID',
  'BACKUP_CHECK_MISSING',
  'BACKUP_CHECK_INCOMPLETE',
  'BACKUP_CHECK_WORLD_FILE',
]);

// thrown by an error of the archive, so that the same code from anywhere else is never taken for one
class ArchiveFault extends Error {
  constructor(readonly fault: AppError) {
    super(fault.message);
  }
}

async function ofArchive<T>(step: Promise<T>): Promise<T> {
  try {
    return await step;
  } catch (error) {
    throw error instanceof AppError && ARCHIVE_FAULTS.has(error.code) ? new ArchiveFault(error) : error;
  }
}

// why a running check is ended: it starts again later, or it is over
const GIVE_WAY = Symbol('give way');

interface Job {
  serverId: string;
  backupId: string;
  kind: Backup['kind'];
  // how often it gave way
  gaveWay: number;
}

interface Running extends Job {
  abort: AbortController;
  done: Promise<void>;
  // shown as being checked
  visible: boolean;
}

export interface BackupChecksOptions {
  // working folder of the checks alone; everything in it is deleted at the start
  dir: string;
  manager: ProcessManager;
  paths: BackupPaths;
  layouts: BackupLayouts;
  records: BackupRecords;
  jobs: BackupJobs;
  bus: EventBus;
  settings: SettingsStore;
  leftovers: Leftovers;
  freeSpace: FreeSpaceReader;
  logger: Logger;
  onBroken?: ((row: Backup, reason: string) => Promise<void>) | undefined;
  // after a good result, when the check itself is over
  onFine: (row: Backup, stopping: AbortSignal) => Promise<void>;
  pollMs?: number | undefined;
}

// Tries backups out: unpacks them like a restore, but into a folder of its own, and looks at the result. The archive is
// only read, and the folder of the server is not touched, so the lock of the server is not taken.
//
// One check runs at a time, and only while no backup is made or restored. It gives way to one that begins (see
// makeWay) and starts again from the beginning afterwards, MAX_TRIES times at most. A backup that is deleted, by hand or
// by the retention, or restored ends its check first, and none starts until that is done (see without): the archive is
// never deleted while it is read.
export class BackupChecks {
  private readonly queue: Job[] = [];
  private current: Running | null = null;
  private worker: Promise<void> | null = null;
  private readonly stopping = new AbortController();
  // the backups whose archives others need for themselves
  private readonly taken = new Set<(job: Pick<Job, 'serverId' | 'backupId'>) => boolean>();

  constructor(private readonly options: BackupChecksOptions) {}

  private get stopped(): boolean {
    return this.stopping.signal.aborted;
  }

  // ---- settings ----------------------------------------------------------------------------

  async settings(): Promise<BackupCheckSettings> {
    return { automatic: (await this.options.settings.get(AUTOMATIC_SETTING)) !== 'false' };
  }

  async setSettings({ automatic }: BackupCheckSettings): Promise<BackupCheckSettings> {
    await this.options.settings.set(AUTOMATIC_SETTING, automatic ? 'true' : 'false');
    return this.settings();
  }

  // ---- queue -------------------------------------------------------------------------------

  progress(backupId: string): BackupCheck['progress'] {
    if (this.current?.backupId === backupId && this.current.visible) return 'running';
    return this.queue.some((job) => job.backupId === backupId) ? 'waiting' : null;
  }

  // by hand: refused at once when the check cannot be made
  async request(serverId: string, backupId: string): Promise<BackupDto> {
    const { records, freeSpace } = this.options;
    const row = await records.get(serverId, backupId);
    if (row.status !== 'ok') throw new AppError(409, 'BACKUP_NOT_READY', 'This backup is not finished and cannot be checked.');
    await this.archiveOf(row);
    // the folder of another check takes space it gives back; this one is looked at again when its turn comes
    if (this.current === null) await assertFreeSpace(freeSpace, this.options.dir, row.rawBytes + RESERVE, 'backup-check');
    if (this.stopped) throw new AppError(503, 'SHUTTING_DOWN', 'The application is shutting down.');
    if (this.isTaken({ serverId, backupId })) throw new AppError(409, 'SERVER_BUSY', 'This backup is being restored, replaced or deleted right now.');
    if (this.progress(backupId) !== null) throw new AppError(409, 'BACKUP_CHECK_IN_PROGRESS', 'This backup is already being checked.');
    this.push(row);
    return toBackupDto(row, this.progress(backupId));
  }

  // after a scheduled backup
  async afterScheduled(backup: Pick<BackupDto, 'id' | 'serverId' | 'kind' | 'status'>): Promise<void> {
    if (backup.status !== 'ok' || !(await this.settings()).automatic || this.stopped || this.progress(backup.id) !== null || this.isTaken({ serverId: backup.serverId, backupId: backup.id })) return;
    this.push(backup);
  }

  private push(row: Pick<Backup, 'id' | 'serverId' | 'kind'>): void {
    this.queue.push({ serverId: row.serverId, backupId: row.id, kind: row.kind, gaveWay: 0 });
    this.options.records.announceUpdate(row);
    this.work();
  }

  private work(): void {
    if (this.worker !== null || this.stopped || this.queue.length === 0) return;
    this.worker = this.run().finally(() => {
      this.worker = null;
      // added in the last moment
      this.work();
    });
  }

  private async run(): Promise<void> {
    while (this.queue.length > 0 && !this.stopped) {
      if (this.options.jobs.anyBusy) {
        await rest(this.options.pollMs ?? POLL_MS, this.stopping.signal);
        continue;
      }
      const job = this.queue.shift() as Job;
      const current: Running = { ...job, abort: new AbortController(), done: Promise.resolve(), visible: true };
      this.current = current;
      let fine: Backup | null = null;
      current.done = this.check(current).then((row) => {
        fine = row;
      });
      await current.done;
      this.current = null;
      // only now: it takes the lock of a server, whose owner may just have waited for the end of the check
      if (fine !== null && !this.stopped) await this.afterFine(fine);
      // what it gave way to may still be about to begin
      if (current.abort.signal.reason === GIVE_WAY) await rest(this.options.pollMs ?? POLL_MS, this.stopping.signal);
    }
  }

  private async afterFine(row: Backup): Promise<void> {
    try {
      await this.options.onFine(row, this.stopping.signal);
    } catch (error) {
      // the server was deleted meanwhile
      if (error instanceof AppError && error.code === 'SERVER_NOT_FOUND') return;
      this.options.logger.warn({ err: error, serverId: row.serverId }, 'Older backups could not be deleted after a check');
    }
  }

  // ---- ending ------------------------------------------------------------------------------

  // Ends the running check and waits until its folder is gone; it starts again later. Backups, restores and other
  // tasks ask for the free space before they write: this comes first, so that the folder neither makes them fail nor
  // makes the retention delete old backups for more room.
  async makeWay(): Promise<void> {
    this.current?.abort.abort(GIVE_WAY);
    await this.current?.done;
  }

  // For a task that deletes, replaces or restores a backup: its check ends first, and none starts until the task is done
  without<T>(backupId: string, task: () => Promise<T>): Promise<T> {
    return this.withoutWhere((job) => job.backupId === backupId, task);
  }

  withoutServer<T>(serverId: string, task: () => Promise<T>): Promise<T> {
    return this.withoutWhere((job) => job.serverId === serverId, task);
  }

  private async withoutWhere<T>(matches: (job: Pick<Job, 'serverId' | 'backupId'>) => boolean, task: () => Promise<T>): Promise<T> {
    this.taken.add(matches);
    try {
      await this.endWhere(matches);
      return await task();
    } finally {
      this.taken.delete(matches);
    }
  }

  private isTaken(job: Pick<Job, 'serverId' | 'backupId'>): boolean {
    return [...this.taken].some((matches) => matches(job));
  }

  private async endWhere(matches: (job: Pick<Job, 'serverId' | 'backupId'>) => boolean): Promise<void> {
    for (;;) {
      this.dropWaiting(matches);
      const { current } = this;
      if (current === null || !matches(current)) return;
      current.abort.abort(new AppError(409, 'BACKUP_CHECK_ENDED', msg('BACKUP_CHECK_ENDED').text));
      await current.done;
      // it had already been told to give way, and waits again
      if (!this.queue.some(matches)) return;
    }
  }

  private dropWaiting(matches: (job: Job) => boolean): void {
    for (let index = this.queue.length - 1; index >= 0; index--) {
      const job = this.queue[index] as Job;
      if (!matches(job)) continue;
      this.queue.splice(index, 1);
      this.options.records.announceUpdate({ id: job.backupId, serverId: job.serverId, kind: job.kind });
    }
  }

  // no more checks; the running one ends soon
  stop(): void {
    this.stopping.abort();
    this.dropWaiting(() => true);
    this.current?.abort.abort(new AppError(503, 'BACKUP_CHECK_SHUTDOWN', msg('BACKUP_CHECK_SHUTDOWN').text));
  }

  // the whole worker, not only the check: after a good one it deletes older backups, which needs the database
  async shutdown(timeoutMs = 15_000): Promise<void> {
    this.stop();
    await Promise.race([this.idle(), new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref())]);
  }

  // until nothing is left to check
  async idle(): Promise<void> {
    while (this.worker !== null) await this.worker;
  }

  // what a crash left behind
  async collectLeftovers(): Promise<void> {
    await this.options.leftovers.addContents(this.options.dir);
  }

  // ---- the check ---------------------------------------------------------------------------

  private async archiveOf(row: Backup): Promise<string> {
    const archive = await this.options.paths.archiveFile(row);
    const info = await lstat(archive).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (info?.isFile() !== true) throw new AppError(404, 'BACKUP_FILE_MISSING', 'The backup file is missing from the data folder.');
    return archive;
  }

  // never throws; the backup when it is fine
  private async check(job: Running): Promise<Backup | null> {
    const { records, logger } = this.options;
    const { signal } = job.abort;
    let row: Backup;
    try {
      row = await records.get(job.serverId, job.backupId);
    } catch (error) {
      if (!(error instanceof AppError)) logger.error({ err: error, serverId: job.serverId, backupId: job.backupId }, 'A backup could not be checked');
      // else deleted meanwhile
      return null;
    }
    if (row.status !== 'ok') return null;
    records.announceUpdate(row);
    const gaveWay = (): boolean => signal.reason === GIVE_WAY && !this.stopped;
    let outcome: { state: 'ok' } | { state: 'broken' | 'failed'; reason: Msg };
    try {
      await this.tryOut(row, signal);
      outcome = { state: 'ok' };
    } catch (error) {
      if (signal.aborted) {
        if (gaveWay() && job.gaveWay + 1 < MAX_TRIES) {
          this.queue.unshift({ serverId: job.serverId, backupId: job.backupId, kind: job.kind, gaveWay: job.gaveWay + 1 });
          job.visible = false;
          records.announceUpdate(row);
          return null;
        }
        outcome = { state: 'failed', reason: gaveWay() ? msg('BACKUP_CHECK_GAVE_WAY') : errorMsg(signal.reason, msg('BACKUP_CHECK_SHUTDOWN')) };
      } else if (error instanceof ArchiveFault) {
        outcome = { state: 'broken', reason: errorMsg(error.fault, msg('BACKUP_CHECK_UNEXPECTED')) };
      } else {
        logger.warn({ err: error, serverId: row.serverId, backupId: row.id }, 'A backup could not be checked');
        outcome = { state: 'failed', reason: errorMsg(lockedFileError(error, row.fileName) ?? error, msg('BACKUP_CHECK_UNEXPECTED')) };
      }
    }
    try {
      await this.settle(row, outcome, signal.aborted && !gaveWay());
    } catch (error) {
      logger.error({ err: error, serverId: row.serverId, backupId: row.id }, 'The result of the check of a backup could not be saved');
    }
    job.visible = false;
    records.announceUpdate(row);
    return outcome.state === 'ok' ? row : null;
  }

  private async settle(row: Backup, outcome: { state: 'ok' } | { state: 'broken' | 'failed'; reason: Msg }, ended: boolean): Promise<void> {
    const { manager, records, bus, logger } = this.options;
    if (outcome.state === 'ok') {
      await records.settleCheck(row, { checkState: 'ok', checkError: null, checkErrorRef: null, checkedAt: new Date() });
      return;
    }
    const { state, reason } = outcome;
    // a check that could not be made says nothing about what an earlier one found
    const keep = state === 'failed' && (row.checkState === 'ok' || row.checkState === 'broken');
    if (!keep && !(await records.settleCheck(row, { checkState: state, checkError: reason.text, checkErrorRef: serializeRef(reason.ref), checkedAt: new Date() }))) return;
    if (state === 'failed') {
      if (!ended) manager.announce(row.serverId, msg('BACKUP_CHECK_FAILED_REASON', { fileName: row.fileName, reason }));
      return;
    }
    logger.warn({ serverId: row.serverId, backupId: row.id, reason: reason.text }, 'A backup is broken');
    manager.announce(row.serverId, msg('BACKUP_CHECK_BROKEN', { fileName: row.fileName, reason }));
    bus.emit({ type: 'backup.broken', serverId: row.serverId, backupId: row.id, fileName: row.fileName, error: reason.text });
    await this.options.onBroken?.(row, reason.text);
  }

  // Throws an ArchiveFault when the backup is broken, anything else when that remains open
  private async tryOut(row: Backup, signal: AbortSignal): Promise<void> {
    const { records, layouts, freeSpace, leftovers } = this.options;
    const parent = this.options.dir;
    const server = await records.server(row.serverId);
    const layout = await layouts.describe(server);
    const archive = await this.archiveOf(row);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    await assertFreeSpace(freeSpace, parent, row.rawBytes + RESERVE, 'backup-check');
    signal.throwIfAborted();
    const dir = path.join(parent, randomUUID());
    try {
      let written = 0;
      let measured = 0;
      let since = performance.now();
      const pace = async (): Promise<void> => {
        signal.throwIfAborted();
        // running servers need the disk more than the check does
        if (written - measured >= SPACE_EVERY) {
          measured = written;
          await assertFreeSpace(freeSpace, parent, Math.max(0, row.rawBytes - written) + RESERVE, 'backup-check');
        }
        const worked = performance.now() - since;
        if (worked < WORK_MS) return;
        await rest(Math.min(worked, MAX_REST_MS), signal);
        signal.throwIfAborted();
        since = performance.now();
      };
      // the limits of a restore; unlike there, the end of the file with its checksum is read as well
      const { bytes } = await ofArchive(
        extractTarGz(archive, dir, {
          maxBytes: row.rawBytes + MIB,
          maxEntries: MAX_ENTRIES,
          countMetadata: false,
          checkpoint: () => signal.throwIfAborted(),
          onProgress: (total) => (written = total),
          pace,
          complete: true,
        }),
      );
      const { manifest, otherSettings } = await this.description(dir, layout);
      await this.compare(row, dir, manifest, bytes);
      await ofArchive(checkWorldFiles(server.game, dir, manifest));
      if (otherSettings) {
        throw new AppError(409, 'BACKUP_CHECK_SETTINGS', 'The backup contains settings that do not fit the server any more, for example because its port was changed.');
      }
    } finally {
      await removeFromServer(parent, dir).catch((error: unknown) => {
        this.options.logger.warn({ err: error, folder: dir }, 'The folder of a backup check could not be deleted yet');
        leftovers.add(parent, dir);
      });
    }
  }

  private async description(dir: string, layout: BackupLayout): Promise<{ manifest: Manifest; otherSettings: boolean }> {
    // readManifest takes any failure to read the description for a missing one
    await lstat(path.join(dir, MANIFEST_NAME)).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
    try {
      return { manifest: await readManifest(dir, layout), otherSettings: false };
    } catch (error) {
      const manifest = await readManifestOfOtherSettings(dir, layout);
      if (manifest !== null) return { manifest, otherSettings: true };
      return ofArchive(Promise.reject(error as Error));
    }
  }

  // What is compared with what the backup says about itself:
  // - every world and configuration item of its description is there, a world as a folder; so are the worlds the database
  //   lists, or the file belongs to another backup;
  // - the size of all files. It cannot be exact: rawBytes is without the description for a backup made here and with it for
  //   one brought back from the backup target, and earlier versions recorded the size of a running world a moment before
  //   the copy. More than the headroom of a restore (1 MiB) in either direction is a fault; too much already ended
  //   the unpacking.
  private async compare(row: Backup, dir: string, manifest: Manifest, bytes: number): Promise<void> {
    const missing = (name: string): ArchiveFault =>
      new ArchiveFault(new AppError(422, 'BACKUP_CHECK_MISSING', `"${name}" is missing in the backup.`, undefined, { name }));
    for (const name of [...manifest.worlds, ...manifest.configItems]) {
      const info = await lstat(path.join(dir, name)).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      });
      if (info === null || (manifest.worlds.includes(name) && !info.isDirectory())) throw missing(name);
    }
    for (const name of parseWorlds(row.worlds)) if (!manifest.worlds.includes(name)) throw missing(name);
    if (bytes + MIB < row.rawBytes) throw new ArchiveFault(new AppError(422, 'BACKUP_CHECK_INCOMPLETE', 'The backup contains less than was backed up.'));
  }
}

// ends early with the signal, and does not keep the process alive
const rest = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const end = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', end);
      resolve();
    };
    const timer = setTimeout(end, ms).unref();
    signal.addEventListener('abort', end);
  });
