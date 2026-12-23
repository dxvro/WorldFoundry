import { eq } from 'drizzle-orm';
import { lstat, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { ProgramUpdateInfo } from '../contract.js';
import type { Db } from '../db/client.js';
import type { InstallState } from '../db/enums.js';
import { servers, type Server } from '../db/schema.js';
import type { EventBus } from '../events/bus.js';
import { AppError, errorMsg } from '../http/errors.js';
import type { KeyedLock } from '../lib/keyed-lock.js';
import { appendServerFile, readServerFile, removeFromServer, writeServerFile } from '../lib/server-files.js';
import { msg, refOf, serializeRef, textOf, type Msg, type Text } from '../messages.js';
import { silentLogger, type Logger } from '../lib/logger.js';
import type { ServerRuntimeGuard } from '../mods/runtime-guard.js';
import type { GameAdapters } from '../games/adapters.js';
import type { ConfigFile } from '../games/types.js';
import { INSTALL_LOG_FILE, countLogLines } from './install-log.js';

export { INSTALL_LOG_FILE };
const MAX_ERROR_LENGTH = 3000;
const CHECK_TIMEOUT_MS = 20_000;

interface SavedFile {
  root: string;
  file: string;
  content: Buffer;
}

// A file that leads out of the server folder is left out: nothing here can write it back either
async function readFiles(dir: string, paths: readonly ConfigFile[]): Promise<SavedFile[]> {
  const files: SavedFile[] = [];
  for (const { file, root = dir } of paths) {
    const content = await readServerFile(root, file).catch(() => null);
    if (content !== null) files.push({ root, file, content });
  }
  return files;
}

export interface InstallServiceOptions {
  db: Db;
  serversDir: string;
  lock: KeyedLock;
  bus: EventBus;
  games: GameAdapters;
  guard: ServerRuntimeGuard;
  // a backup of the world and the configuration before an update; called while the server lock is held
  safetyBackup?: (serverId: string, note: Msg) => Promise<unknown>;
  // why an update has to wait: a backup, a restore, an import or a copy of the server is running
  busy?: (serverId: string) => AppError | null;
  logger?: Logger;
}

const notFound = (): AppError => new AppError(404, 'SERVER_NOT_FOUND', 'The server was not found.');

// Appends to install.log and mirrors every physical line as an event carrying its line number, so a reader
// that loads the file and listens to events can merge both without duplicates or gaps.
class LogFile {
  private chain: Promise<void> = Promise.resolve();

  private constructor(
    private readonly dir: string,
    private readonly bus: EventBus,
    private readonly serverId: string,
    private seq: number,
  ) {}

  static async open(dir: string, bus: EventBus, serverId: string): Promise<LogFile> {
    // A link or a pipe the game put there would swallow the log or lead it elsewhere, also a file with a second name;
    // it makes room for a real file.
    // Nothing here may stop an installation: it has not begun to report its errors yet.
    const file = path.join(dir, INSTALL_LOG_FILE);
    const info = await lstat(file).catch(() => null);
    if (info !== null && !info.isDirectory() && (!info.isFile() || info.nlink > 1)) await rm(file, { force: true }).catch(() => undefined);
    return new LogFile(dir, bus, serverId, await countLogLines(dir).catch(() => 0));
  }

  write(line: string): void {
    for (const part of line.split(/\r?\n/)) {
      const time = Date.now();
      this.bus.emit({ type: 'install.log', serverId: this.serverId, line: part, seq: this.seq++, time });
      const text = `${new Date(time).toISOString()} ${part}\n`;
      this.chain = this.chain.then(() => appendServerFile(this.dir, path.join(this.dir, INSTALL_LOG_FILE), text)).catch(() => undefined);
    }
  }

  flush(): Promise<void> {
    return this.chain;
  }
}

export class InstallService {
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly abort = new AbortController();
  private readonly logger: Logger;

  constructor(private readonly options: InstallServiceOptions) {
    this.logger = options.logger ?? silentLogger;
  }

  isBusy(serverId: string): boolean {
    return this.jobs.has(serverId);
  }

  // resolves once every queued or running installation has ended
  async idle(): Promise<void> {
    while (this.jobs.size > 0) await Promise.allSettled([...this.jobs.values()]);
  }

  async shutdown(timeoutMs = 10_000): Promise<void> {
    this.abort.abort();
    await Promise.race([this.idle(), new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref())]);
  }

  // anything still marked "installing" at boot was cut off by a crash or restart
  async recoverInterrupted(): Promise<number> {
    const stuck = await this.options.db.select({ id: servers.id }).from(servers).where(eq(servers.installState, 'installing'));
    if (stuck.length === 0) return 0;
    await this.options.db.transaction((tx) =>
      tx
        .update(servers)
        .set({ installState: 'failed', installError: msg('INSTALL_INTERRUPTED_SHUTDOWN').text, installErrorRef: serializeRef(msg('INSTALL_INTERRUPTED_SHUTDOWN').ref), updatedAt: new Date() })
        .where(eq(servers.installState, 'installing')),
    );
    return stuck.length;
  }

  // Validates and queues the job; the installation itself runs in the background.
  async enqueue(serverId: string, options: { checkJava: boolean }): Promise<void> {
    await this.queue(
      serverId,
      () => this.validate(serverId, options),
      () => this.execute(serverId),
    );
  }

  private async queue(serverId: string, validate: () => Promise<void>, execute: () => Promise<void>): Promise<void> {
    if (this.jobs.has(serverId)) throw new AppError(409, 'INSTALL_IN_PROGRESS', 'The installation is already running.');
    this.options.lock.assertFree(serverId);
    // reserved before the first await, so a concurrent call cannot pass the same checks
    let release: () => void = () => undefined;
    this.jobs.set(
      serverId,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    let queued = false;
    try {
      await validate();
      const job: Promise<void> = this.options.lock
        .run(serverId, execute)
        .catch((error: unknown) => this.logger.error({ err: error, serverId }, 'Installation: unexpected error'))
        .finally(() => {
          if (this.jobs.get(serverId) === job) this.jobs.delete(serverId);
        });
      this.jobs.set(serverId, job);
      queued = true;
    } finally {
      if (!queued) this.jobs.delete(serverId);
      release();
    }
  }

  // Runs the installation synchronously while the caller already holds the server lock (used by modpack updates
  // when the loader or Minecraft version changes so a failure can roll the whole update back).
  async runLocked(serverId: string, options: { checkJava: boolean; skipModpack?: boolean }): Promise<void> {
    if (this.jobs.has(serverId)) throw new AppError(409, 'INSTALL_IN_PROGRESS', 'The installation is already running.');
    let release: () => void = () => undefined;
    const job = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.jobs.set(serverId, job);
    try {
      await this.validate(serverId, options);
      await this.execute(serverId, { throwOnError: true, ...(options.skipModpack === undefined ? {} : { skipModpack: options.skipModpack }) });
    } finally {
      if (this.jobs.get(serverId) === job) this.jobs.delete(serverId);
      release();
    }
  }

  // What is installed and whether an update in place is possible; `check` also asks the publisher for the newest version
  // where that is cheap (Terraria).
  async programInfo(serverId: string, check: boolean): Promise<ProgramUpdateInfo> {
    const server = await this.row(serverId);
    const support = this.options.games.forServer(server).programUpdate;
    if (support === undefined) return { supported: false, version: null, updatedAt: null, canCheck: false, latest: null };
    const installed = await support.installed(server, this.serverDir(serverId));
    const latest = check && support.latest !== undefined ? await support.latest(AbortSignal.any([this.abort.signal, AbortSignal.timeout(CHECK_TIMEOUT_MS)]), server) : null;
    return { supported: true, version: installed.version, updatedAt: installed.updatedAt?.toISOString() ?? null, canCheck: support.latest !== undefined, latest };
  }

  // Updates the program of an installed server in its folder: an optional backup first, then the installation of the
  // game runs again over the files. Runs in the background like an installation, with the same progress and log.
  async update(serverId: string, options: { backup: boolean }): Promise<void> {
    await this.queue(
      serverId,
      () => this.validateUpdate(serverId),
      () => this.executeUpdate(serverId, options),
    );
  }

  private async row(serverId: string): Promise<Server> {
    const server = (await this.options.db.select().from(servers).where(eq(servers.id, serverId)))[0];
    if (server === undefined) throw notFound();
    return server;
  }

  private async validateUpdate(serverId: string): Promise<void> {
    const server = await this.row(serverId);
    const adapter = this.options.games.forServer(server);
    if (adapter.programUpdate === undefined) {
      throw new AppError(409, 'UPDATE_NOT_SUPPORTED', 'This game has no update in place. A Minecraft server is moved to another version in its configuration.');
    }
    if (this.options.guard.isRunning(serverId)) throw new AppError(409, 'SERVER_RUNNING', 'The server is running. Please stop it first before it is updated.');
    if (server.installState === 'installing') throw new AppError(409, 'INSTALL_IN_PROGRESS', 'The installation is already running.');
    if (server.installState !== 'installed') throw new AppError(409, 'SERVER_NOT_INSTALLED', 'The server is not installed yet.');
    this.assertFree(serverId);
    await adapter.validateInstall(server, { checkJava: false });
  }

  private assertFree(serverId: string): void {
    const reason = this.options.busy?.(serverId) ?? null;
    if (reason !== null) throw reason;
  }

  private async executeUpdate(serverId: string, options: { backup: boolean }): Promise<void> {
    const server = (await this.options.db.select().from(servers).where(eq(servers.id, serverId)))[0];
    if (server === undefined) return;
    const adapter = this.options.games.forServer(server);
    const support = adapter.programUpdate;
    if (support === undefined) return;
    const dir = this.serverDir(serverId);
    const log = await LogFile.open(dir, this.options.bus, serverId);
    log.write(`=== Update of ${adapter.installTitle(server)} started ===`);
    // until the files are touched, a failure leaves the server exactly as it was
    let untouched = true;
    let files: SavedFile[] = [];
    try {
      // the state may have changed while the job waited for the lock (a planned start, a restore)
      if (server.installState !== 'installed') throw new AppError(409, 'SERVER_NOT_INSTALLED', 'The server is not installed yet.');
      if (this.options.guard.isRunning(serverId)) throw new AppError(409, 'SERVER_RUNNING', 'The server is running. Please stop it first before it is updated.');
      this.assertFree(serverId);
      await adapter.checkInstallFolder(server, dir);
      await this.setState(serverId, 'installing', null);
      if (options.backup && this.options.safetyBackup !== undefined) {
        this.progress(serverId, 'backup', null, msg('INSTALL_STEP_BACKUP'));
        log.write('Creating a backup before the update');
        await this.options.safetyBackup(serverId, msg('BACKUP_NOTE_BEFORE_UPDATE'));
      }
      this.abort.signal.throwIfAborted();
      // the backup can take a while
      await adapter.checkInstallFolder(server, dir);
      files = await readFiles(dir, adapter.configFiles?.(server, dir) ?? []);
      untouched = false;
      const result = await adapter.install(server, {
        dir,
        signal: this.abort.signal,
        log: (line) => log.write(line),
        progress: (phase, percent, message) => this.progress(serverId, phase, percent, message),
      });
      await this.restoreFiles(files, serverId, log);
      await this.setState(serverId, 'installed', null, result);
      this.progress(serverId, 'done', 100, msg('INSTALL_DONE'));
      log.write('=== Update finished ===');
    } catch (error) {
      const failure = this.describe(error);
      this.logger.error({ err: error, serverId }, 'Update failed');
      log.write(`ERROR: ${failure.text}`);
      await this.restoreFiles(files, serverId, log);
      // With a complete program the server stays installed and can be started; the error is shown next to the update.
      // Otherwise the state is "failed", and the normal "try again" runs the installation over the same folder.
      const usable = server.installState === 'installed' && (untouched || (await support.usable(dir, server).catch(() => false)));
      await this.setState(serverId, usable ? 'installed' : server.installState === 'installed' ? 'failed' : server.installState, failure).catch((stateError: unknown) =>
        this.logger.error({ err: stateError, serverId }, 'The failure status could not be saved'),
      );
    } finally {
      await removeFromServer(dir, path.join(dir, '.tmp')).catch(() => undefined);
      await log.flush();
    }
  }

  // The settings files belong to the user. No installation should touch them; should one do it anyway, they come back.
  private async restoreFiles(files: readonly SavedFile[], serverId: string, log: LogFile): Promise<void> {
    for (const { root, file, content } of files) {
      const now = await readServerFile(root, file).catch(() => null);
      if (now?.equals(content) === true) continue;
      try {
        await writeServerFile(root, file, content);
        log.write(`Kept the settings file ${path.basename(file)}`);
      } catch (error) {
        this.logger.error({ err: error, serverId, file }, 'A settings file could not be written back');
        log.write(`WARNING: the settings file ${path.basename(file)} could not be written back`);
      }
    }
  }

  private async validate(serverId: string, options: { checkJava: boolean }): Promise<void> {
    const server = (await this.options.db.select().from(servers).where(eq(servers.id, serverId)))[0];
    if (server === undefined) throw notFound();
    if (this.options.guard.isRunning(serverId)) {
      throw new AppError(409, 'SERVER_RUNNING', 'The server is running. Please stop it first before it is reinstalled.');
    }
    if (server.installState === 'installing') {
      throw new AppError(409, 'INSTALL_IN_PROGRESS', 'The installation is already running.');
    }
    if (server.installState === 'installed') {
      throw new AppError(409, 'ALREADY_INSTALLED', 'The server is already installed.');
    }
    await this.options.games.forServer(server).validateInstall(server, options);
  }

  private serverDir(serverId: string): string {
    return path.join(this.options.serversDir, serverId);
  }

  private async setState(serverId: string, installState: InstallState, failure: Msg | null, extra: Partial<Server> = {}): Promise<void> {
    const installError = failure === null ? null : failure.text;
    const installErrorRef = failure === null ? null : failure.ref;
    await this.options.db.transaction((tx) =>
      tx
        .update(servers)
        .set({ installState, installError, installErrorRef: serializeRef(installErrorRef), updatedAt: new Date(), ...extra })
        .where(eq(servers.id, serverId)),
    );
    this.options.bus.emit({ type: 'install.state', serverId, installState, installError, installErrorRef });
  }

  private progress(serverId: string, phase: string, percent: number | null, message: Text): void {
    this.options.bus.emit({ type: 'install.progress', serverId, phase, percent, message: textOf(message), messageRef: refOf(message) });
  }

  private async execute(serverId: string, options: { throwOnError?: boolean; skipModpack?: boolean } = {}): Promise<void> {
    const server = (await this.options.db.select().from(servers).where(eq(servers.id, serverId)))[0];
    // the state may have changed while the job waited for the lock
    if (server === undefined || server.installState === 'installed' || this.options.guard.isRunning(serverId)) return;
    const dir = this.serverDir(serverId);
    await mkdir(dir, { recursive: true });
    const log = await LogFile.open(dir, this.options.bus, serverId);
    const adapter = this.options.games.forServer(server);
    log.write(`=== Installation of ${adapter.installTitle(server)} started ===`);
    await this.setState(serverId, 'installing', null);
    // "try again" after an update that failed half-way: the settings are the user's, as with the update itself
    const files = adapter.programUpdate === undefined ? [] : await readFiles(dir, adapter.configFiles?.(server, dir) ?? []);
    try {
      await adapter.checkInstallFolder(server, dir);
      const result = await adapter.install(server, {
        dir,
        signal: this.abort.signal,
        log: (line) => log.write(line),
        progress: (phase, percent, message) => this.progress(serverId, phase, percent, message),
        ...(options.skipModpack === undefined ? {} : { skipModpack: options.skipModpack }),
      });
      await this.restoreFiles(files, serverId, log);
      await this.setState(serverId, 'installed', null, result);
      this.progress(serverId, 'done', 100, msg('INSTALL_DONE'));
      log.write('=== Installation finished ===');
    } catch (error) {
      const failure = this.describe(error);
      this.logger.error({ err: error, serverId }, 'Installation failed');
      log.write(`ERROR: ${failure.text}`);
      await this.restoreFiles(files, serverId, log);
      await this.setState(serverId, 'failed', failure).catch((stateError: unknown) =>
        this.logger.error({ err: stateError, serverId }, 'The failure status could not be saved'),
      );
      if (options.throwOnError === true) throw error;
    } finally {
      await removeFromServer(dir, path.join(dir, '.tmp')).catch(() => undefined);
      await log.flush();
    }
  }

  private describe(error: unknown): Msg {
    const failure = errorMsg(error, msg('INSTALL_UNEXPECTED_ERROR'));
    return failure.text.length > MAX_ERROR_LENGTH ? { text: `${failure.text.slice(0, MAX_ERROR_LENGTH)} ...`, ref: failure.ref } : failure;
  }
}
