import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { RemoteCopies, RemoteFetchJob, RemoteServerCopies } from '../contract.js';
import type { Db } from '../db/client.js';
import { BACKUP_KINDS, type BackupKind } from '../db/enums.js';
import { servers } from '../db/schema.js';
import { AppError, errorMsg } from '../http/errors.js';
import { assertFreeSpace, freeBytes, type FreeSpaceReader } from '../lib/disk.js';
import { renameWithRetry } from '../lib/fs-retry.js';
import { silentLogger, type Logger } from '../lib/logger.js';
import { msg } from '../messages.js';
import { ARCHIVE_NAME, DATABASE_FOLDER, DATABASE_NAME, SAFE_FOLDER, type OffsiteService, type ServerIndex, type TargetDriver } from './offsite.js';
import type { BackupService } from './service.js';

// The way back from the backup target: lists the copies there and brings one of them into the local backups, where it
// is restored like any other backup. Only names WorldFoundry itself writes are listed or fetched.

export const FetchCopySchema = z
  .object({
    // the folder on the target: the id of the server the backup was made on
    serverId: z.string().regex(SAFE_FOLDER),
    name: z.string().max(200).regex(ARCHIVE_NAME),
    // another server of the same game that gets the backup; needed when the original was deleted
    targetServerId: z.string().min(1).max(100).optional(),
  })
  .strict();
export const FetchDatabaseSchema = z.object({ name: z.string().max(200).regex(DATABASE_NAME) }).strict();

const MIB = 1024 * 1024;
const KEPT_JOBS = 20;
// a copy of the database brought back keeps clear of the daily copies, of which only the newest ones stay
const FETCHED_PREFIX = 'fetched-';
const DATABASE_HEADER = 'SQLite format 3\0';

// 2026-12-13T03-00-00Z-auto-1a2b3c4d.tar.gz and worldfoundry-2026-12-13T03-00-00Z.db
function timeOf(name: string): Date {
  const match = /(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z/.exec(name);
  const date = new Date(match === null ? Number.NaN : `${match[1]}T${match[2]}:${match[3]}:${match[4]}Z`);
  return Number.isNaN(date.getTime()) ? new Date(0) : date;
}

function kindOf(name: string): BackupKind | null {
  const kind = /Z-([a-z]+)-[0-9a-f]{8}\.tar\.gz$/.exec(name)?.[1];
  return BACKUP_KINDS.find((entry) => entry === kind) ?? null;
}

const newestFirst = (a: { createdAt: string }, b: { createdAt: string }): number => b.createdAt.localeCompare(a.createdAt);

export interface RemoteCopiesOptions {
  db: Db;
  offsite: OffsiteService;
  backups: BackupService;
  backupsDir: string;
  freeSpace?: FreeSpaceReader;
  logger?: Logger;
}

export class RemoteCopiesService {
  // newest last; the running ones and the last finished ones
  private readonly jobs: RemoteFetchJob[] = [];
  private readonly parts = new Map<string, string>();
  private readonly running = new Set<Promise<void>>();
  private readonly abort = new AbortController();
  private readonly logger: Logger;
  private readonly freeSpace: FreeSpaceReader;

  constructor(private readonly options: RemoteCopiesOptions) {
    this.logger = options.logger ?? silentLogger;
    this.freeSpace = options.freeSpace ?? freeBytes;
  }

  // every copy on the target, or only those of one server
  async list(serverId?: string): Promise<RemoteCopies> {
    const driver = await this.options.offsite.open();
    const files = (await driver.files(serverId)).filter((file) => SAFE_FOLDER.test(file.folder));
    const rows = await this.options.db.select({ id: servers.id, name: servers.name, game: servers.game }).from(servers);
    const folders = new Map<string, RemoteServerCopies>();
    for (const file of files) {
      if (file.folder === DATABASE_FOLDER || !ARCHIVE_NAME.test(file.name)) continue;
      let entry = folders.get(file.folder);
      if (entry === undefined) {
        const row = rows.find((server) => server.id === file.folder);
        entry = { id: file.folder, name: row?.name ?? null, game: row?.game ?? null, exists: row !== undefined, archives: [] };
        folders.set(file.folder, entry);
      }
      entry.archives.push({
        name: file.name,
        createdAt: timeOf(file.name).toISOString(),
        kind: kindOf(file.name),
        sizeBytes: file.sizeBytes,
        local: entry.exists && (await this.options.backups.findArchive(file.folder, file.name))?.present === true,
      });
    }
    await this.nameDeleted(driver, [...folders.values()]);
    for (const entry of folders.values()) entry.archives.sort(newestFirst);
    const databases = await Promise.all(
      files
        .filter((file) => file.folder === DATABASE_FOLDER && DATABASE_NAME.test(file.name))
        .map(async (file) => ({ name: file.name, createdAt: timeOf(file.name).toISOString(), sizeBytes: file.sizeBytes, localFile: await this.localDatabase(file.name) })),
    );
    return {
      // servers that exist first, then by name
      servers: [...folders.values()].sort((a, b) => Number(b.exists) - Number(a.exists) || (a.name ?? '~').localeCompare(b.name ?? '~')),
      databases: databases.sort(newestFirst),
    };
  }

  // names of servers that are gone: from the note next to their kept local backups, else from the index on the target
  private async nameDeleted(driver: TargetDriver, entries: RemoteServerCopies[]): Promise<void> {
    const unknown = entries.filter((entry) => !entry.exists);
    if (unknown.length === 0) return;
    const named = await this.namesOnTarget(driver);
    for (const entry of unknown) {
      const known = named.get(entry.id);
      entry.game = known?.game ?? null;
      entry.name = known?.name ?? (await this.keptName(entry.id));
    }
  }

  private async namesOnTarget(driver: TargetDriver): Promise<Map<string, ServerIndex[string]>> {
    const index: ServerIndex = await this.options.offsite.serverIndex(driver).catch((error: unknown) => {
      this.logger.warn({ err: error }, 'The server names on the backup target could not be read');
      return {};
    });
    return new Map(Object.entries(index));
  }

  private async keptName(serverId: string): Promise<string | null> {
    try {
      const note = JSON.parse(await readFile(path.join(this.options.backupsDir, serverId, 'server.json'), 'utf8')) as { name?: unknown };
      return typeof note.name === 'string' ? note.name.slice(0, 200) : null;
    } catch {
      return null;
    }
  }

  private get databaseDir(): string {
    return path.join(this.options.backupsDir, DATABASE_FOLDER);
  }

  private async localDatabase(name: string): Promise<string | null> {
    for (const candidate of [name, `${FETCHED_PREFIX}${name}`]) {
      const file = path.join(this.databaseDir, candidate);
      if ((await lstat(file).catch(() => null))?.isFile() === true) return file;
    }
    return null;
  }

  async listJobs(): Promise<RemoteFetchJob[]> {
    return Promise.all(
      this.jobs.map(async (job) => {
        const part = this.parts.get(job.id);
        const doneBytes = part === undefined ? null : ((await stat(part).catch(() => null))?.size ?? null);
        return { ...job, doneBytes };
      }),
    );
  }

  // Checks the request and brings the backup back in the background; the new backup shows up in the list of the server
  async fetchBackup(input: z.infer<typeof FetchCopySchema>): Promise<RemoteFetchJob> {
    const serverId = input.targetServerId ?? input.serverId;
    const server = (await this.options.db.select().from(servers).where(eq(servers.id, serverId)))[0];
    if (server === undefined) throw new AppError(404, 'SERVER_NOT_FOUND', 'The server was not found.');
    return this.begin(serverId, input.serverId, input.name, path.join(this.options.backupsDir, serverId), async (driver) => {
      if ((await this.options.backups.findArchive(serverId, input.name))?.present === true) throw new AppError(409, 'BACKUP_COPY_PRESENT', 'This backup is already here.');
      let note = msg('BACKUP_NOTE_FETCHED');
      if (serverId !== input.serverId) {
        const origin = (await this.options.db.select({ name: servers.name, game: servers.game }).from(servers).where(eq(servers.id, input.serverId)))[0] ?? (await this.namesOnTarget(driver)).get(input.serverId);
        if (origin !== undefined && origin.game !== server.game) throw new AppError(422, 'BACKUP_OTHER_GAME', 'This backup belongs to a server of another game.');
        note = msg('BACKUP_NOTE_FETCHED_FROM', { server: origin?.name ?? (await this.keptName(input.serverId)) ?? input.serverId });
      }
      return async (part, job) => {
        job.phase = 'check';
        const backup = await this.options.backups.adoptArchive(serverId, part, { fileName: input.name, createdAt: timeOf(input.name), note }, () => this.abort.signal.throwIfAborted());
        job.backupId = backup.id;
      };
    });
  }

  // Puts a copy of the database next to the daily ones. It does not touch the database in use (docs/CONFIGURATION.md
  // describes how to replace it).
  fetchDatabase(name: string): Promise<RemoteFetchJob> {
    return this.begin(null, DATABASE_FOLDER, name, this.databaseDir, async (_driver, dir) => {
      if ((await this.localDatabase(name)) !== null) throw new AppError(409, 'BACKUP_COPY_PRESENT', 'This backup is already here.');
      return async (part, job) => {
        job.phase = 'check';
        const handle = await open(part, 'r');
        try {
          const head = Buffer.alloc(DATABASE_HEADER.length);
          const { bytesRead } = await handle.read(head, 0, head.length, 0);
          if (bytesRead !== head.length || head.toString('latin1') !== DATABASE_HEADER) throw new AppError(422, 'BACKUP_DATABASE_INVALID', 'The file is not a copy of the WorldFoundry database.');
        } finally {
          await handle.close();
        }
        const file = path.join(dir, `${FETCHED_PREFIX}${name}`);
        await renameWithRetry(part, file);
        job.localFile = file;
      };
    });
  }

  private async begin(
    serverId: string | null,
    folder: string,
    name: string,
    dir: string,
    prepare: (driver: TargetDriver, dir: string) => Promise<(part: string, job: RemoteFetchJob) => Promise<void>>,
  ): Promise<RemoteFetchJob> {
    if (this.abort.signal.aborted) throw new AppError(503, 'SHUTTING_DOWN', 'The application is shutting down.');
    if (this.jobs.some((job) => job.status === 'running' && job.serverId === serverId)) {
      throw new AppError(409, 'BACKUP_FETCH_IN_PROGRESS', 'A backup is already being brought back for this server.');
    }
    // noted before the first await, so a second request cannot pass the same check
    const job: RemoteFetchJob = { id: randomUUID(), serverId, folder, name, status: 'running', phase: 'download', sizeBytes: 0, doneBytes: null, backupId: null, localFile: null, error: null, errorRef: null };
    this.jobs.push(job);
    const part = path.join(dir, `${name}.part`);
    let driver: TargetDriver;
    let finish: (part: string, job: RemoteFetchJob) => Promise<void>;
    try {
      driver = await this.options.offsite.open();
      finish = await prepare(driver, dir);
      const file = (await driver.files(folder)).find((entry) => entry.name === name);
      if (file === undefined) throw new AppError(404, 'BACKUP_COPY_MISSING', `The backup target has no file "${name}" any more.`, undefined, { name });
      job.sizeBytes = file.sizeBytes;
      await assertFreeSpace(this.freeSpace, dir, file.sizeBytes + 64 * MIB, 'backup');
      // shut down while the target was asked: nobody waits for a job that starts now
      if (this.abort.signal.aborted) throw new AppError(503, 'SHUTTING_DOWN', 'The application is shutting down.');
    } catch (error) {
      this.jobs.splice(this.jobs.indexOf(job), 1);
      throw error;
    }
    this.parts.set(job.id, part);
    const work: Promise<void> = this.run(job, part, driver, finish).finally(() => {
      this.parts.delete(job.id);
      this.running.delete(work);
      const finished = this.jobs.filter((entry) => entry.status !== 'running');
      for (const old of finished.slice(0, Math.max(0, finished.length - KEPT_JOBS))) this.jobs.splice(this.jobs.indexOf(old), 1);
    });
    this.running.add(work);
    return { ...job };
  }

  private async run(job: RemoteFetchJob, part: string, driver: TargetDriver, finish: (part: string, job: RemoteFetchJob) => Promise<void>): Promise<void> {
    try {
      await mkdir(path.dirname(part), { recursive: true });
      await rm(part, { force: true });
      await driver.get(job.folder, job.name, part, this.abort.signal);
      await finish(part, job);
      job.status = 'done';
    } catch (error) {
      const failure = this.abort.signal.aborted ? msg('BACKUP_INTERRUPTED_SHUTDOWN') : errorMsg(error, msg('UNEXPECTED_ERROR'));
      this.logger.warn({ err: error, folder: job.folder, name: job.name }, 'A copy could not be brought back from the backup target');
      job.status = 'failed';
      job.error = failure.text;
      job.errorRef = failure.ref;
    } finally {
      await this.removeParts(part);
    }
  }

  // also what rclone leaves of a download that was cut off ("<name>.part.<random>.partial")
  private async removeParts(part: string): Promise<void> {
    const dir = path.dirname(part);
    for (const entry of await readdir(dir).catch(() => [])) {
      if (entry.startsWith(path.basename(part))) await rm(path.join(dir, entry), { force: true }).catch(() => undefined);
    }
  }

  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running]);
  }

  async shutdown(timeoutMs = 15_000): Promise<void> {
    this.abort.abort();
    await Promise.race([this.idle(), new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref())]);
  }
}
