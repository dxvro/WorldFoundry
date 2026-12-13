import { execFile } from 'node:child_process';
import { constants as fsConstants, createWriteStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { BackupTargetStatus, BackupTargetView, DatabaseBackupInfo } from '../contract.js';
import type { Db } from '../db/client.js';
import { backups, servers, type Backup } from '../db/schema.js';
import type { EventBus } from '../events/bus.js';
import { AppError } from '../http/errors.js';
import { silentLogger, type Logger } from '../lib/logger.js';
import { childEnv } from '../process/child-env.js';
import { sealDatabaseCopy, type SecretBox } from '../settings/secrets.js';
import type { SettingsStore } from '../settings/store.js';
import { toBackupDto } from './service.js';

// Copies of the backups on a second place: a folder (a mounted NAS share, a USB disk) or an rclone remote (any cloud
// storage rclone knows). Every finished backup is copied after it was written; the copies keep their own count per
// server. The database of WorldFoundry itself (servers, settings, accounts) is saved once a day as well.

const SETTING_KEY = 'backups.target';
const DATABASE_KEY = 'backups.database';
// written into the target when it is set up: a NAS share that is not mounted has no marker, and nothing is copied
// onto the local disk below the empty mount point
export const TARGET_MARKER = '.worldfoundry-backups';
// the folder of the database copies, next to the server folders (server ids never start with an underscore)
export const DATABASE_FOLDER = '_worldfoundry';
// names and games of the servers whose copies are in the target, so they can be told apart after a server was deleted
// or WorldFoundry was installed anew
export const SERVER_INDEX = '.worldfoundry-servers.json';
const MAX_INDEX_BYTES = 1024 * 1024;
const ServerIndexSchema = z.record(z.string().max(100), z.object({ name: z.string().max(200), game: z.string().max(40) }));
export type ServerIndex = z.infer<typeof ServerIndexSchema>;
const DATABASE_KEEP_LOCAL = 7;
const DAY_MS = 24 * 3600 * 1000;
const CHECK_MS = 3600 * 1000;
// only files WorldFoundry wrote are ever deleted from the target
export const ARCHIVE_NAME = /^\d{4}-\d{2}-\d{2}T[\d-]+Z-[a-z]+-[0-9a-f]{8}\.tar\.gz$/;
export const DATABASE_NAME = /^worldfoundry-\d{4}-\d{2}-\d{2}T[\d-]+Z\.db$/;
export const SAFE_FOLDER = /^[A-Za-z0-9_-]{1,64}$/;
// an rclone remote "name:" with an optional path; never a flag, never more than one line
const RCLONE_REMOTE = /^[A-Za-z0-9_][A-Za-z0-9_. -]{0,63}:[^\r\n\0]*$/;

export const BackupTargetSchema = z
  .object({
    kind: z.enum(['directory', 'rclone']),
    target: z.string().trim().min(1).max(1024),
    keepLast: z.number().int().min(1).max(365).default(14),
    database: z.boolean().default(true),
  })
  .strict();
export type BackupTargetInput = z.input<typeof BackupTargetSchema>;
export type BackupTarget = z.output<typeof BackupTargetSchema>;

export interface TargetFile {
  folder: string;
  name: string;
  sizeBytes: number;
}

// what a target can do; the directory and rclone variants below, a fake one in tests
export interface TargetDriver {
  // the target is set up (marker present) and reachable
  check(): Promise<void>;
  // sets the target up: the folder must exist; writes the marker
  prepare(): Promise<void>;
  put(localFile: string, folder: string, name: string): Promise<void>;
  list(folder: string): Promise<string[]>;
  // the regular files in one folder, or in all folders directly below the target
  files(folder?: string): Promise<TargetFile[]>;
  // writes a file of the target to `localFile`, which must not exist; BACKUP_COPY_MISSING when the target has no such file
  get(folder: string, name: string, localFile: string, signal?: AbortSignal): Promise<void>;
  remove(folder: string, name: string): Promise<void>;
}

const targetError = (code: string, message: string, params?: Record<string, string>): AppError => new AppError(409, code, message, undefined, params);

const copyMissing = (name: string): AppError => new AppError(404, 'BACKUP_COPY_MISSING', `The backup target has no file "${name}" any more.`, undefined, { name });

export class DirectoryTarget implements TargetDriver {
  constructor(private readonly root: string) {
    if (!path.isAbsolute(root)) throw new AppError(422, 'BACKUP_TARGET_INVALID', 'The backup folder must be an absolute path, for example /mnt/nas/worldfoundry.');
  }

  async prepare(): Promise<void> {
    const info = await stat(this.root).catch(() => null);
    if (info === null || !info.isDirectory()) {
      throw targetError('BACKUP_TARGET_MISSING', `The folder "${this.root}" does not exist. Create it (and mount the share) first.`, { target: this.root });
    }
    try {
      await writeFile(path.join(this.root, TARGET_MARKER), 'WorldFoundry keeps copies of its backups in this folder.\n');
    } catch {
      throw targetError('BACKUP_TARGET_NOT_WRITABLE', `WorldFoundry cannot write to "${this.root}".`, { target: this.root });
    }
  }

  async check(): Promise<void> {
    const marker = await stat(path.join(this.root, TARGET_MARKER)).catch(() => null);
    if (marker === null) {
      throw targetError('BACKUP_TARGET_UNAVAILABLE', `The backup folder "${this.root}" is not available (not mounted?).`, { target: this.root });
    }
  }

  async put(localFile: string, folder: string, name: string): Promise<void> {
    const dir = path.join(this.root, folder);
    await mkdir(dir, { recursive: true });
    const part = path.join(dir, `${name}.part`);
    try {
      await copyFile(localFile, part);
      await rename(part, path.join(dir, name));
    } catch (error) {
      await rm(part, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async list(folder: string): Promise<string[]> {
    return (await readdir(path.join(this.root, folder)).catch(() => [] as string[])).filter((name) => !name.endsWith('.part'));
  }

  async files(folder?: string): Promise<TargetFile[]> {
    const folders = folder === undefined ? (await readdir(this.root, { withFileTypes: true })).filter((entry) => entry.isDirectory() && SAFE_FOLDER.test(entry.name)).map((entry) => entry.name) : [folder];
    const files: TargetFile[] = [];
    for (const dir of folders) {
      const entries = await readdir(path.join(this.root, dir), { withFileTypes: true }).catch((error: unknown) => {
        const code = (error as NodeJS.ErrnoException).code ?? '';
        // all folders: one of the system or of another program ("lost+found") must not hide the copies in the others
        if (code === 'ENOENT' || code === 'ENOTDIR' || (folder === undefined && (code === 'EACCES' || code === 'EPERM'))) return [];
        throw error;
      });
      for (const entry of entries) {
        // no links: only what WorldFoundry itself put there
        if (!entry.isFile()) continue;
        const info = await lstat(path.join(this.root, dir, entry.name)).catch(() => null);
        if (info?.isFile() === true) files.push({ folder: dir, name: entry.name, sizeBytes: info.size });
      }
    }
    return files;
  }

  async get(folder: string, name: string, localFile: string, signal?: AbortSignal): Promise<void> {
    // O_NOFOLLOW does not exist on Windows
    const handle = await open(path.join(this.root, folder, name), fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)).catch((error: unknown) => {
      if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw copyMissing(name);
      throw error;
    });
    try {
      if (!(await handle.stat()).isFile()) throw copyMissing(name);
      await pipeline(handle.createReadStream({ autoClose: false }), createWriteStream(localFile, { flags: 'wx', mode: 0o600 }), { signal: signal ?? new AbortController().signal });
    } finally {
      await handle.close();
    }
  }

  async remove(folder: string, name: string): Promise<void> {
    await rm(path.join(this.root, folder, name), { force: true });
  }
}

const RCLONE_COPY_TIMEOUT_MS = 6 * 3600 * 1000;
const RCLONE_CHECK_TIMEOUT_MS = 15_000;
const RCLONE_VERSION_CACHE_MS = 5 * 60_000;

export type RcloneRunner = (args: string[], options?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<string>;

export function realRclone(binary: string): RcloneRunner {
  return (args, options) =>
    new Promise((resolve, reject) => {
      execFile(binary, args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: options?.timeoutMs ?? RCLONE_COPY_TIMEOUT_MS, env: childEnv(), ...(options?.signal === undefined ? {} : { signal: options.signal }) }, (error, stdout, stderr) => {
        if (error === null) {
          resolve(stdout);
          return;
        }
        const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
        const detail = stderr.trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 400);
        reject(
          missing
            ? new AppError(409, 'RCLONE_MISSING', 'rclone is not installed (or RCLONE_PATH points nowhere).')
            : new AppError(502, 'RCLONE_FAILED', `rclone failed: ${detail === '' ? error.message : detail}`, undefined, { detail: detail === '' ? error.message : detail }),
        );
      });
    });
}

const RCLONE_LIST_TIMEOUT_MS = 2 * 60_000;
const RcloneListSchema = z.array(z.object({ Path: z.string(), Size: z.number() }));
const rcloneNotFound = (error: unknown): boolean => error instanceof AppError && error.code === 'RCLONE_FAILED' && /not found|doesn't exist|directory not found/i.test(error.message);

export class RcloneTarget implements TargetDriver {
  constructor(
    private readonly remote: string,
    private readonly run: RcloneRunner,
  ) {
    if (!RCLONE_REMOTE.test(remote)) {
      throw new AppError(422, 'BACKUP_TARGET_INVALID', 'An rclone target looks like "remote:" or "remote:folder", with a remote set up with "rclone config".');
    }
  }

  private at(...parts: string[]): string {
    const base = this.remote.endsWith(':') || this.remote.endsWith('/') ? this.remote : `${this.remote}/`;
    return `${base}${parts.filter((part) => part !== '').join('/')}`;
  }

  async prepare(): Promise<void> {
    await this.run(['mkdir', this.remote]);
    await this.run(['touch', this.at(TARGET_MARKER)]);
  }

  async check(): Promise<void> {
    const files = (await this.run(['lsf', '--files-only', '--max-depth', '1', this.remote], { timeoutMs: RCLONE_CHECK_TIMEOUT_MS })).split(/\r?\n/);
    if (!files.includes(TARGET_MARKER)) {
      throw targetError('BACKUP_TARGET_UNAVAILABLE', `The rclone target "${this.remote}" is not set up (marker missing).`, { target: this.remote });
    }
  }

  async put(localFile: string, folder: string, name: string): Promise<void> {
    await this.run(['copyto', localFile, this.at(folder, name)]);
  }

  async list(folder: string): Promise<string[]> {
    try {
      return (await this.run(['lsf', '--files-only', this.at(folder)])).split(/\r?\n/).filter((line) => line !== '');
    } catch (error) {
      // a folder that does not exist yet holds nothing
      if (rcloneNotFound(error)) return [];
      throw error;
    }
  }

  async files(folder?: string): Promise<TargetFile[]> {
    let listing: string;
    try {
      listing = await this.run(['lsjson', '--files-only', '--no-modtime', '--no-mimetype', ...(folder === undefined ? ['--recursive', '--max-depth', '2'] : []), folder === undefined ? this.remote : this.at(folder)], { timeoutMs: RCLONE_LIST_TIMEOUT_MS });
    } catch (error) {
      if (rcloneNotFound(error)) return [];
      throw error;
    }
    let content: unknown = null;
    try {
      content = JSON.parse(listing.trim() === '' ? '[]' : listing);
    } catch {
      // reported below
    }
    const parsed = RcloneListSchema.safeParse(content);
    if (!parsed.success) throw new AppError(502, 'RCLONE_FAILED', 'rclone failed: the file list could not be read', undefined, { detail: 'the file list could not be read' });
    return parsed.data.flatMap((entry) => {
      const parts = folder === undefined ? entry.Path.split('/') : [folder, entry.Path];
      const [dir, name] = parts;
      return parts.length === 2 && dir !== undefined && name !== undefined ? [{ folder: dir, name, sizeBytes: Math.max(0, entry.Size) }] : [];
    });
  }

  async get(folder: string, name: string, localFile: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.run(['copyto', this.at(folder, name), localFile], signal === undefined ? {} : { signal });
    } catch (error) {
      if (rcloneNotFound(error)) throw copyMissing(name);
      throw error;
    }
  }

  async remove(folder: string, name: string): Promise<void> {
    await this.run(['deletefile', this.at(folder, name)]);
  }
}

export interface OffsiteOptions {
  db: Db;
  settings: SettingsStore;
  backupsDir: string;
  bus?: EventBus;
  logger?: Logger;
  // seals game passwords inside the database copy; without one the copy stays as it is
  secrets?: SecretBox | null;
  // rclone program; RCLONE_PATH or "rclone" from PATH
  rclonePath?: string;
  // for tests: replaces the target behind the settings
  driverFor?: (target: BackupTarget) => TargetDriver;
  runRclone?: RcloneRunner;
  now?: () => number;
  // how often the daily database copy is looked at; 0: never (tests call tick() and backupDatabase())
  checkMs?: number;
}

interface DatabaseRecord {
  at: number;
  file: string | null;
  error: string | null;
  copied: boolean | null;
}

const stampOf = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, 'Z').replaceAll(':', '-');
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 500);

async function removeDatabaseFiles(file: string): Promise<void> {
  for (const candidate of [file, `${file}-journal`, `${file}-wal`, `${file}-shm`]) {
    await rm(candidate, { force: true }).catch(() => undefined);
  }
}

export class OffsiteService {
  private readonly queue: string[] = [];
  private working: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly logger: Logger;
  private readonly now: () => number;
  private lastCopy: { at: number; error: string | null } | null = null;
  private databaseRunning: Promise<DatabaseBackupInfo> | null = null;
  private rcloneVersionCache: { value: string; at: number } | null = null;
  // what the index in the target is known to hold, per target
  private knownIndex: { target: string; servers: ServerIndex } | null = null;
  private rcloneVersionPending: Promise<string | null> | null = null;

  constructor(private readonly options: OffsiteOptions) {
    this.logger = options.logger ?? silentLogger;
    this.now = options.now ?? Date.now;
  }

  private get rclone(): RcloneRunner {
    return this.options.runRclone ?? realRclone(this.options.rclonePath ?? 'rclone');
  }

  private driver(target: BackupTarget): TargetDriver {
    if (this.options.driverFor !== undefined) return this.options.driverFor(target);
    return target.kind === 'directory' ? new DirectoryTarget(target.target) : new RcloneTarget(target.target, this.rclone);
  }

  async target(): Promise<BackupTarget | null> {
    const stored = await this.options.settings.getJson<unknown>(SETTING_KEY);
    const parsed = BackupTargetSchema.safeParse(stored);
    return parsed.success ? parsed.data : null;
  }

  // The target for reading the copies back; throws when none is set up or it is not reachable
  async open(): Promise<TargetDriver> {
    const target = await this.target();
    if (target === null) throw new AppError(409, 'BACKUP_TARGET_NONE', 'No backup target is set up.');
    const driver = this.driver(target);
    await driver.check();
    return driver;
  }

  async serverIndex(driver: TargetDriver): Promise<ServerIndex> {
    await mkdir(this.options.backupsDir, { recursive: true });
    const dir = await mkdtemp(path.join(this.options.backupsDir, '.index-'));
    try {
      const file = path.join(dir, SERVER_INDEX);
      try {
        await driver.get('', SERVER_INDEX, file);
      } catch (error) {
        if (error instanceof AppError && error.code === 'BACKUP_COPY_MISSING') return {};
        throw error;
      }
      if ((await stat(file)).size > MAX_INDEX_BYTES) return {};
      let content: unknown;
      try {
        content = JSON.parse(await readFile(file, 'utf8'));
      } catch {
        return {};
      }
      const parsed = ServerIndexSchema.safeParse(content);
      return parsed.success ? parsed.data : {};
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // Notes the name and game of a server in the target; only a convenience, so a failure does not fail the copy
  private async rememberServer(target: BackupTarget, driver: TargetDriver, serverId: string): Promise<void> {
    const server = (await this.options.db.select({ name: servers.name, game: servers.game }).from(servers).where(eq(servers.id, serverId)))[0];
    if (server === undefined) return;
    const same = (index: ServerIndex | undefined): boolean => index?.[serverId]?.name === server.name && index[serverId]?.game === server.game;
    const key = `${target.kind}:${target.target}`;
    if (this.knownIndex?.target === key && same(this.knownIndex.servers)) return;
    try {
      // what another installation wrote there stays
      const index = await this.serverIndex(driver);
      if (!same(index)) {
        index[serverId] = { name: server.name, game: server.game };
        const dir = await mkdtemp(path.join(this.options.backupsDir, '.index-'));
        try {
          const file = path.join(dir, SERVER_INDEX);
          await writeFile(file, JSON.stringify(index, null, 2));
          await driver.put(file, '', SERVER_INDEX);
        } finally {
          await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
      this.knownIndex = { target: key, servers: index };
    } catch (error) {
      this.logger.warn({ err: error, serverId }, 'The server names could not be written to the backup target');
    }
  }

  // Sets up the target (the marker shows it is the right place) and copies every backup that has no copy yet
  async setTarget(input: BackupTargetInput | null): Promise<BackupTargetView> {
    if (input === null) {
      await this.options.settings.set(SETTING_KEY, null);
      this.queue.length = 0;
      return this.view();
    }
    const target = BackupTargetSchema.parse(input);
    await this.driver(target).prepare();
    // the folder may have been emptied meanwhile
    this.knownIndex = null;
    await this.options.settings.set(SETTING_KEY, JSON.stringify(target));
    await this.syncMissing();
    return this.view();
  }

  // a finished backup: copied in the background, one after the other
  async archived(row: Backup): Promise<void> {
    if (row.status !== 'ok' || (await this.target()) === null) return;
    await this.markPending([row.id]);
    this.push(row.id);
  }

  // every finished backup without a good copy (after setting the target up, a failure, or at start-up)
  async syncMissing(): Promise<number> {
    if ((await this.target()) === null) return 0;
    const rows = await this.options.db
      .select({ id: backups.id })
      .from(backups)
      .where(and(eq(backups.status, 'ok'), or(isNull(backups.offsiteState), inArray(backups.offsiteState, ['pending', 'failed']))));
    const ids = rows.map((row) => row.id);
    await this.markPending(ids);
    for (const id of ids) this.push(id);
    return ids.length;
  }

  private async markPending(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.options.db.transaction((tx) => tx.update(backups).set({ offsiteState: 'pending', offsiteError: null }).where(inArray(backups.id, ids)));
  }

  private push(id: string): void {
    if (!this.queue.includes(id)) this.queue.push(id);
    this.working ??= this.work().finally(() => {
      this.working = null;
    });
  }

  // waits until every queued copy is done (tests, shutdown)
  async idle(): Promise<void> {
    while (this.working !== null) await this.working;
  }

  private async work(): Promise<void> {
    for (let id = this.queue.shift(); id !== undefined; id = this.queue.shift()) {
      await this.copyOne(id);
    }
  }

  private async copyOne(id: string): Promise<void> {
    const row = (await this.options.db.select().from(backups).where(eq(backups.id, id)))[0];
    if (row?.status !== 'ok') return;
    const target = await this.target();
    if (target === null) {
      await this.settle(row, { offsiteState: null, offsiteError: null });
      return;
    }
    try {
      if (!SAFE_FOLDER.test(row.serverId) || !ARCHIVE_NAME.test(row.fileName)) throw new AppError(409, 'BACKUP_PATH_UNSAFE', 'The file name of the backup is invalid.');
      const driver = this.driver(target);
      await driver.check();
      await driver.put(path.join(this.options.backupsDir, row.serverId, row.fileName), row.serverId, row.fileName);
      await this.rememberServer(target, driver, row.serverId);
      await this.prune(driver, row.serverId, ARCHIVE_NAME, target.keepLast, await this.createdTimes(row.serverId));
      await this.settle(row, { offsiteState: 'copied', offsiteError: null, offsiteAt: new Date(this.now()) });
      this.lastCopy = { at: this.now(), error: null };
    } catch (error) {
      const text = messageOf(error);
      this.logger.warn({ serverId: row.serverId, backupId: row.id, err: error }, 'The backup could not be copied to the backup target');
      await this.settle(row, { offsiteState: 'failed', offsiteError: text, offsiteAt: new Date(this.now()) });
      this.options.bus?.emit({ type: 'backup.copy-failed', serverId: row.serverId, backupId: row.id, error: text });
      this.lastCopy = { at: this.now(), error: text };
    }
  }

  private async settle(row: Backup, patch: Partial<Backup>): Promise<void> {
    await this.options.db.transaction((tx) => tx.update(backups).set(patch).where(eq(backups.id, row.id)));
    const fresh = (await this.options.db.select().from(backups).where(eq(backups.id, row.id)))[0];
    if (fresh !== undefined) {
      const dto = toBackupDto(fresh);
      this.options.bus?.emit({ type: 'backup.changed', serverId: dto.serverId, backupId: dto.id, kind: dto.kind, status: dto.status, error: dto.error, errorRef: dto.errorRef });
    }
  }

  // when each backup of a server was made, to order copies made within the same second
  private async createdTimes(serverId: string): Promise<Map<string, number>> {
    const rows = await this.options.db.select({ fileName: backups.fileName, createdAt: backups.createdAt }).from(backups).where(eq(backups.serverId, serverId));
    return new Map(rows.map((entry) => [entry.fileName, entry.createdAt.getTime()]));
  }

  // keeps the newest `keep` files WorldFoundry wrote into the folder: the names start with the time to the second,
  // and within one second the time the backup was made decides
  private async prune(driver: TargetDriver, folder: string, pattern: RegExp, keep: number, created = new Map<string, number>()): Promise<void> {
    const stamp = (name: string) => name.slice(0, name.indexOf('Z') + 1);
    const ours = (await driver.list(folder))
      .filter((name) => pattern.test(name))
      .sort((a, b) => stamp(a).localeCompare(stamp(b)) || (created.get(a) ?? 0) - (created.get(b) ?? 0) || a.localeCompare(b));
    for (const name of ours.slice(0, Math.max(0, ours.length - keep))) await driver.remove(folder, name);
  }

  // ---- the database of WorldFoundry ----------------------------------------------------------------------------------

  private get databaseDir(): string {
    return path.join(this.options.backupsDir, DATABASE_FOLDER);
  }

  // A consistent copy of the database (VACUUM INTO), kept DATABASE_KEEP_LOCAL times next to the backups and copied
  // to the target when it wants them
  backupDatabase(): Promise<DatabaseBackupInfo> {
    this.databaseRunning ??= this.runDatabaseBackup().finally(() => {
      this.databaseRunning = null;
    });
    return this.databaseRunning;
  }

  private async runDatabaseBackup(): Promise<DatabaseBackupInfo> {
    const at = new Date(this.now());
    const name = `worldfoundry-${stampOf(at)}.db`;
    const file = path.join(this.databaseDir, name);
    const record: DatabaseRecord = { at: at.getTime(), file: name, error: null, copied: null };
    try {
      await mkdir(this.databaseDir, { recursive: true });
      await removeDatabaseFiles(file);
      try {
        await this.options.db.run(sql`VACUUM INTO ${file}`);
        const secrets = this.options.secrets ?? null;
        if (secrets !== null) await sealDatabaseCopy(file, secrets);
      } catch (error) {
        await removeDatabaseFiles(file);
        throw error;
      }
      const local = (await readdir(this.databaseDir)).filter((entry) => DATABASE_NAME.test(entry)).sort();
      for (const old of local.slice(0, Math.max(0, local.length - DATABASE_KEEP_LOCAL))) await rm(path.join(this.databaseDir, old), { force: true });
      const target = await this.target();
      if (target?.database === true) {
        try {
          const driver = this.driver(target);
          await driver.check();
          await driver.put(file, DATABASE_FOLDER, name);
          await this.prune(driver, DATABASE_FOLDER, DATABASE_NAME, target.keepLast);
          record.copied = true;
        } catch (error) {
          record.copied = false;
          record.error = messageOf(error);
          this.logger.warn({ err: error }, 'The database copy could not be copied to the backup target');
        }
      }
    } catch (error) {
      record.file = null;
      record.error = messageOf(error);
      this.logger.error({ err: error }, 'The database could not be saved');
    }
    await this.options.settings.set(DATABASE_KEY, JSON.stringify(record));
    return this.databaseInfo(record);
  }

  private async databaseInfo(record: DatabaseRecord | null): Promise<DatabaseBackupInfo> {
    const files = (await readdir(this.databaseDir).catch(() => [] as string[])).filter((entry) => DATABASE_NAME.test(entry)).sort().reverse();
    const sizes = await Promise.all(files.map(async (name) => ({ name, sizeBytes: (await stat(path.join(this.databaseDir, name)).catch(() => null))?.size ?? 0 })));
    return {
      lastAt: record?.at ?? null,
      lastError: record?.error ?? null,
      lastCopied: record?.copied ?? null,
      directory: this.databaseDir,
      files: sizes,
    };
  }

  // once an hour: a new database copy when the last one is a day old
  async tick(): Promise<void> {
    const record = await this.options.settings.getJson<DatabaseRecord>(DATABASE_KEY);
    if (record !== null && this.now() - record.at < DAY_MS) return;
    await this.backupDatabase();
  }

  start(): void {
    if (this.timer !== null || this.options.checkMs === 0) return;
    const run = (): void => {
      void this.tick().catch((error: unknown) => this.logger.error({ err: error }, 'The daily database copy failed'));
    };
    this.timer = setInterval(run, this.options.checkMs ?? CHECK_MS);
    this.timer.unref();
    run();
    void this.syncMissing().catch((error: unknown) => this.logger.warn({ err: error }, 'Copies of earlier backups could not be queued'));
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  // ---- views ----------------------------------------------------------------------------------------------------------

  private async counts(): Promise<{ pending: number; failed: number; copied: number }> {
    const rows = await this.options.db
      .select({ state: backups.offsiteState, count: sql<number>`count(*)` })
      .from(backups)
      .where(eq(backups.status, 'ok'))
      .groupBy(backups.offsiteState);
    const of = (state: string): number => Number(rows.find((row) => row.state === state)?.count ?? 0);
    return { pending: of('pending'), failed: of('failed'), copied: of('copied') };
  }

  async rcloneVersion(): Promise<string | null> {
    if (this.rcloneVersionCache !== null && this.now() - this.rcloneVersionCache.at < RCLONE_VERSION_CACHE_MS) {
      return this.rcloneVersionCache.value;
    }
    this.rcloneVersionPending ??= (async () => {
      try {
        const out = await this.rclone(['version'], { timeoutMs: RCLONE_CHECK_TIMEOUT_MS });
        return /rclone\s+v?([\d.]+[^\s]*)/.exec(out)?.[1] ?? out.split(/\r?\n/)[0]?.trim() ?? null;
      } catch {
        return null;
      }
    })()
      .then((value) => {
        // a missing rclone is asked again, so installing it shows at once
        this.rcloneVersionCache = value === null ? null : { value, at: this.now() };
        return value;
      })
      .finally(() => {
        this.rcloneVersionPending = null;
      });
    return this.rcloneVersionPending;
  }

  async view(): Promise<BackupTargetView> {
    const targetAndStatus = async (): Promise<{ target: BackupTarget | null; status: BackupTargetStatus }> => {
      const target = await this.target();
      if (target === null) return { target, status: { reachable: null, error: null } };
      try {
        await this.driver(target).check();
        return { target, status: { reachable: true, error: null } };
      } catch (error) {
        return { target, status: { reachable: false, error: messageOf(error) } };
      }
    };
    const [{ target, status }, copies, rclone, database] = await Promise.all([
      targetAndStatus(),
      this.counts(),
      this.rcloneVersion(),
      this.options.settings.getJson<DatabaseRecord>(DATABASE_KEY).then((record) => this.databaseInfo(record)),
    ]);
    return { target, status, copies, lastCopy: this.lastCopy, rclone, database };
  }

}
