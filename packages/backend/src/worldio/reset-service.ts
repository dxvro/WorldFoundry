import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { BackupService } from '../backups/service.js';
import type { WorldResetResponse } from '../contract.js';
import type { Db } from '../db/client.js';
import { servers, type Server } from '../db/schema.js';
import type { GameAdapters } from '../games/adapters.js';
import { inside, worldPaths } from '../games/world-paths.js';
import { AppError, errorMsg } from '../http/errors.js';
import { renameWithRetry } from '../lib/fs-retry.js';
import type { KeyedLock } from '../lib/keyed-lock.js';
import type { Leftovers } from '../lib/leftovers.js';
import { silentLogger, type Logger } from '../lib/logger.js';
import { readServerText, removeFromServer } from '../lib/server-files.js';
import { msg } from '../messages.js';
import { rethrowFsError } from '../mods/fs-errors.js';
import type { ProcessManager } from '../process/manager.js';

// no default: whoever resets a world says whether it is backed up first
export const ResetWorldSchema = z.object({ backup: z.boolean() }).strict();

// Both lie directly in the server folder. OLD holds a world whose reset is not complete, maybe its only copy: it is put
// back and never deleted. Once everything is moved, one rename turns it into DONE, which is only waste.
const OLD = '.reset-old-';
const DONE = '.reset-done-';
// in the OLD folder: where its entries "0", "1", ... came from, relative to the server folder
const JOURNAL = 'moves.json';
const JournalSchema = z.array(z.string().min(1)).max(100_000);

export interface WorldResetServiceOptions {
  db: Db;
  serversDir: string;
  lock: KeyedLock;
  // deletes what an interrupted run left behind, after the start
  leftovers: Leftovers;
  games: GameAdapters;
  backups: BackupService;
  manager: ProcessManager;
  // another task (installation, backup, import, copy, version change) that works on this server
  busy: (serverId: string) => AppError | null;
  logger?: Logger;
}

const kindOf = (file: string) => lstat(file).catch(() => null);

// Removes the world of a stopped server, so the game creates a new one at the next start. Program, settings, mods and
// backups stay.
export class WorldResetService {
  private readonly running = new Set<string>();
  private readonly logger: Logger;

  constructor(private readonly options: WorldResetServiceOptions) {
    this.logger = options.logger ?? silentLogger;
  }

  // an update waits for it
  get busy(): boolean {
    return this.running.size > 0;
  }

  isBusy(serverId: string): boolean {
    return this.running.has(serverId);
  }

  async reset(serverId: string, backup: boolean): Promise<WorldResetResponse> {
    const { lock } = this.options;
    lock.assertFree(serverId);
    this.assertNotBusy(serverId);
    // From here on everything else that works on the world is refused. Checked first and without an await in between: a
    // running task must not be shut out of its own next step, such as the start after a backup.
    const release = lock.claim(serverId, () => new AppError(409, 'WORLD_RESET_IN_PROGRESS', 'The world of this server is being reset. Please try again when that is done.'));
    this.running.add(serverId);
    try {
      await this.readyRow(serverId);
      return await lock.run(serverId, () => this.resetLocked(serverId, backup));
    } finally {
      release();
      this.running.delete(serverId);
    }
  }

  private assertNotBusy(serverId: string): void {
    const busy = this.options.busy(serverId);
    if (busy !== null) throw busy;
  }

  private async resetLocked(serverId: string, backup: boolean): Promise<WorldResetResponse> {
    const { manager, backups, games } = this.options;
    const server = await this.readyRow(serverId);
    this.assertNotBusy(serverId);
    const dir = path.join(this.options.serversDir, serverId);
    const adapter = games.forServer(server);
    const { leaveOut, keep } = await worldPaths(adapter, server, dir);
    for (const root of leaveOut) await assertOwnPath(dir, root);
    const parts = (await Promise.all(leaveOut.map((root) => movable(root, keep)))).flat();
    if (!(await Promise.all(parts.map(holdsFiles))).includes(true)) throw noWorld();

    manager.announce(serverId, msg('WORLD_RESETTING'));
    try {
      const safety = backup ? await backups.safetyBackupLocked(serverId, msg('BACKUP_NOTE_BEFORE_RESET')) : null;
      // nothing the backup could hold: what the user wanted to keep must not go without one
      if (backup && safety === null) throw noWorld();
      const waste = await this.moveAside(dir, parts);
      await adapter.afterReset?.(server, dir).catch((error: unknown) => this.logger.warn({ err: error, serverId }, 'The settings could not be adapted to the new world after a reset'));
      manager.announce(serverId, msg('WORLD_RESET_DONE'));
      await remove(waste).catch((error: unknown) => this.logger.warn({ err: error, serverId }, 'The data of a reset world could not be removed; it is removed at the next start of WorldFoundry'));
      return { safety };
    } catch (error) {
      manager.announce(serverId, msg('WORLD_RESET_FAILED_REASON', { reason: errorMsg(error, msg('UNEXPECTED_ERROR')) }));
      throw error;
    }
  }

  // Only renames, and all or nothing. Returns the folder that may be deleted.
  private async moveAside(dir: string, parts: string[]): Promise<string> {
    const id = randomUUID();
    const old = path.join(dir, `${OLD}${id}`);
    const done = path.join(dir, `${DONE}${id}`);
    const moved: Array<{ from: string; to: string }> = [];
    try {
      await mkdir(old);
      await writeFile(path.join(old, JOURNAL), JSON.stringify(parts.map((part) => path.relative(dir, part))), { flush: true });
      for (const [index, from] of parts.entries()) {
        const to = path.join(old, String(index));
        await renameWithRetry(from, to);
        moved.push({ from, to });
      }
      await renameWithRetry(old, done);
      return done;
    } catch (error) {
      let complete = true;
      for (const { from, to } of moved.reverse()) {
        await renameWithRetry(to, from).catch((failure: unknown) => {
          complete = false;
          this.logger.error({ err: failure, dir, from }, 'A part of the world could not be put back after a failed reset; it is tried again at the next start of WorldFoundry');
        });
      }
      if (complete) await remove(old).catch(() => undefined);
      rethrowFsError(error, path.basename(dir));
    }
  }

  // After a crash: a reset that was not complete is taken back, a complete one loses its waste. Runs before any server
  // is started. Returns how many worlds were put back.
  async recoverInterrupted(): Promise<number> {
    let restored = 0;
    for (const { id } of await this.options.db.select({ id: servers.id }).from(servers)) {
      const dir = path.join(this.options.serversDir, id);
      for (const entry of await readdir(dir).catch(() => [])) {
        const folder = path.join(dir, entry);
        if (entry.startsWith(DONE)) this.options.leftovers.add(dir, folder);
        else if (entry.startsWith(OLD)) {
          try {
            if (await putBack(dir, folder)) restored++;
            // only reached when nothing of the world is in there any more
            this.options.leftovers.add(dir, folder);
          } catch (error) {
            this.logger.warn({ err: error, serverId: id, entry }, 'An interrupted world reset left behind a folder with the old data. It is not deleted automatically.');
          }
        }
      }
    }
    return restored;
  }

  private async readyRow(serverId: string): Promise<Server> {
    const row = (await this.options.db.select().from(servers).where(eq(servers.id, serverId)))[0];
    if (row === undefined) throw new AppError(404, 'SERVER_NOT_FOUND', 'The server was not found.');
    if (this.options.manager.isRunning(serverId)) throw new AppError(409, 'SERVER_RUNNING', 'The server is running. Please stop it first before its world is reset.');
    if (row.installState !== 'installed') throw new AppError(409, 'SERVER_NOT_INSTALLED', 'The server is not installed yet.');
    return row;
  }
}

const noWorld = (): AppError => new AppError(409, 'WORLD_RESET_NO_WORLD', 'This server has no world yet, so there is nothing to reset.');

const remove = (folder: string): Promise<void> => removeFromServer(path.dirname(folder), folder);

// Refuses a world outside the server folder, also behind a link: other servers or games may use it as well (all
// Satisfactory servers of a Windows account share one folder), and deleting the link would leave the world behind.
async function assertOwnPath(dir: string, target: string): Promise<void> {
  // path.relative resolves both, so neither a trailing slash nor the case on Windows matters below
  const relative = path.relative(dir, target);
  let own = inside(dir, target) && relative !== '';
  let current = path.resolve(dir);
  // the server folder itself first: the files of a linked one are not in the care of WorldFoundry (deleting such a
  // server removes only the link)
  for (const name of own ? ['', ...relative.split(path.sep)] : []) {
    current = path.join(current, name);
    if ((await kindOf(current))?.isSymbolicLink() === true) own = false;
  }
  if (!own) {
    throw new AppError(409, 'WORLD_RESET_SHARED', 'The world of this server lies outside its own folder or behind a link, where others may use it too. It cannot be reset here.');
  }
}

// The largest parts of `target` that hold nothing to keep, so what is kept is never moved at all
async function movable(target: string, keep: readonly string[]): Promise<string[]> {
  const info = await kindOf(target);
  if (info === null || keep.some((kept) => inside(kept, target))) return [];
  if (!info.isDirectory() || !keep.some((kept) => inside(target, kept))) return [target];
  return (await Promise.all((await readdir(target)).map((name) => movable(path.join(target, name), keep)))).flat();
}

// empty folders, as an installation prepares them, are no world
async function holdsFiles(target: string): Promise<boolean> {
  if ((await kindOf(target))?.isDirectory() !== true) return true;
  for (const name of await readdir(target)) if (await holdsFiles(path.join(target, name))) return true;
  return false;
}

// false: the folder held nothing, the crash was before the first move
async function putBack(dir: string, old: string): Promise<boolean> {
  const left = (await readdir(old)).filter((name) => name !== JOURNAL);
  if (left.length > 0) {
    const journal = JournalSchema.parse(JSON.parse(await readServerText(dir, path.join(old, JOURNAL))));
    const moves = left.map((name) => {
      const origin = /^\d+$/.test(name) ? journal[Number(name)] : undefined;
      if (origin === undefined) throw new Error(`Unknown entry ${name}`);
      return { from: path.join(old, name), to: path.resolve(dir, origin) };
    });
    // something new in one of the places: two worlds must not be mixed
    for (const { to } of moves) {
      await assertOwnPath(dir, to);
      if ((await kindOf(to)) !== null) throw new Error(`${to} exists again`);
    }
    for (const { from, to } of moves) await renameWithRetry(from, to);
  }
  return left.length > 0;
}
