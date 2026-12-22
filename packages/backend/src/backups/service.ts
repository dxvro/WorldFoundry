import { and, desc, eq, isNotNull, or } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readdir, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { extractTarGz, inspectTarGz, writeTarGz, type TarSource } from '../archive/tar.js';
import type { BackupDto, BackupListResponse, BackupSchedule, BackupWhileRunning } from '../contract.js';
import { errorMsg } from '../http/errors.js';
import { joinMsgs, msg, parseRef, refOf, serializeRef, textOf, type MessageRef, type Msg, type Text } from '../messages.js';
import type { Db } from '../db/client.js';
import type { BackupKind } from '../db/enums.js';
import { backups, servers, type Backup, type Server } from '../db/schema.js';
import type { EventBus } from '../events/bus.js';
import { AppError } from '../http/errors.js';
import { assertFreeSpace, freeBytes, WORLD_COMPRESSION_ESTIMATE, type FreeSpaceReader } from '../lib/disk.js';
import { renameWithRetry } from '../lib/fs-retry.js';
import type { KeyedLock } from '../lib/keyed-lock.js';
import type { Leftovers } from '../lib/leftovers.js';
import { silentLogger, type Logger } from '../lib/logger.js';
import { readLimited } from '../lib/read-limited.js';
import { removeFromServer, takeServerFile } from '../lib/server-files.js';
import { rethrowFsError } from '../mods/fs-errors.js';
import type { ProcessManager } from '../process/manager.js';
import { stripControlChars } from '../servers/schemas.js';
import { MAX_EVERY_DAYS, MAX_TIMES_PER_DAY, TIME_OF_DAY, isTimeZone, localDay, nextSlot, normalizeTimes, parseCalendar, systemTimeZone, type BackupCalendar } from './calendar.js';
import { DEFAULT_SAVE_TIMINGS, SaveSession, type SaveTimings } from './save.js';
import { DEFAULT_LEVEL, MANIFEST_NAME, assertLayoutInside, collectLayout, hasLayoutData, minecraftLayout, newestChange, snapshotSmallFiles, type BackupLayout, type Collected } from './world.js';

export const BACKUP_SCHEDULE_MODES = ['off', 'hours', 'times'] as const;
export type BackupScheduleMode = (typeof BACKUP_SCHEDULE_MODES)[number];

export const BackupScheduleSchema = z
  .object({
    // off; every n hours; at set times of day (every day or every n days)
    mode: z.enum(BACKUP_SCHEDULE_MODES),
    intervalHours: z.number().int().min(1).max(24 * 30).nullable(),
    times: z.array(z.string().regex(TIME_OF_DAY, 'Times must look like 03:00.')).min(1).max(MAX_TIMES_PER_DAY),
    everyDays: z.number().int().min(1).max(MAX_EVERY_DAYS),
    timeZone: z.string().max(64).refine(isTimeZone, 'Unknown time zone.'),
    keepLast: z.number().int().min(1).max(100),
    includeConfig: z.boolean(),
  })
  .partial()
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'No setting was provided.' });

export type BackupScheduleInput = z.infer<typeof BackupScheduleSchema>;

export const BACKUP_NOTE_MAX = 200;

const BackupNoteSchema = z
  .string()
  .max(2000)
  .transform((value) => {
    const clean = stripControlChars(value).trim();
    return clean === '' ? null : clean;
  })
  .refine((value) => value === null || value.length <= BACKUP_NOTE_MAX, {
    message: `The note must be at most ${BACKUP_NOTE_MAX} characters long.`,
  });

// restart: a running server of a game without a save command may be stopped for the backup and started again
export const CreateBackupSchema = z
  .object({
    includeConfig: z.boolean().optional(),
    restart: z.boolean().optional(),
    note: BackupNoteSchema.nullable().optional(),
  })
  .strict();

export const UpdateBackupNoteSchema = z
  .object({
    note: BackupNoteSchema.nullable(),
  })
  .strict();

const ManifestSchema = z.object({
  format: z.literal(1),
  levelName: z.string().min(1),
  worlds: z.array(z.string().min(1)).max(10),
  configItems: z.array(z.string().min(1)).max(100),
  // the game the backup belongs to; missing in backups made before 0.8
  game: z.string().max(40).optional(),
});
type Manifest = z.infer<typeof ManifestSchema>;

const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;
const SAFE_ARCHIVE = /^[A-Za-z0-9._-]{1,200}\.tar\.gz$/;
const MIB = 1024 * 1024;
const MAX_MANIFEST_BYTES = MIB;
const MAX_ENTRIES = 5_000_000;
// a backup from the target has no known unpacked size; the restore checks the free space against the measured one
const MAX_FETCHED_BYTES = 4 * 1024 ** 4;
// the copy of a running world that is compressed after save-on; removed after the backup and at the next start
const STAGE_PREFIX = '.backup-stage-';
// how much its files may grow between the look at the free space and the copy
const STAGE_GROWTH = 64 * 1024 * 1024;
const COMPRESSION_ESTIMATE = WORLD_COMPRESSION_ESTIMATE;
// Minecraft region files are already compressed, so gzip level 1 is much faster with little size difference
const MINECRAFT_GZIP_LEVEL = 1;
const KEEP_FAILED_AUTO = 5;
const BUSY_STATES: ReadonlySet<string> = new Set(['preparing', 'starting', 'stopping']);
// how often a backup through the game's save command is tried when the game writes its files during the copy
const SAVE_ATTEMPTS = 3;
// a scheduled backup that needs a restart waits this long at most while players are online
export const RESTART_POSTPONE_MAX_MS = 3 * 3_600_000;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function whileRunningOf(layout: Pick<BackupLayout, 'live' | 'saveCommand'>): BackupWhileRunning {
  if (layout.live) return 'pause';
  return layout.saveCommand === undefined ? 'restart' : 'save';
}

const needsStop = (): AppError =>
  new AppError(409, 'BACKUP_NEEDS_STOP', 'This game has no save command: the server has to restart for a backup. Stop it first, or allow the short restart.');

// the game rewrote or replaced a file while it was copied
function changedDuringCopy(error: unknown): boolean {
  if (error instanceof AppError) return error.code === 'ARCHIVE_SOURCE_CHANGED';
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

export interface BackupServiceOptions {
  db: Db;
  serversDir: string;
  backupsDir: string;
  lock: KeyedLock;
  bus: EventBus;
  manager: ProcessManager;
  // deletes what an interrupted run left behind, after the start
  leftovers: Leftovers;
  logger?: Logger;
  freeSpace?: FreeSpaceReader;
  saveTimings?: SaveTimings;
  // the folders a backup of a server holds, per game; Minecraft when absent (tests)
  layoutOf?: (server: Server, serverDir: string) => Promise<BackupLayout>;
  // a backup was written: copies to the backup target start from here
  onArchived?: (row: Backup) => Promise<void>;
}

export interface RestoreResult {
  backup: BackupDto;
  safety: BackupDto | null;
  warnings: string[];
  warningRefs: Array<MessageRef | null>;
}

export type BackupDisposal = 'delete' | 'keep';

// What a backup says it contains, checked against what it really contains and what this server may take
function checkManifest(raw: Buffer | null, entries: readonly string[], layout: BackupLayout): Manifest {
  let manifest: Manifest;
  try {
    manifest = ManifestSchema.parse(JSON.parse(raw?.toString('utf8') ?? ''));
  } catch {
    throw new AppError(422, 'BACKUP_INVALID', 'The backup does not contain a valid description (worldfoundry-backup.json) and cannot be restored.');
  }
  const level = layout.validateLevel(manifest.levelName);
  const allowedWorlds = new Set(layout.worlds(level));
  const allowedConfig = new Set([...layout.configFiles, ...layout.configDirs]);
  const declared = new Set([...manifest.worlds, ...manifest.configItems]);
  const valid =
    manifest.worlds.every((name) => allowedWorlds.has(name)) &&
    manifest.configItems.every((name) => allowedConfig.has(name)) &&
    entries.every((name) => declared.has(name));
  if (!valid) throw new AppError(422, 'BACKUP_INVALID', 'The backup contains unexpected files and is not restored for security reasons.');
  return manifest;
}

const notFound = (): AppError => new AppError(404, 'BACKUP_NOT_FOUND', 'The backup was not found.');
const serverNotFound = (): AppError => new AppError(404, 'SERVER_NOT_FOUND', 'The server was not found.');

function parseWorlds(raw: string): string[] {
  try {
    const parsed = z.array(z.string()).safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

export const toBackupDto = (row: Backup): BackupDto => {
  const { noteRef, errorRef, ...rest } = row;
  return { ...rest, worlds: parseWorlds(row.worlds), noteRef: parseRef(noteRef), errorRef: parseRef(errorRef) };
};

const failedPatch = (failure: Msg, finishedAt: Date): Partial<Backup> => ({
  status: 'failed',
  error: failure.text,
  errorRef: serializeRef(failure.ref),
  finishedAt,
});

const stamp = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, 'Z').replaceAll(':', '-');

export class BackupService {
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly restoring = new Set<string>();
  // servers whose scheduled backup waits for the players to leave (announced once)
  private readonly postponed = new Set<string>();
  private readonly logger: Logger;
  private readonly freeSpace: FreeSpaceReader;
  private readonly timings: SaveTimings;
  private readonly abort = new AbortController();

  constructor(private readonly options: BackupServiceOptions) {
    this.logger = options.logger ?? silentLogger;
    this.freeSpace = options.freeSpace ?? freeBytes;
    this.timings = options.saveTimings ?? DEFAULT_SAVE_TIMINGS;
  }

  // ---- paths -------------------------------------------------------------------------------

  private serverDir(serverId: string): string {
    return path.join(this.options.serversDir, serverId);
  }

  // folder holding all backup archives (the import checks its free space for the safety backup)
  get directory(): string {
    return this.options.backupsDir;
  }

  private archiveDir(serverId: string): string {
    if (!SAFE_ID.test(serverId)) throw new AppError(400, 'VALIDATION_ERROR', 'The server ID is invalid.');
    return path.join(this.options.backupsDir, serverId);
  }

  // the only way to a backup file: names from the database are checked again before they touch the disk
  private async archiveFile(row: Pick<Backup, 'serverId' | 'fileName'>): Promise<string> {
    if (!SAFE_ARCHIVE.test(row.fileName)) throw new AppError(409, 'BACKUP_PATH_UNSAFE', 'The file name of the backup is invalid.');
    const dir = this.archiveDir(row.serverId);
    const file = path.join(dir, row.fileName);
    if (path.dirname(file) !== dir) throw new AppError(409, 'BACKUP_PATH_UNSAFE', 'The file name of the backup is invalid.');
    return file;
  }

  // ---- queries -----------------------------------------------------------------------------

  // what a backup of the server holds, without a look at the files
  private async describedLayout(server: Server): Promise<BackupLayout> {
    const dir = this.serverDir(server.id);
    const layout = await (this.options.layoutOf === undefined ? minecraftLayout(dir) : this.options.layoutOf(server, dir));
    return { ...layout, linkRoot: layout.linkRoot ?? dir };
  }

  // the same for reading or replacing these files: refused when the folder leads out of the server
  private async layoutOf(server: Server): Promise<BackupLayout> {
    const layout = await this.describedLayout(server);
    await assertLayoutInside(layout, this.serverDir(server.id));
    return layout;
  }

  private async serverRow(serverId: string): Promise<Server> {
    const row = (await this.options.db.select().from(servers).where(eq(servers.id, serverId)))[0];
    if (row === undefined) throw serverNotFound();
    return row;
  }

  private async backupRow(serverId: string, backupId: string): Promise<Backup> {
    const row = (await this.options.db.select().from(backups).where(and(eq(backups.id, backupId), eq(backups.serverId, serverId))))[0];
    if (row === undefined) throw notFound();
    return row;
  }

  private async lastAutomatic(serverId: string): Promise<number> {
    const last = (
      await this.options.db
        .select({ createdAt: backups.createdAt })
        .from(backups)
        .where(and(eq(backups.serverId, serverId), eq(backups.kind, 'auto')))
        .orderBy(desc(backups.createdAt))
        .limit(1)
    )[0];
    return last?.createdAt.getTime() ?? 0;
  }

  private hasSchedule(server: Server): boolean {
    return server.backupIntervalHours !== null || parseCalendar(server.backupCalendar) !== null;
  }

  // when the next automatic backup is due (may lie in the past: then the scheduler starts it within a minute)
  private dueAt(server: Server, lastAuto: number, now: number): number | null {
    // counted from the newer of the last automatic backup and the moment the schedule was set; never more than 40 days back
    const anchor = Math.max(lastAuto, server.backupScheduleSince?.getTime() ?? 0, now - 40 * 86_400_000);
    const calendar = parseCalendar(server.backupCalendar);
    if (calendar !== null) return nextSlot(calendar, anchor);
    if (server.backupIntervalHours !== null) return anchor + server.backupIntervalHours * 3_600_000;
    return null;
  }

  async schedule(server: Server, now = Date.now()): Promise<BackupSchedule> {
    const calendar = parseCalendar(server.backupCalendar);
    const mode: BackupScheduleMode = calendar !== null ? 'times' : server.backupIntervalHours !== null ? 'hours' : 'off';
    const due = mode === 'off' ? null : this.dueAt(server, await this.lastAutomatic(server.id), now);
    return {
      mode,
      intervalHours: server.backupIntervalHours,
      times: calendar?.times ?? [],
      everyDays: calendar?.everyDays ?? 1,
      timeZone: calendar?.timeZone ?? systemTimeZone(),
      keepLast: server.backupKeepLast,
      includeConfig: server.backupIncludeConfig,
      nextRunAt: due === null ? null : new Date(due).toISOString(),
    };
  }

  async list(serverId: string): Promise<BackupListResponse> {
    const server = await this.serverRow(serverId);
    const rows = await this.options.db.select().from(backups).where(eq(backups.serverId, serverId)).orderBy(desc(backups.createdAt));
    return {
      backups: rows.map(toBackupDto),
      schedule: await this.schedule(server),
      totalBytes: rows.reduce((sum, row) => sum + row.sizeBytes, 0),
      freeBytes: await this.freeSpace(this.options.backupsDir),
      running: this.jobs.has(serverId),
      // a damaged layout (an invalid level-name) must not hide the list; the start of a backup reports it. "restart"
      // is the careful guess: the interface asks first, and the backend decides by the real layout anyway.
      whileRunning: await this.describedLayout(server).then(whileRunningOf, (): BackupWhileRunning => (server.game === 'minecraft' ? 'pause' : 'restart')),
    };
  }

  async summary(serverId: string): Promise<{ count: number; sizeBytes: number }> {
    const rows = await this.options.db.select().from(backups).where(eq(backups.serverId, serverId));
    return { count: rows.length, sizeBytes: rows.reduce((sum, row) => sum + row.sizeBytes, 0) };
  }

  isBusy(serverId: string): boolean {
    return this.jobs.has(serverId) || this.restoring.has(serverId);
  }

  async idle(): Promise<void> {
    while (this.jobs.size > 0) await Promise.allSettled([...this.jobs.values()]);
  }

  async shutdown(timeoutMs = 15_000): Promise<void> {
    this.abort.abort();
    await Promise.race([this.idle(), new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref())]);
  }

  // a lookup for the download route: validated row and absolute file
  async locate(serverId: string, backupId: string): Promise<{ row: Backup; file: string; size: number }> {
    const row = await this.backupRow(serverId, backupId);
    if (row.status !== 'ok') throw new AppError(409, 'BACKUP_NOT_READY', 'This backup is not finished and cannot be downloaded.');
    const file = await this.archiveFile(row);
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

  // Validates, records the backup as "running" and returns at once; the archive is written in the background.
  // `restart`: a running server of a game without a save command may be stopped for the backup and started again.
  async start(
    serverId: string,
    kind: Exclude<BackupKind, 'safety'>,
    includeConfig?: boolean,
    options: { restart?: boolean; note?: string | null } = {},
  ): Promise<BackupDto> {
    if (this.abort.signal.aborted) throw new AppError(503, 'SHUTTING_DOWN', 'The application is shutting down.');
    if (this.jobs.has(serverId)) throw new AppError(409, 'BACKUP_IN_PROGRESS', 'A backup is already running for this server.');
    this.options.lock.assertFree(serverId);
    let release: () => void = () => undefined;
    const reservation = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.jobs.set(serverId, reservation);
    let queued = false;
    try {
      const server = await this.serverRow(serverId);
      if (BUSY_STATES.has(this.options.manager.status(serverId).state)) {
        throw new AppError(409, 'BACKUP_SERVER_BUSY', 'The server is starting or stopping. Please wait until it is running or stopped.');
      }
      const layout = await this.layoutOf(server);
      const withConfig = (includeConfig ?? server.backupIncludeConfig) && layout.configFiles.length + layout.configDirs.length > 0;
      const level = layout.levelName;
      const restart = whileRunningOf(layout) === 'restart' && this.options.manager.isRunning(serverId);
      if (restart && options.restart !== true) throw needsStop();
      // a server that is stopped for the backup may write its world only while stopping; process() checks again then
      if (!restart && !(await hasLayoutData(layout, level, withConfig))) {
        throw new AppError(
          409,
          'BACKUP_NOTHING_TO_SAVE',
          `There is no world data to back up yet (folder "${level}" is missing). The server must have been started once.`,
        );
      }
      const row = await this.insertRow(server, kind, withConfig, options.note ?? null);
      const run = (): Promise<unknown> => this.options.lock.run(serverId, () => this.process(row));
      const job: Promise<void> = (restart ? this.withRestart(row, run) : run())
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          if (this.jobs.get(serverId) === job) this.jobs.delete(serverId);
          release();
        });
      this.jobs.set(serverId, job);
      queued = true;
      return toBackupDto(row);
    } finally {
      if (!queued) {
        this.jobs.delete(serverId);
        release();
      }
    }
  }

  // runs one backup to completion (scheduler)
  async startAndWait(serverId: string, kind: Exclude<BackupKind, 'safety'>, options: { restart?: boolean } = {}): Promise<BackupDto> {
    const dto = await this.start(serverId, kind, undefined, options);
    await this.jobs.get(serverId);
    return toBackupDto(await this.backupRow(serverId, dto.id));
  }

  // A safety copy of the current world for another operation that is about to replace it (world import, a change
  // of the Minecraft version). The caller holds the server's lock; null means there was nothing to save. Throws when
  // the copy cannot be made.
  async safetyBackupLocked(serverId: string, note: Msg, includeConfig = false): Promise<BackupDto | null> {
    if (this.jobs.has(serverId)) throw new AppError(409, 'BACKUP_IN_PROGRESS', 'A backup is currently running for this server.');
    const server = await this.serverRow(serverId);
    const layout = await this.layoutOf(server);
    const current = await collectLayout(layout, layout.levelName, false);
    if (current.worlds.length === 0) return null;
    return toBackupDto(await this.process(await this.insertRow(server, 'safety', includeConfig, note)));
  }

  private async insertRow(server: Server, kind: BackupKind, includeConfig: boolean, note: Text | null, levelName?: string): Promise<Backup> {
    const level = levelName ?? (await this.describedLayout(server)).levelName;
    const now = new Date();
    const id = randomUUID();
    const row: Backup = {
      id,
      serverId: server.id,
      kind,
      status: 'running',
      fileName: `${stamp(now)}-${kind}-${id.slice(0, 8)}.tar.gz`,
      sizeBytes: 0,
      rawBytes: 0,
      includesConfig: includeConfig,
      levelName: level,
      worlds: '[]',
      note: note === null ? null : textOf(note),
      noteRef: note === null ? null : serializeRef(refOf(note)),
      error: null,
      errorRef: null,
      createdAt: now,
      finishedAt: null,
      offsiteState: null,
      offsiteError: null,
      offsiteAt: null,
    };
    this.archiveDir(server.id);
    await this.options.db.transaction((tx) => tx.insert(backups).values(row));
    this.options.bus.emit({ type: 'backup.changed', serverId: server.id, backupId: id, kind, status: 'running', error: null, errorRef: null });
    return row;
  }

  private async settleRow(row: Backup, patch: Partial<Backup>): Promise<Backup> {
    const next = { ...row, ...patch };
    await this.options.db.transaction((tx) => tx.update(backups).set(patch).where(eq(backups.id, row.id)));
    this.options.bus.emit({ type: 'backup.changed', serverId: row.serverId, backupId: row.id, kind: row.kind, status: next.status, error: next.error, errorRef: parseRef(next.errorRef) });
    return next;
  }

  private checkpoint(serverId: string, live: boolean): () => void {
    return () => {
      if (this.abort.signal.aborted) throw new AppError(503, 'SHUTTING_DOWN', 'The backup was cancelled because the application is shutting down.');
      if (live && this.options.manager.status(serverId).state !== 'online') {
        throw new AppError(409, 'BACKUP_INTERRUPTED', 'The server was stopped during the backup. The incomplete backup was discarded.');
      }
    };
  }

  // Writes the archive for a row that is already recorded. Never leaves a half-written file behind and always
  // sends save-on again after a save-off, whatever happened in between.
  private async process(row: Backup, source?: BackupLayout): Promise<Backup> {
    const { manager } = this.options;
    const server = await this.serverRow(row.serverId);
    const layout = source ?? (await this.describedLayout(server));
    const gzipLevel = server.game === 'minecraft' ? MINECRAFT_GZIP_LEVEL : undefined;
    const dir = this.archiveDir(row.serverId);
    const final = path.join(dir, row.fileName);
    const part = `${final}.part`;
    let session: SaveSession | null = null;
    manager.announce(row.serverId, msg(row.kind === 'safety' ? 'BACKUP_ANNOUNCE_SAFETY' : 'BACKUP_ANNOUNCE'));
    try {
      if (source === undefined) await assertLayoutInside(layout, this.serverDir(row.serverId));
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
      await assertFreeSpace(this.freeSpace, dir, Math.ceil(collected.rawBytes * COMPRESSION_ESTIMATE) + 64 * MIB, 'backup');

      let saveOnConfirmed = true;
      let staged: string | null = null;
      if (live && mode === 'pause') session = new SaveSession(manager, row.serverId, this.timings);
      try {
        try {
          if (session !== null) {
            await session.freeze();
            // chunks may have been created while the server flushed, so the list is built after the flush
            collected = await snapshotSmallFiles(await collectLayout(layout, row.levelName, row.includesConfig), undefined, undefined, (file) =>
              this.logger.warn({ serverId: row.serverId, file }, 'A file of the world became a link to outside of the server folder or no regular file; it is not part of the backup'),
            );
            // Saving stays paused only while the files are copied aside (a clone on file systems that can, else a
            // plain copy); the slow compression runs after save-on. Without room for the copy, it is compressed now.
            const stage = await this.stage(row, collected);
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
        done = await this.settleRow(row, {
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
      if (!saveOnConfirmed) this.logger.warn({ serverId: row.serverId }, 'save-on was not confirmed');
      manager.announce(row.serverId, msg('BACKUP_FINISHED'));
      await this.options.onArchived?.(done).catch((error: unknown) => this.logger.warn({ err: error, serverId: row.serverId }, 'The copy of the backup could not be queued'));
      return done;
    } catch (error) {
      await rm(part, { force: true }).catch(() => undefined);
      const failure = errorMsg(error, msg('BACKUP_UNEXPECTED'));
      if (!(error instanceof AppError)) this.logger.error({ err: error, serverId: row.serverId }, 'Backup failed');
      else this.logger.warn({ serverId: row.serverId, code: error.code }, `Backup failed: ${failure.text}`);
      manager.announce(row.serverId, msg('BACKUP_FAILED_REASON', { reason: failure }));
      await this.settleRow(row, failedPatch(failure, new Date())).catch((settleError: unknown) =>
        this.logger.error({ err: settleError, serverId: row.serverId }, 'The failure status of the backup could not be saved'),
      );
      throw error;
    } finally {
      session?.close();
    }
  }

  // Copies every file that is still read from disk into a folder beside the servers: on the same file system, so a clone
  // is possible, but not in the folder of the server. It is running, and could lead the copy elsewhere with a link.
  // null: not enough free space for the copy and the archive together.
  private async stage(row: Backup, collected: Collected): Promise<{ dir: string; collected: Collected } | null> {
    let onDisk = 0;
    for (const source of collected.sources) if (source.kind === 'file') onDisk += source.size;
    if (onDisk === 0) return null;
    const free = await this.freeSpace(this.options.serversDir);
    const archive = Math.ceil(collected.rawBytes * COMPRESSION_ESTIMATE) + 64 * MIB;
    if (free !== null && free < onDisk + archive + STAGE_GROWTH) return null;
    const dir = path.join(this.options.serversDir, `${STAGE_PREFIX}${row.id}`);
    const checkpoint = this.checkpoint(row.serverId, true);
    let left = onDisk + STAGE_GROWTH;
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
        sources.push({ kind: 'file', name: source.name, file: target, size, mtimeMs: source.mtimeMs, mode: source.mode });
      }
      return { dir, collected: { ...collected, sources } };
    } catch (error) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async writeArchive(row: Backup, collected: Collected, part: string, live: boolean, gzipLevel?: number): Promise<void> {
    const manifest: Manifest & { createdAt: string; kind: BackupKind; serverId: string } = {
      format: 1,
      levelName: row.levelName,
      worlds: collected.worlds,
      configItems: collected.configItems,
      createdAt: row.createdAt.toISOString(),
      kind: row.kind,
      serverId: row.serverId,
      game: (await this.serverRow(row.serverId)).game,
    };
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
      this.logger.info({ serverId: row.serverId, attempt }, 'Save files changed during the backup; saving and copying again');
    }
  }

  private async saveAndSettle(serverId: string, layout: BackupLayout, changeOf: () => Promise<number>): Promise<void> {
    const { manager } = this.options;
    const quietMs = this.timings.quietMs ?? 5_000;
    const pollMs = this.timings.pollMs ?? 1_000;
    const deadline = Date.now() + (this.timings.quietMaxMs ?? 180_000);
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

  // A running game without a save command: stop it, back up, start it again, even when the backup failed.
  private async withRestart(row: Backup, run: () => Promise<unknown>): Promise<unknown> {
    const { manager } = this.options;
    const serverId = row.serverId;
    manager.announce(serverId, msg('BACKUP_RESTART_STOPPING'));
    try {
      await manager.stop(serverId);
    } catch {
      // it stopped on its own in the meantime
    }
    const deadline = Date.now() + (this.timings.stopWaitMs ?? 3_900_000);
    while (manager.isRunning(serverId) && Date.now() < deadline && !this.abort.signal.aborted) await delay(Math.min(250, this.timings.pollMs ?? 250));
    try {
      return await run();
    } finally {
      if (!this.abort.signal.aborted && !manager.isRunning(serverId)) {
        manager.announce(serverId, msg('BACKUP_RESTART_STARTING'));
        await manager.start(serverId).catch((error: unknown) => {
          const reason = errorMsg(error, msg('UNEXPECTED_ERROR'));
          this.logger.error({ err: error, serverId }, 'The server could not be started again after the backup');
          manager.announce(serverId, msg('BACKUP_RESTART_FAILED', { reason }));
        });
      }
    }
  }

  // A world prepared in `folder`, laid out like a backup of this server, becomes a finished manual backup. The world
  // import of games other than Minecraft goes through it, so the import is restored like any backup (with the safety
  // copy of the current world) and stays available under Backups.
  async storeFolder(serverId: string, folder: string, note: Msg): Promise<BackupDto> {
    this.assertStopped(serverId);
    if (this.jobs.has(serverId)) throw new AppError(409, 'BACKUP_IN_PROGRESS', 'A backup is currently running for this server.');
    return this.options.lock.run(serverId, async () => {
      this.assertStopped(serverId);
      const server = await this.serverRow(serverId);
      const layout = await this.layoutOf(server);
      const row = await this.insertRow(server, 'manual', true, note);
      try {
        return toBackupDto(await this.process(row, { ...layout, root: folder, linkRoot: folder }));
      } catch (error) {
        // an import that could not be stored leaves no failed backup behind
        await this.deleteRow(row).catch(() => undefined);
        throw error;
      }
    });
  }

  // ---- retention ---------------------------------------------------------------------------

  // only automatic backups are ever pruned here; manual and safety backups stay until the user deletes them
  async pruneAutomatic(serverId: string): Promise<number> {
    const server = await this.serverRow(serverId);
    const rows = await this.options.db
      .select()
      .from(backups)
      .where(and(eq(backups.serverId, serverId), eq(backups.kind, 'auto')))
      .orderBy(desc(backups.createdAt));
    const good = rows.filter((row) => row.status === 'ok');
    const failed = rows.filter((row) => row.status === 'failed');
    const doomed = [...good.slice(server.backupKeepLast), ...failed.slice(KEEP_FAILED_AUTO)];
    for (const row of doomed) await this.deleteRow(row);
    return doomed.length;
  }

  private async deleteRow(row: Backup): Promise<void> {
    try {
      await rm(await this.archiveFile(row), { force: true });
    } catch (error) {
      rethrowFsError(error, row.fileName);
    }
    await this.options.db.transaction((tx) => tx.delete(backups).where(eq(backups.id, row.id)));
    this.options.bus.emit({ type: 'backup.changed', serverId: row.serverId, backupId: row.id, kind: row.kind, status: 'deleted', error: null, errorRef: null });
  }

  remove(serverId: string, backupId: string): Promise<void> {
    return this.options.lock.run(serverId, async () => {
      const row = await this.backupRow(serverId, backupId);
      if (row.status === 'running') throw new AppError(409, 'BACKUP_IN_PROGRESS', 'This backup is currently being created and cannot be deleted.');
      await this.deleteRow(row);
    });
  }

  // Replaces or clears the note of an existing backup. Clearing noteRef ensures a user's note
  // (or removing it) cleanly overrides any generated message reference on automatic or safety backups.
  async updateNote(serverId: string, backupId: string, note: string | null): Promise<BackupDto> {
    await this.backupRow(serverId, backupId);
    await this.options.db.transaction((tx) =>
      tx.update(backups).set({ note, noteRef: null }).where(and(eq(backups.id, backupId), eq(backups.serverId, serverId))),
    );
    const fresh = await this.backupRow(serverId, backupId);
    this.options.bus.emit({
      type: 'backup.changed',
      serverId: fresh.serverId,
      backupId: fresh.id,
      kind: fresh.kind,
      status: 'updated',
      error: null,
      errorRef: null,
    });
    return toBackupDto(fresh);
  }

  // ---- schedule ----------------------------------------------------------------------------

  async setSchedule(serverId: string, input: BackupScheduleInput, now = Date.now()): Promise<BackupSchedule> {
    const server = await this.serverRow(serverId);
    const current = parseCalendar(server.backupCalendar);
    const currentMode: BackupScheduleMode = current !== null ? 'times' : server.backupIntervalHours !== null ? 'hours' : 'off';
    // without an explicit mode the fields say which one is meant (older clients only send intervalHours)
    const mode: BackupScheduleMode =
      input.mode ??
      (input.intervalHours !== undefined
        ? input.intervalHours === null
          ? 'off'
          : 'hours'
        : input.times !== undefined || input.everyDays !== undefined
          ? 'times'
          : currentMode);

    let intervalHours: number | null = null;
    let calendar: BackupCalendar | null = null;
    if (mode === 'hours') {
      intervalHours = input.intervalHours ?? server.backupIntervalHours;
      if (intervalHours === null) throw new AppError(422, 'VALIDATION_ERROR', 'Please choose how many hours lie between two backups.');
    } else if (mode === 'times') {
      const times = input.times ?? current?.times;
      if (times === undefined) throw new AppError(422, 'VALIDATION_ERROR', 'Please enter at least one time of day.');
      const timeZone = input.timeZone ?? current?.timeZone ?? systemTimeZone();
      const next = { times: normalizeTimes(times), everyDays: input.everyDays ?? current?.everyDays ?? 1, timeZone };
      const same =
        current !== null && current.everyDays === next.everyDays && current.timeZone === next.timeZone && current.times.join(',') === next.times.join(',');
      // a changed calendar starts its cycle today; an unchanged one keeps its day so "every 3 days" does not move
      calendar = same ? current : { ...next, anchorDay: localDay(now, timeZone) };
    }
    const scheduleChanged = mode !== currentMode || intervalHours !== server.backupIntervalHours || JSON.stringify(calendar) !== JSON.stringify(current);
    const keepLowered = input.keepLast !== undefined && input.keepLast < server.backupKeepLast;

    await this.options.db.transaction((tx) =>
      tx
        .update(servers)
        .set({
          backupIntervalHours: intervalHours,
          backupCalendar: calendar === null ? null : JSON.stringify(calendar),
          ...(input.keepLast === undefined ? {} : { backupKeepLast: input.keepLast }),
          ...(input.includeConfig === undefined ? {} : { backupIncludeConfig: input.includeConfig }),
          // the schedule counts from the moment it was set
          ...(scheduleChanged ? { backupScheduleSince: new Date(now) } : {}),
          updatedAt: new Date(),
        })
        .where(eq(servers.id, serverId)),
    );
    // fewer copies to keep: the oldest automatic backups go at once, not only after the next backup
    if (keepLowered) await this.options.lock.run(serverId, () => this.pruneAutomatic(serverId));
    this.options.bus.emit({ type: 'server.changed', serverId, reason: 'updated' });
    return this.schedule(await this.serverRow(serverId), now);
  }

  // Before an automatic backup: when the disk has no room for one more archive, the oldest automatic backups that
  // would be pruned afterwards anyway (everything beyond keepLast - 1) are deleted first. With "keep 1" this replaces
  // the old backup instead of failing for lack of space. Manual and safety backups are never touched.
  private async makeRoomForAutomatic(server: Server): Promise<number> {
    const layout = await this.layoutOf(server);
    const collected = await collectLayout(layout, layout.levelName, server.backupIncludeConfig);
    const needed = Math.ceil(collected.rawBytes * COMPRESSION_ESTIMATE) + 64 * MIB;
    const dir = this.archiveDir(server.id);
    await mkdir(dir, { recursive: true });
    const free = await this.freeSpace(dir);
    // unknown free space: nothing is deleted, the backup itself checks again
    if (free === null || free >= needed) return 0;
    const rows = await this.options.db
      .select()
      .from(backups)
      .where(and(eq(backups.serverId, server.id), eq(backups.kind, 'auto'), eq(backups.status, 'ok')))
      .orderBy(desc(backups.createdAt));
    const removable = rows.slice(Math.max(0, server.backupKeepLast - 1)).reverse();
    let removed = 0;
    for (const row of removable) {
      await this.deleteRow(row);
      removed++;
      this.logger.info({ serverId: server.id, backupId: row.id }, 'Deleted the oldest automatic backup to make room for the next one');
      if (((await this.freeSpace(dir)) ?? 0) >= needed) break;
    }
    return removed;
  }

  // One pass of the scheduler: starts every backup that is due, one after the other
  async runDue(now = Date.now()): Promise<number> {
    const rows = await this.options.db
      .select()
      .from(servers)
      .where(and(eq(servers.installState, 'installed'), or(isNotNull(servers.backupIntervalHours), isNotNull(servers.backupCalendar))));
    let started = 0;
    for (const server of rows) {
      if (this.abort.signal.aborted) break;
      // a server whose world is being reset has its turn in a later pass
      if (this.jobs.has(server.id) || this.options.lock.isClaimed(server.id) || !this.hasSchedule(server)) continue;
      const due = this.dueAt(server, await this.lastAutomatic(server.id), now);
      if (due === null || now < due) continue;
      const status = this.options.manager.status(server.id);
      const state = status.state;
      if (BUSY_STATES.has(state)) continue;
      try {
        if (state !== 'online' && !(await this.changedSinceLastBackup(server))) {
          if (this.options.lock.isClaimed(server.id)) continue;
          await this.options.db.transaction((tx) => tx.update(servers).set({ backupScheduleSince: new Date(now) }).where(eq(servers.id, server.id)));
          continue;
        }
        // a backup that restarts the server waits while players are online, but not longer than RESTART_POSTPONE_MAX_MS
        if (state === 'online' && whileRunningOf(await this.layoutOf(server)) === 'restart') {
          const playing = status.players.length > 0 || (status.playerCount ?? 0) > 0;
          if (playing && now - due < RESTART_POSTPONE_MAX_MS) {
            if (!this.postponed.has(server.id)) this.options.manager.announce(server.id, msg('BACKUP_POSTPONED_PLAYERS'));
            this.postponed.add(server.id);
            continue;
          }
        }
        this.postponed.delete(server.id);
        if (this.options.lock.isClaimed(server.id)) continue;
        await this.options.lock.run(server.id, () => this.makeRoomForAutomatic(server));
        await this.startAndWait(server.id, 'auto', { restart: true });
        started++;
        await this.options.lock.run(server.id, () => this.pruneAutomatic(server.id));
      } catch (error) {
        // a reset or another task that holds the server (a world import) began in between: the backup stays due
        if (error instanceof AppError && (error.code === 'WORLD_RESET_IN_PROGRESS' || error.code === 'SERVER_BUSY')) continue;
        // already recorded and announced by process(); a failure before that (nothing to save yet) is only logged
        this.logger.warn({ serverId: server.id, err: error }, 'Scheduled backup was not run');
        // unlike a world that does not exist yet, this does not pass by itself: the list of backups has to show it
        if (error instanceof AppError && error.code === 'SERVER_FILE_OUTSIDE') await this.recordRefusal(server, error).catch(() => undefined);
        await this.options.db
          .transaction((tx) => tx.update(servers).set({ backupScheduleSince: new Date(now) }).where(eq(servers.id, server.id)))
          .catch(() => undefined);
      }
    }
    return started;
  }

  private async recordRefusal(server: Server, error: AppError): Promise<void> {
    const failure = errorMsg(error, msg('BACKUP_UNEXPECTED'));
    this.options.manager.announce(server.id, msg('BACKUP_FAILED_REASON', { reason: failure }));
    // the refused file can be the very one that names the world (server.properties)
    const level = await this.describedLayout(server).then(
      (layout) => layout.levelName,
      () => DEFAULT_LEVEL,
    );
    await this.settleRow(await this.insertRow(server, 'auto', server.backupIncludeConfig, null, level), failedPatch(failure, new Date()));
  }

  private async changedSinceLastBackup(server: Server): Promise<boolean> {
    const last = (
      await this.options.db
        .select({ createdAt: backups.createdAt })
        .from(backups)
        .where(and(eq(backups.serverId, server.id), eq(backups.status, 'ok')))
        .orderBy(desc(backups.createdAt))
        .limit(1)
    )[0];
    if (last === undefined) return true;
    const layout = await this.layoutOf(server).catch(() => null);
    if (layout === null) return true;
    return (await newestChange(layout.root, layout.levelName, layout.worlds)) > last.createdAt.getTime();
  }

  // ---- boot and removal --------------------------------------------------------------------

  // Backups that were running when the application ended are marked failed and their partial files removed. Whole folders are
  // only collected here and deleted after the start.
  async recoverInterrupted(): Promise<number> {
    const stuck = await this.options.db.select().from(backups).where(eq(backups.status, 'running'));
    for (const row of stuck) {
      await this.settleRow(row, failedPatch(msg('BACKUP_INTERRUPTED_SHUTDOWN'), new Date()));
    }
    for (const name of await readdir(this.options.backupsDir).catch(() => [])) {
      const dir = path.join(this.options.backupsDir, name);
      // working folders of the backup target
      if (name.startsWith('.index-')) {
        this.options.leftovers.add(this.options.backupsDir, dir);
        continue;
      }
      for (const file of await readdir(dir).catch(() => [])) {
        if (file.endsWith('.part') || /\.part\..*partial$/.test(file)) await rm(path.join(dir, file), { force: true }).catch(() => undefined);
      }
    }
    for (const entry of await readdir(this.options.serversDir).catch(() => [])) {
      if (entry.startsWith(STAGE_PREFIX)) this.options.leftovers.add(this.options.serversDir, path.join(this.options.serversDir, entry));
    }
    for (const server of await this.options.db.select({ id: servers.id }).from(servers)) {
      const serverDir = this.serverDir(server.id);
      for (const entry of await readdir(serverDir).catch(() => [])) {
        // version 0.13 and older kept the copy of a running world in the server folder
        if (entry.startsWith(STAGE_PREFIX) || entry.startsWith('.restore-new-')) this.options.leftovers.add(serverDir, path.join(serverDir, entry));
        else if (entry.startsWith('.restore-old-')) {
          this.logger.warn({ serverId: server.id, entry }, 'An interrupted restore left behind a folder with the old data. It is not deleted automatically.');
        }
      }
    }
    return stuck.length;
  }

  // What happens to the archives of a deleted server: removed, or kept with a note about whose they were
  async dispose(server: Pick<Server, 'id' | 'name' | 'loader' | 'mcVersion'>, mode: BackupDisposal): Promise<void> {
    const dir = this.archiveDir(server.id);
    try {
      if (mode === 'delete') {
        await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } else if ((await stat(dir).catch(() => null)) !== null) {
        const note = { id: server.id, name: server.name, loader: server.loader, mcVersion: server.mcVersion, removedAt: new Date().toISOString() };
        await writeFile(path.join(dir, 'server.json'), JSON.stringify(note, null, 2), 'utf8');
      }
    } catch (error) {
      this.logger.warn({ err: error, serverId: server.id }, 'The backups of a deleted server could not be processed');
    }
  }

  // ---- restoring ---------------------------------------------------------------------------

  async restore(serverId: string, backupId: string): Promise<RestoreResult> {
    this.assertStopped(serverId);
    await this.serverRow(serverId);
    if (this.isBusy(serverId)) throw new AppError(409, 'BACKUP_IN_PROGRESS', 'A backup is currently running for this server.');
    this.options.lock.assertFree(serverId);
    this.restoring.add(serverId);
    try {
      return await this.restoreLocked(serverId, backupId);
    } finally {
      this.restoring.delete(serverId);
    }
  }

  private restoreLocked(serverId: string, backupId: string): Promise<RestoreResult> {
    return this.options.lock.run(serverId, async () => {
      this.assertStopped(serverId);
      const server = await this.serverRow(serverId);
      const row = await this.backupRow(serverId, backupId);
      if (row.status !== 'ok') throw new AppError(409, 'BACKUP_NOT_READY', 'This backup is not finished and cannot be restored.');
      const archive = await this.archiveFile(row);
      if ((await stat(archive).catch(() => null)) === null) {
        throw new AppError(404, 'BACKUP_FILE_MISSING', 'The backup file is missing from the data folder.');
      }
      const layout = await this.layoutOf(server);
      const serverDir = layout.root;
      await mkdir(serverDir, { recursive: true });
      const staging = path.join(serverDir, `.restore-new-${randomUUID()}`);
      const trash = path.join(serverDir, `.restore-old-${randomUUID()}`);
      const warnings: Msg[] = [];
      let swapped = false;
      this.options.manager.announce(serverId, msg('BACKUP_RESTORING'));
      try {
        await assertFreeSpace(this.freeSpace, serverDir, row.rawBytes + 64 * MIB, 'restore');
        // rawBytes counts file bytes only; backups with many long or non-ASCII paths can exceed the 1 MiB headroom in PAX headers
        await extractTarGz(archive, staging, { maxBytes: row.rawBytes + MIB, maxEntries: MAX_ENTRIES, countMetadata: false, checkpoint: this.checkpoint(serverId, false) });
        const manifest = await this.readManifest(staging, layout);

        // the safety copy of what is about to be replaced; a failure here stops the restore
        const currentLevel = layout.levelName;
        const current = await collectLayout(layout, currentLevel, row.includesConfig);
        let safety: BackupDto | null = null;
        if (current.worlds.length > 0 || current.configItems.length > 0) {
          const safetyRow = await this.insertRow(server, 'safety', row.includesConfig, msg('BACKUP_NOTE_BEFORE_RESTORE', { fileName: row.fileName }));
          safety = toBackupDto(await this.process(safetyRow));
        }

        // unpacking and the safety copy take a while
        await assertLayoutInside(layout, this.serverDir(serverId));
        await this.swap(serverDir, staging, trash, manifest, currentLevel, layout);
        swapped = true;
        const levelNow = await this.layoutOf(server).then((next) => next.levelName, () => manifest.levelName);
        if (levelNow !== manifest.levelName) {
          warnings.push(msg('RESTORE_LEVEL_MISMATCH', { restored: manifest.levelName, current: levelNow }));
        }
        this.options.manager.announce(serverId, msg('BACKUP_RESTORED'));
        return { backup: toBackupDto(row), safety, warnings: warnings.map((w) => w.text), warningRefs: warnings.map((w) => w.ref) };
      } catch (error) {
        this.options.manager.announce(serverId, msg('RESTORE_FAILED_REASON', { reason: errorMsg(error, msg('UNEXPECTED_ERROR')) }));
        throw error;
      } finally {
        await removeFromServer(serverDir, staging).catch(() => undefined);
        // after a failed swap the folder may hold the only copy of the old data, so it is only removed after success
        if (swapped) {
          await removeFromServer(serverDir, trash).catch((error: unknown) =>
            this.logger.warn({ err: error, serverId }, 'Old world data could not be removed after the restore'),
          );
        } else {
          // rmdir only succeeds on an empty folder, which is the case when everything was put back
          await rmdir(trash).catch(() => undefined);
        }
      }
    });
  }

  private assertStopped(serverId: string): void {
    if (this.options.manager.isRunning(serverId)) {
      throw new AppError(409, 'SERVER_RUNNING', 'The server is running. Please stop it first before restoring a backup.');
    }
  }

  private async readManifest(staging: string, layout: BackupLayout): Promise<Manifest> {
    const entries = (await readdir(staging)).filter((name) => name !== MANIFEST_NAME);
    const raw = await readLimited(path.join(staging, MANIFEST_NAME), MAX_MANIFEST_BYTES, () => new Error('too large')).catch(() => null);
    return checkManifest(raw, entries, layout);
  }

  // ---- backups brought back from the backup target (backups/copies.ts) --------------------------------------------------

  // the finished backup of a server with this file name, and whether its archive is still there
  async findArchive(serverId: string, fileName: string): Promise<{ row: Backup; present: boolean } | null> {
    const row = (await this.options.db.select().from(backups).where(and(eq(backups.serverId, serverId), eq(backups.fileName, fileName))))[0];
    if (row === undefined) return null;
    const info = await lstat(await this.archiveFile(row)).catch(() => null);
    return { row, present: row.status === 'running' || info?.isFile() === true };
  }

  // Takes over a downloaded archive (`part`, in the backup folder of the server) as a backup of this server, after the
  // same checks a restore makes. A row whose file was lost gets its file back; otherwise a manual backup is added: the
  // schedule only ever deletes automatic ones, so an old copy is not removed again with the next backup.
  async adoptArchive(serverId: string, part: string, source: { fileName: string; createdAt: Date; note: Msg }, checkpoint: () => void): Promise<BackupDto> {
    const server = await this.serverRow(serverId);
    const layout = await this.describedLayout(server);
    const summary = await inspectTarGz(part, { file: MANIFEST_NAME, maxFileBytes: MAX_MANIFEST_BYTES, maxBytes: MAX_FETCHED_BYTES, maxEntries: MAX_ENTRIES, checkpoint });
    const manifest = checkManifest(summary.file, summary.topLevel.filter((name) => name !== MANIFEST_NAME), layout);
    if (manifest.game !== undefined && manifest.game !== server.game) {
      throw new AppError(422, 'BACKUP_OTHER_GAME', 'This backup belongs to a server of another game.');
    }
    const sizeBytes = (await stat(part)).size;
    return this.options.lock.run(serverId, async () => {
      checkpoint();
      await this.serverRow(serverId);
      const found = await this.findArchive(serverId, source.fileName);
      if (found?.present === true) throw new AppError(409, 'BACKUP_COPY_PRESENT', 'This backup is already here.');
      const content = { status: 'ok' as const, sizeBytes, rawBytes: summary.bytes, includesConfig: manifest.configItems.length > 0, levelName: manifest.levelName, worlds: JSON.stringify(manifest.worlds), error: null, errorRef: null };
      const offsite = { offsiteState: 'copied' as const, offsiteError: null, offsiteAt: new Date() };
      const final = await this.archiveFile({ serverId, fileName: source.fileName });
      await renameWithRetry(part, final);
      if (found !== null) return toBackupDto(await this.settleRow(found.row, { ...content, ...offsite }));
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

  // Moves what exists aside, moves the restored data in, and puts everything back if any step fails
  private async swap(serverDir: string, staging: string, trash: string, manifest: Manifest, currentLevel: string, layout: BackupLayout): Promise<void> {
    const incoming = [...manifest.worlds, ...manifest.configItems];
    const replaced = new Set([...incoming, ...layout.worlds(manifest.levelName), ...layout.worlds(currentLevel)]);
    const aside: Array<{ from: string; to: string }> = [];
    const placed: Array<{ from: string; to: string }> = [];
    const exists = (file: string): Promise<boolean> => lstat(file).then(() => true, () => false);
    try {
      await mkdir(trash, { recursive: true });
      for (const name of replaced) {
        const source = path.join(serverDir, name);
        // config items are only replaced when the backup brings them, worlds always (a stale Nether must not stay)
        const isConfig = layout.configFiles.includes(name) || layout.configDirs.includes(name);
        if (isConfig && !incoming.includes(name)) continue;
        if (!(await exists(source))) continue;
        const target = path.join(trash, name);
        await renameWithRetry(source, target);
        aside.push({ from: source, to: target });
      }
      for (const name of incoming) {
        const from = path.join(staging, name);
        const to = path.join(serverDir, name);
        await renameWithRetry(from, to);
        placed.push({ from, to });
      }
    } catch (error) {
      for (const move of [...placed].reverse()) await renameWithRetry(move.to, move.from).catch(() => undefined);
      for (const move of [...aside].reverse()) await renameWithRetry(move.to, move.from).catch(() => undefined);
      rethrowFsError(error, path.basename(serverDir));
    }
  }
}
