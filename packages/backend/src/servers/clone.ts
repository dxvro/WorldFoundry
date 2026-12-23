import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { constants, type Dirent } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, readlink, realpath, rm, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { BackupService } from '../backups/service.js';
import { leftOut } from '../backups/world.js';
import type { CloneJob, ClonePreview } from '../contract.js';
import type { Db } from '../db/client.js';
import { modDependencies, mods, servers, type Mod, type Server } from '../db/schema.js';
import type { EventBus } from '../events/bus.js';
import type { GameAdapters } from '../games/adapters.js';
import { nextMinecraftPort, withPortsOf } from '../games/ports.js';
import type { GameAdapter, LogSource } from '../games/types.js';
import { inside, worldPaths } from '../games/world-paths.js';
import { AppError, errorMsg } from '../http/errors.js';
import { INSTALL_LOG_FILE } from '../installer/install-log.js';
import type { InstallService } from '../installer/service.js';
import { assertFreeSpace, freeBytes, type FreeSpaceReader } from '../lib/disk.js';
import type { KeyedLock } from '../lib/keyed-lock.js';
import type { Leftovers } from '../lib/leftovers.js';
import { silentLogger, type Logger } from '../lib/logger.js';
import { msg, type Msg } from '../messages.js';
import { lockedFileError } from '../mods/fs-errors.js';
import { SANDBOX_DIR } from '../process/sandbox.js';
import type { ProcessManager } from '../process/manager.js';
import { ServerNameSchema } from './schemas.js';

export const CloneServerSchema = z.object({ name: ServerNameSchema, world: z.boolean().default(true) }).strict();
export type CloneServerInput = z.infer<typeof CloneServerSchema>;

// Lies in the folder of the new server until everything is in place. A folder that still has it after a restart
// is half a copy and is removed.
const MARKER = '.worldfoundry-clone';
// Directly in the server folder: what is made again or belongs to the original alone. The Windows environment of
// Proton holds absolute links and is prepared at the next start.
const LEFT_OUT_AT_ROOT: ReadonlySet<string> = new Set([
  'logs',
  'crash-reports',
  '.tmp',
  '.mixin.out',
  'mods_backup',
  'plugins_backup',
  'proton-prefix',
  'proton-home',
  'server.new',
  'server.old',
  SANDBOX_DIR,
  INSTALL_LOG_FILE,
  MARKER,
]);
// staging folders of an import, a restore, a backup or a world reset that was interrupted
export const STAGING = /^\.(import|restore|backup|reset)-/;
const UUID_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESERVE_BYTES = 64 * 1024 * 1024;

export interface CloneServiceOptions {
  db: Db;
  serversDir: string;
  lock: KeyedLock;
  // deletes what an interrupted run left behind, after the start
  leftovers: Leftovers;
  bus: EventBus;
  games: GameAdapters;
  install: InstallService;
  manager: ProcessManager;
  backups: BackupService;
  // a version change, a modpack update or an import of the server is running
  isBusy?: (serverId: string) => boolean;
  freeSpace?: FreeSpaceReader;
  logger?: Logger;
}

export interface TreeCopy {
  root: string;
  targetRoot: string;
  // what of a folder is copied
  entriesOf: (abs: string) => Promise<{ abs: string; entry: Dirent }[]>;
  // throws when the copy is to end
  assertGoing?: () => void;
  copied?: (bytes: number) => void;
}

// Copies a folder below `root` and returns how many links were left out. A link inside the server folder is kept and
// points into the copy; one that leads out of it would make both servers write to the same files.
export async function copyFolder(tree: TreeCopy, from: string, to: string): Promise<number> {
  await mkdir(to, { recursive: true });
  let links = 0;
  for (const { abs, entry } of await tree.entriesOf(from)) links += await copyEntry(tree, abs, entry, path.join(to, entry.name));
  return links;
}

export async function copyEntry(tree: TreeCopy, abs: string, entry: Dirent, target: string): Promise<number> {
  tree.assertGoing?.();
  if (entry.isDirectory()) return copyFolder(tree, abs, target);
  if (entry.isSymbolicLink()) {
    const link = await readlink(abs);
    const resolved = path.resolve(path.dirname(abs), link);
    // the folder of all servers can lie behind a link; a link inside may name either path
    const root = [tree.root, await realpath(tree.root)].find((folder) => inside(folder, resolved));
    if (root === undefined) return 1;
    const copied = path.join(tree.targetRoot, path.relative(root, resolved));
    // Windows needs the kind of the link, and the place it leads to may not be copied yet; junctions need no
    // special rights there but are absolute
    if (process.platform === 'win32' && (await stat(abs).catch(() => null))?.isDirectory() === true) await symlink(copied, target, 'junction');
    else await symlink(path.isAbsolute(link) ? copied : link, target);
  } else if (entry.isFile()) {
    const info = await lstat(abs);
    // shares the blocks with the original on file systems that can (btrfs, XFS), a plain copy elsewhere
    await copyFile(abs, target, constants.COPYFILE_FICLONE);
    await utimes(target, info.atime, info.mtime).catch(() => undefined);
    tree.copied?.(info.size);
  }
  return 0;
}

interface Walk {
  // whether an entry is part of the copy; `false` for a folder still visits it when something inside is kept
  wanted: (abs: string, entry: Dirent) => boolean;
  keepInside: (abs: string) => boolean;
}

// A second server from an existing one: its files, settings and mods, with ports of its own. The row of the new server
// exists from the beginning but counts as "installing" until the last file is in place, so it can neither be started
// nor deleted meanwhile; a copy that fails disappears completely.
export class CloneService {
  private readonly jobs = new Map<string, CloneJob>();
  private readonly running = new Set<Promise<void>>();
  private readonly starting = new Set<string>();
  private readonly logger: Logger;
  private readonly freeSpace: FreeSpaceReader;
  private stopped = false;

  constructor(private readonly options: CloneServiceOptions) {
    this.logger = options.logger ?? silentLogger;
    this.freeSpace = options.freeSpace ?? freeBytes;
  }

  job(serverId: string): CloneJob | null {
    return this.jobs.get(serverId) ?? null;
  }

  isBusy(serverId: string): boolean {
    return this.starting.has(serverId) || this.jobs.get(serverId)?.status === 'running';
  }

  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running]);
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    await this.idle();
  }

  // Half copies of a run that ended in the middle of it. The original was only read.
  async recoverInterrupted(): Promise<number> {
    let removed = 0;
    for (const entry of await readdir(this.options.serversDir, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || !UUID_NAME.test(entry.name)) continue;
      const marker = path.join(this.options.serversDir, entry.name, MARKER);
      if ((await lstat(marker).catch(() => null))?.isFile() !== true) continue;
      const row = (await this.options.db.select().from(servers).where(eq(servers.id, entry.name)))[0];
      if (row !== undefined && row.installState !== 'installing') {
        await unlink(marker);
        continue;
      }
      // as in discard(): the row now, the marker last
      await this.options.db.transaction((tx) => tx.delete(servers).where(eq(servers.id, entry.name)));
      const dir = this.serverDir(entry.name);
      const names = (await readdir(dir)).filter((name) => name !== MARKER);
      this.options.leftovers.add(this.options.serversDir, ...names.map((name) => path.join(dir, name)), dir);
      removed++;
    }
    return removed;
  }

  async preview(serverId: string): Promise<ClonePreview> {
    const server = await this.row(serverId);
    const dir = this.serverDir(serverId);
    const [all, withoutWorld] = [await this.walkOf(server, dir, true), await this.walkOf(server, dir, false)];
    const totalBytes = await this.sizeOf(dir, all);
    return { totalBytes, worldBytes: Math.max(0, totalBytes - (await this.sizeOf(dir, withoutWorld))), freeBytes: await this.freeSpace(this.options.serversDir) };
  }

  // Checks the request and creates the row; the files are copied in the background, `job` tells how far it is.
  async start(serverId: string, input: CloneServerInput): Promise<CloneJob> {
    if (this.isBusy(serverId)) throw new AppError(409, 'CLONE_IN_PROGRESS', 'This server is already being copied.');
    this.options.lock.assertFree(serverId);
    this.starting.add(serverId);
    try {
      const source = await this.row(serverId);
      this.assertReady(source);
      const adapter = this.options.games.forServer(source);
      adapter.checkName?.(source, input.name);
      const id = randomUUID();
      const job: CloneJob = {
        serverId,
        cloneId: id,
        cloneName: input.name,
        status: 'running',
        copiedBytes: 0,
        totalBytes: 0,
        warnings: [],
        warningRefs: [],
        error: null,
        errorRef: null,
      };
      // the marker comes first: from here on, whatever is left over is recognised as half a copy
      await mkdir(this.serverDir(id), { recursive: true });
      try {
        await writeFile(path.join(this.serverDir(id), MARKER), `${serverId}\n`);
        // one at a time, so two copies never pick the same free ports
        await this.options.lock.run('clone-ports', () => this.insertRow(id, source, adapter, input.name));
      } catch (error) {
        await this.discard(id);
        throw error;
      }
      this.options.bus.emit({ type: 'server.changed', serverId: id, reason: 'created' });
      this.jobs.set(serverId, job);
      const work = this.run(job, adapter, input).finally(() => this.running.delete(work));
      this.running.add(work);
      return job;
    } finally {
      this.starting.delete(serverId);
    }
  }

  private async insertRow(id: string, source: Server, adapter: GameAdapter, name: string): Promise<void> {
    const others = await this.options.db.select().from(servers);
    const now = new Date();
    // the ports a new server of this game would get; everything else is taken from the original
    const fresh = adapter.createColumns === undefined ? null : await adapter.createColumns({ game: source.game, name: 'Copy' }, others);
    await this.options.db.transaction((tx) =>
      tx.insert(servers).values({
        ...source,
        id,
        name,
        port: fresh === null ? nextMinecraftPort(others) : (fresh.port ?? source.port),
        gameSettings: fresh?.gameSettings === undefined ? source.gameSettings : withPortsOf(source.gameSettings, fresh.gameSettings),
        installState: 'installing',
        installError: null,
        installErrorRef: null,
        // two servers that start, restart and back up at the same time are not what a copy is for
        autoStart: false,
        restartSchedule: null,
        idleStopMinutes: null,
        backupIntervalHours: null,
        backupScheduleSince: null,
        backupCalendar: null,
        lastStartedAt: null,
        lastExitCode: null,
        createdAt: now,
        updatedAt: now,
      }),
    );
  }

  // The new server is locked as well: its row is visible already, and a change would get in the way of the copy
  private run(job: CloneJob, adapter: GameAdapter, input: CloneServerInput): Promise<void> {
    return this.options.lock.run(job.cloneId, () => this.copy(job, adapter, input));
  }

  private async copy(job: CloneJob, adapter: GameAdapter, input: CloneServerInput): Promise<void> {
    const dir = this.serverDir(job.cloneId);
    const sourceDir = this.serverDir(job.serverId);
    try {
      // the original is locked while it is read, so it cannot start, be restored or be changed in the meantime
      await this.options.lock.run(job.serverId, async () => {
        this.assertGoing();
        const source = await this.row(job.serverId);
        this.assertReady(source);
        const walk = await this.walkOf(source, sourceDir, input.world);
        job.totalBytes = await this.sizeOf(sourceDir, walk);
        await assertFreeSpace(this.freeSpace, dir, job.totalBytes + RESERVE_BYTES, 'server-copy');
        const links = await this.copyTree(job, sourceDir, dir, walk);
        if (links > 0) this.warn(job, msg('CLONE_WARN_LINKS', { count: links }));
        await adapter.afterClone?.(await this.row(job.cloneId), dir, { server: source, dir: sourceDir });
        await this.copyMods(job.serverId, job.cloneId);
      });
      await this.options.db.transaction((tx) => tx.update(servers).set({ installState: 'installed', updatedAt: new Date() }).where(eq(servers.id, job.cloneId)));
      // complete from here on; a marker that stays is removed at the next start of WorldFoundry
      await unlink(path.join(dir, MARKER)).catch((error: unknown) => this.logger.warn({ err: error, serverId: job.cloneId }, 'The marker of a server copy could not be removed'));
      job.status = 'done';
      this.options.bus.emit({ type: 'server.changed', serverId: job.cloneId, reason: 'updated' });
    } catch (cause) {
      const error = lockedFileError(cause) ?? cause;
      const failure = this.stopped ? msg('CLONE_STOPPED') : errorMsg(error, msg('UNEXPECTED_ERROR'));
      if (!(error instanceof AppError) && !this.stopped) this.logger.error({ err: error, serverId: job.serverId }, 'Copying a server failed');
      await this.discard(job.cloneId).catch((leftover: unknown) => this.logger.error({ err: leftover, serverId: job.cloneId }, 'Half a server copy could not be removed'));
      job.error = failure.text;
      job.errorRef = failure.ref;
      job.status = 'failed';
      this.options.bus.emit({ type: 'server.changed', serverId: job.cloneId, reason: 'deleted' });
    }
  }

  // The row goes first: without it nothing can be started, and a folder that stays is found again by its marker.
  private async discard(id: string): Promise<void> {
    await this.options.db.transaction((tx) => tx.delete(servers).where(eq(servers.id, id)));
    const dir = this.serverDir(id);
    for (const entry of await readdir(dir).catch(() => [])) {
      if (entry !== MARKER) await rm(path.join(dir, entry), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }

  // ---- files ----------------------------------------------------------------------------------

  private async walkOf(server: Server, dir: string, world: boolean): Promise<Walk> {
    const adapter = this.options.games.forServer(server);
    const logs = adapter.logSources?.(server, dir) ?? [];
    const { leaveOut, keep } = world ? { leaveOut: [], keep: [] } : await worldPaths(adapter, server, dir);
    if (!world) leaveOut.push(...(adapter.unusedWorlds?.(server, dir) ?? []));
    return {
      wanted: (abs, entry) => {
        const name = entry.name;
        if (path.dirname(abs) === dir && (LEFT_OUT_AT_ROOT.has(name) || STAGING.test(name))) return false;
        if (leftOut(name, entry.isDirectory())) return false;
        if (keep.some((kept) => inside(kept, abs))) return true;
        if (leaveOut.some((root) => inside(root, abs))) return false;
        return !(entry.isFile() && logs.some((source) => isLog(source, abs)));
      },
      keepInside: (abs) => keep.some((file) => inside(abs, file)),
    };
  }

  private async entriesOf(abs: string, walk: Walk, entries = readdir(abs, { withFileTypes: true })): Promise<{ abs: string; entry: Dirent }[]> {
    return (await entries)
      .map((entry) => ({ abs: path.join(abs, entry.name), entry }))
      .filter((item) => walk.wanted(item.abs, item.entry) || (item.entry.isDirectory() && walk.keepInside(item.abs)));
  }

  // The preview also measures running servers, where files come and go: what is gone counts nothing
  private async sizeOf(abs: string, walk: Walk): Promise<number> {
    let total = 0;
    for (const item of await this.entriesOf(abs, walk, readdir(abs, { withFileTypes: true }).catch(gone([])))) {
      if (item.entry.isDirectory()) total += await this.sizeOf(item.abs, walk);
      else if (item.entry.isFile()) total += (await lstat(item.abs).catch(gone({ size: 0 }))).size;
    }
    return total;
  }

  private async copyTree(job: CloneJob, root: string, targetRoot: string, walk: Walk): Promise<number> {
    const tree: TreeCopy = { root, targetRoot, entriesOf: (abs) => this.entriesOf(abs, walk), assertGoing: () => this.assertGoing(), copied: (bytes) => (job.copiedBytes += bytes) };
    return copyFolder(tree, root, targetRoot);
  }

  // The mod list of a Minecraft server with new ids. A file that was not copied (a link) drops out at the next scan
  private async copyMods(sourceId: string, cloneId: string): Promise<void> {
    const rows: Mod[] = await this.options.db.select().from(mods).where(eq(mods.serverId, sourceId));
    if (rows.length === 0) return;
    const ids = new Map(rows.map((row) => [row.id, randomUUID()]));
    const dependencies = (await this.options.db.select({ dependency: modDependencies }).from(modDependencies).innerJoin(mods, eq(mods.id, modDependencies.modId)).where(eq(mods.serverId, sourceId))).map(
      (row) => row.dependency,
    );
    await this.options.db.transaction(async (tx) => {
      for (const row of rows) await tx.insert(mods).values({ ...row, id: ids.get(row.id) as string, serverId: cloneId });
      for (const { id: _id, ...dependency } of dependencies) {
        await tx.insert(modDependencies).values({
          ...dependency,
          modId: ids.get(dependency.modId) as string,
          dependsOnModId: dependency.dependsOnModId === null ? null : (ids.get(dependency.dependsOnModId) ?? null),
        });
      }
    });
  }

  // ---- checks ---------------------------------------------------------------------------------

  private warn(job: CloneJob, warning: Msg): void {
    job.warnings.push(warning.text);
    job.warningRefs.push(warning.ref);
  }

  private assertGoing(): void {
    if (this.stopped) throw new AppError(503, 'CLONE_STOPPED', msg('CLONE_STOPPED').text);
  }

  private assertReady(server: Server): void {
    if (this.options.manager.isRunning(server.id)) throw new AppError(409, 'SERVER_RUNNING', 'The server is running. Please stop it first.');
    if (this.options.install.isBusy(server.id) || server.installState === 'installing') throw new AppError(409, 'INSTALL_IN_PROGRESS', 'The installation is already running.');
    if (server.installState !== 'installed') throw new AppError(409, 'SERVER_NOT_INSTALLED', 'The server is not installed yet.');
    if (this.options.backups.isBusy(server.id)) throw new AppError(409, 'BACKUP_IN_PROGRESS', 'A backup is currently running for this server.');
    if (this.options.isBusy?.(server.id) === true) throw new AppError(409, 'SERVER_BUSY', 'Another task is changing this server right now. Please try again when it has ended.');
  }

  private async row(serverId: string): Promise<Server> {
    const row = (await this.options.db.select().from(servers).where(eq(servers.id, serverId)))[0];
    if (row === undefined) throw new AppError(404, 'SERVER_NOT_FOUND', 'The server was not found.');
    return row;
  }

  private serverDir(serverId: string): string {
    return path.join(this.options.serversDir, serverId);
  }
}

const gone =
  <T>(instead: T) =>
  (error: NodeJS.ErrnoException): T => {
    if (error.code === 'ENOENT') return instead;
    throw error;
  };

function isLog(source: LogSource, abs: string): boolean {
  if (!source.match.test(path.basename(abs))) return false;
  const folder = path.relative(source.dir, path.dirname(abs));
  if (folder === '') return true;
  if (folder.startsWith('..') || path.isAbsolute(folder)) return false;
  return folder.split(path.sep).length <= (source.depth ?? 0);
}
