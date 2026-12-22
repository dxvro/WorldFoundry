import { eq } from 'drizzle-orm';
import { mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeTarGz, type TarSource } from '../archive/tar.js';
import type { Db } from '../db/client.js';
import type { BackupKind } from '../db/enums.js';
import { backups, type Backup, type Server } from '../db/schema.js';
import { AppError, errorMsg } from '../http/errors.js';
import { assertFreeSpace, type FreeSpaceReader } from '../lib/disk.js';
import { renameWithRetry } from '../lib/fs-retry.js';
import type { Logger } from '../lib/logger.js';
import { joinMsgs, msg, parseRef, serializeRef, type Text } from '../messages.js';
import type { ProcessManager } from '../process/manager.js';
import type { BackupJobs } from './jobs.js';
import type { BackupLayouts } from './layouts.js';
import { describeBackup } from './manifest.js';
import type { BackupPaths } from './paths.js';
import { failedPatch, type BackupRecords } from './records.js';
import { SaveSession, delay, type SaveTimings } from './save.js';
import { needsStop, whileRunningOf } from './server-state.js';
import { archiveSpace } from './space.js';
import { stageFiles } from './stage.js';
import { MANIFEST_NAME, assertLayoutInside, collectLayout, newestChange, snapshotSmallFiles, type BackupLayout, type Collected } from './world.js';

// Minecraft region files are already compressed, so gzip level 1 is much faster with little size difference
const MINECRAFT_GZIP_LEVEL = 1;
// how often a backup through the game's save command is tried when the game writes its files during the copy
const SAVE_ATTEMPTS = 3;

// the game rewrote or replaced a file while it was copied
function changedDuringCopy(error: unknown): boolean {
  if (error instanceof AppError) return error.code === 'ARCHIVE_SOURCE_CHANGED';
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

export interface BackupWriterOptions {
  db: Db;
  manager: ProcessManager;
  paths: BackupPaths;
  layouts: BackupLayouts;
  records: BackupRecords;
  jobs: BackupJobs;
  freeSpace: FreeSpaceReader;
  timings: SaveTimings;
  logger: Logger;
  onArchived?: ((row: Backup) => Promise<void>) | undefined;
}

// Writes the archive of one backup, from a stopped or a running server
export class BackupWriter {
  constructor(private readonly options: BackupWriterOptions) {}

  // records a backup of the current world as "running"; write() has to follow
  async begin(server: Server, kind: BackupKind, includeConfig: boolean, note: Text | null): Promise<Backup> {
    const { levelName } = await this.options.layouts.describe(server);
    return this.options.records.insert(server, kind, includeConfig, note, levelName);
  }

  private checkpoint(serverId: string, live: boolean): () => void {
    return () => {
      this.options.jobs.assertNotStopping();
      if (live && this.options.manager.status(serverId).state !== 'online') {
        throw new AppError(409, 'BACKUP_INTERRUPTED', 'The server was stopped during the backup. The incomplete backup was discarded.');
      }
    };
  }

  // Writes the archive for a row that is already recorded. Never leaves a half-written file behind and always
  // sends save-on again after a save-off, whatever happened in between.
  write(row: Backup, source?: BackupLayout): Promise<Backup> {
    return this.options.jobs.whileWriting(() => this.writeRow(row, source));
  }

  private async writeRow(row: Backup, source?: BackupLayout): Promise<Backup> {
    const { manager, paths, records, logger } = this.options;
    const server = await records.server(row.serverId);
    const layout = source ?? (await this.options.layouts.describe(server));
    const gzipLevel = server.game === 'minecraft' ? MINECRAFT_GZIP_LEVEL : undefined;
    const dir = paths.archiveDir(row.serverId);
    const final = path.join(dir, row.fileName);
    const part = `${final}.part`;
    let session: SaveSession | null = null;
    manager.announce(row.serverId, msg(row.kind === 'safety' ? 'BACKUP_ANNOUNCE_SAFETY' : 'BACKUP_ANNOUNCE'));
    try {
      if (source === undefined) await assertLayoutInside(layout, paths.serverDir(row.serverId));
      await mkdir(dir, { recursive: true });
      const state = manager.status(row.serverId).state;
      const live = state === 'online';
      const mode = whileRunningOf(layout);
      if (live && mode === 'restart') throw needsStop();
      if (!live && state !== 'offline' && state !== 'crashed') {
        throw new AppError(409, 'BACKUP_SERVER_BUSY', 'The server is starting or stopping. Please wait until it is running or stopped.');
      }
      let collected = await collectLayout(layout, row.levelName, row.includesConfig);
      if (collected.worlds.length === 0 && collected.configItems.length === 0) {
        throw new AppError(
          409,
          'BACKUP_NOTHING_TO_SAVE',
          `There is no world data to back up yet (folder "${row.levelName}" is missing). The server must have been started once.`,
        );
      }
      await assertFreeSpace(this.options.freeSpace, dir, archiveSpace(collected.rawBytes), 'backup');

      let saveOnConfirmed = true;
      let staged: string | null = null;
      if (live && mode === 'pause') session = new SaveSession(manager, row.serverId, this.options.timings);
      try {
        try {
          if (session !== null) {
            await session.freeze();
            // chunks may have been created while the server flushed, so the list is built after the flush
            collected = await snapshotSmallFiles(await collectLayout(layout, row.levelName, row.includesConfig), undefined, undefined, (file) =>
              logger.warn({ serverId: row.serverId, file }, 'A file of the world became a link to outside of the server folder or no regular file; it is not part of the backup'),
            );
            // Saving stays paused only while the files are copied aside (a clone on file systems that can, else a
            // plain copy); the slow compression runs after save-on. Without room for the copy, it is compressed now.
            const stage = await stageFiles(collected, {
              serversDir: paths.serversDir,
              backupId: row.id,
              freeSpace: this.options.freeSpace,
              checkpoint: this.checkpoint(row.serverId, true),
            });
            if (stage !== null) {
              staged = stage.dir;
              collected = stage.collected;
            }
          }
          if (live && mode === 'save') collected = await this.writeSaved(row, layout, part, gzipLevel);
          else if (staged === null) await this.writeArchive(row, collected, part, live, gzipLevel);
        } finally {
          if (session !== null) saveOnConfirmed = await session.resume();
        }
        if (staged !== null) await this.writeArchive(row, collected, part, false, gzipLevel);
      } finally {
        if (staged !== null) await rm(staged, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
      }
      await renameWithRetry(part, final);
      const size = (await stat(final)).size;
      const latestNote = (await this.options.db.select({ note: backups.note, noteRef: backups.noteRef }).from(backups).where(eq(backups.id, row.id)))[0];
      const baseNote = latestNote !== undefined ? latestNote.note : row.note;
      const baseNoteRef = parseRef(latestNote !== undefined ? latestNote.noteRef : row.noteRef);
      const notes: Text[] = [];
      if (baseNote !== null) notes.push(baseNoteRef === null ? baseNote : { text: baseNote, ref: baseNoteRef });
      if (collected.skipped.length > 0) notes.push(msg('BACKUP_NOTE_SYMLINKS', { count: collected.skipped.length }));
      if (!saveOnConfirmed) notes.push(msg('SAVE_ON_UNCONFIRMED'));
      const joined = joinMsgs(notes);
      let done: Backup;
      try {
        done = await records.settle(row, {
          status: 'ok',
          sizeBytes: size,
          rawBytes: collected.rawBytes,
          worlds: JSON.stringify(collected.worlds),
          note: joined === null ? null : joined.text,
          noteRef: joined === null ? null : serializeRef(joined.ref),
          finishedAt: new Date(),
        });
      } catch (error) {
        await rm(final, { force: true }).catch(() => undefined);
        throw error;
      }
      if (!saveOnConfirmed) logger.warn({ serverId: row.serverId }, 'save-on was not confirmed');
      manager.announce(row.serverId, msg('BACKUP_FINISHED'));
      await this.options.onArchived?.(done).catch((error: unknown) => logger.warn({ err: error, serverId: row.serverId }, 'The copy of the backup could not be queued'));
      return done;
    } catch (error) {
      await rm(part, { force: true }).catch(() => undefined);
      const failure = errorMsg(error, msg('BACKUP_UNEXPECTED'));
      if (!(error instanceof AppError)) logger.error({ err: error, serverId: row.serverId }, 'Backup failed');
      else logger.warn({ serverId: row.serverId, code: error.code }, `Backup failed: ${failure.text}`);
      manager.announce(row.serverId, msg('BACKUP_FAILED_REASON', { reason: failure }));
      await records.settle(row, failedPatch(failure, new Date())).catch((settleError: unknown) =>
        logger.error({ err: settleError, serverId: row.serverId }, 'The failure status of the backup could not be saved'),
      );
      throw error;
    } finally {
      session?.close();
    }
  }

  private async writeArchive(row: Backup, collected: Collected, part: string, live: boolean, gzipLevel?: number): Promise<void> {
    const manifest = describeBackup(row, collected, (await this.options.records.server(row.serverId)).game);
    const sources: TarSource[] = [
      { kind: 'bytes', name: MANIFEST_NAME, data: Buffer.from(JSON.stringify(manifest, null, 2)), mtimeMs: row.createdAt.getTime(), mode: 0o644 },
      ...collected.sources,
    ];
    await writeTarGz(part, sources, { checkpoint: this.checkpoint(row.serverId, live), ...(gzipLevel === undefined ? {} : { level: gzipLevel }) });
  }

  // A running game with a save command: save, wait until the save files are quiet, copy them, and check that nothing
  // changed during the copy. A game that writes in between (an autosave) is asked again, at most SAVE_ATTEMPTS times.
  private async writeSaved(row: Backup, layout: BackupLayout, part: string, gzipLevel?: number): Promise<Collected> {
    const changeOf = (): Promise<number> => newestChange(layout.root, row.levelName, layout.worlds);
    for (let attempt = 1; ; attempt++) {
      await this.saveAndSettle(row.serverId, layout, changeOf);
      const before = await changeOf();
      const collected = await collectLayout(layout, row.levelName, row.includesConfig);
      try {
        await this.writeArchive(row, collected, part, true, gzipLevel);
        if ((await changeOf()) === before) return collected;
      } catch (error) {
        if (!changedDuringCopy(error)) throw error;
      }
      await rm(part, { force: true });
      if (attempt >= SAVE_ATTEMPTS) {
        throw new AppError(409, 'BACKUP_WORLD_BUSY', 'The game kept writing its save files during the backup. Please try again in a few minutes.');
      }
      this.options.logger.info({ serverId: row.serverId, attempt }, 'Save files changed during the backup; saving and copying again');
    }
  }

  private async saveAndSettle(serverId: string, layout: BackupLayout, changeOf: () => Promise<number>): Promise<void> {
    const { manager, timings } = this.options;
    const quietMs = timings.quietMs ?? 5_000;
    const pollMs = timings.pollMs ?? 1_000;
    const deadline = Date.now() + (timings.quietMaxMs ?? 180_000);
    const checkpoint = this.checkpoint(serverId, true);
    manager.announce(serverId, msg('BACKUP_SAVING'));
    try {
      await manager.sendCommand(serverId, layout.saveCommand as string);
    } catch (error) {
      checkpoint();
      if (error instanceof AppError && error.statusCode < 500) throw error;
      throw new AppError(502, 'BACKUP_SAVE_COMMAND_FAILED', 'The server did not take the save command, so no backup was made.');
    }
    // The game writes in the background; the copy starts once the newest change is quietMs old. A game that never
    // gets quiet is copied anyway after quietMaxMs: the check around the copy decides whether it is consistent.
    let last = await changeOf();
    let quietSince = Date.now();
    while (Date.now() < deadline) {
      await delay(pollMs);
      checkpoint();
      const now = await changeOf();
      if (now !== last) {
        last = now;
        quietSince = Date.now();
      } else if (Date.now() - quietSince >= quietMs) {
        return;
      }
    }
  }
}
