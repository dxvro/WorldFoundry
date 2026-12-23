import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath, rm, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Db } from '../db/client.js';
import type { ModUpdateSummary, ServerDto } from '../contract.js';
import { servers, type Server } from '../db/schema.js';
import type { BackupDisposal, BackupService } from '../backups/service.js';
import type { EventBus } from '../events/bus.js';
import type { GameAdapters } from '../games/adapters.js';
import { nextMinecraftPort } from '../games/ports.js';
import { assertGameAvailable, isGameId } from '../games/registry.js';
import { supportsPlayerCount } from '../games/types.js';
import { AppError } from '../http/errors.js';
import type { LoaderCatalog } from '../installer/catalog.js';
import { parseLaunchSpec } from '../installer/launch-spec.js';
import { parseRef } from '../messages.js';
import type { InstallService } from '../installer/service.js';
import type { JavaService } from '../java/service.js';
import type { KeyedLock } from '../lib/keyed-lock.js';
import type { Leftovers } from '../lib/leftovers.js';
import { removeFromServerRaw, rethrowDeleteError } from '../lib/server-files.js';
import { rethrowFsError } from '../mods/fs-errors.js';
import { withdrawEulaFile } from '../process/eula.js';
import type { ProcessManager } from '../process/manager.js';
import { tokenizeArgs } from '../process/tokenize.js';
import { readIcon, removeIcon, writeIcon } from './icon.js';
import { nextRestartOf, parseRestartSchedule, serializeRestartSchedule } from '../restarts/schedule.js';
import { parseModpackRef, type ModpackService, type PreparedPack } from '../modpacks/service.js';
import { CreateServerSchema, MIN_RAM_MB, UpdateServerSchema, type CreateServerInput, type UpdateServerInput } from './schemas.js';

export { CreateServerSchema, MIN_RAM_MB, UpdateServerSchema };
export type { CreateServerInput, ServerDto, UpdateServerInput };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ServerServiceOptions {
  db: Db;
  serversDir: string;
  lock: KeyedLock;
  // deletes what an interrupted run left behind, after the start
  leftovers: Leftovers;
  bus: EventBus;
  catalog: LoaderCatalog;
  java: JavaService;
  install: InstallService;
  manager: ProcessManager;
  backups: BackupService;
  games: GameAdapters;
  // Modrinth modpacks; without it a server cannot be created from a pack
  modpacks?: ModpackService;
  totalMemoryMb?: () => number;
  // the last search for mod updates of a server
  modUpdates?: (serverId: string) => ModUpdateSummary | null;
}

const notFound = (): AppError => new AppError(404, 'SERVER_NOT_FOUND', 'The server was not found.');

export class ServerService {
  constructor(private readonly options: ServerServiceOptions) {}

  private idleStopAvailable(row: Server): boolean {
    try {
      return supportsPlayerCount(this.options.games.forServer(row), row);
    } catch {
      return false;
    }
  }

  private toDto(row: Server): ServerDto {
    const { installErrorRef, ...rest } = row;
    return {
      ...rest,
      installErrorRef: parseRef(installErrorRef),
      launchSpec: parseLaunchSpec(row.launchSpec),
      modpack: parseModpackRef(row.modpack),
      restartSchedule: parseRestartSchedule(row.restartSchedule),
      nextRestartAt: nextRestartOf(row),
      idleStopAvailable: this.idleStopAvailable(row),
      status: this.options.manager.status(row.id),
      modUpdates: this.options.modUpdates?.(row.id) ?? null,
    };
  }

  async list(): Promise<ServerDto[]> {
    const rows = await this.options.db.select().from(servers).orderBy(servers.createdAt);
    return rows.map((row) => this.toDto(row));
  }

  async get(id: string): Promise<ServerDto> {
    return this.toDto(await this.row(id));
  }

  private async row(id: string): Promise<Server> {
    const row = (await this.options.db.select().from(servers).where(eq(servers.id, id)))[0];
    if (row === undefined) throw notFound();
    return row;
  }

  private totalMb(): number {
    return this.options.totalMemoryMb?.() ?? Math.floor(os.totalmem() / (1024 * 1024));
  }

  private assertRam(minRamMb: number, maxRamMb: number): void {
    if (minRamMb > maxRamMb) {
      throw new AppError(422, 'RAM_INVALID', 'The minimum memory must not be larger than the maximum.');
    }
    const total = this.totalMb();
    if (maxRamMb > total) {
      throw new AppError(
        422,
        'RAM_EXCEEDS_SYSTEM',
        `The maximum memory (${maxRamMb} MB) exceeds the available memory of the machine (${total} MB).`,
        { maxRamMb, totalRamMb: total },
      );
    }
  }

  // A server of another game than Minecraft: the adapter checks the request and fills the row.
  async createForGame(raw: unknown): Promise<ServerDto> {
    const gameId = (raw as { game?: unknown } | null)?.game;
    if (!isGameId(gameId) || gameId === 'minecraft') throw new AppError(422, 'GAME_NOT_FOUND', 'The game was not found.');
    const adapter = this.options.games.get(gameId);
    if (adapter.createColumns === undefined) throw new AppError(422, 'GAME_NOT_AVAILABLE', 'Servers for this game cannot be created yet.');
    const others = await this.options.db.select().from(servers);
    const columns = await adapter.createColumns(raw, others);
    const now = new Date();
    const id = randomUUID();
    await this.options.db.transaction((tx) =>
      tx.insert(servers).values({ loader: 'vanilla', mcVersion: '', name: 'Server', ...columns, id, game: gameId, createdAt: now, updatedAt: now }),
    );
    await mkdir(path.join(this.options.serversDir, id), { recursive: true });
    this.options.bus.emit({ type: 'server.changed', serverId: id, reason: 'created' });
    await this.options.install.enqueue(id, { checkJava: false });
    return this.get(id);
  }

  // `prepare` fills the folder of the new server before its installation is queued (a copy of another server);
  // when it fails, the new server is removed again
  async create(input: CreateServerInput, options: { prepare?: (id: string, dir: string) => Promise<void> } = {}): Promise<ServerDto> {
    const game = assertGameAvailable(input.game ?? 'minecraft');
    const minRamMb = input.minRamMb ?? Math.min(1024, input.maxRamMb ?? 1024);
    const maxRamMb = input.maxRamMb ?? Math.max(2048, minRamMb);
    this.assertRam(minRamMb, maxRamMb);

    const id = randomUUID();
    const dir = path.join(this.options.serversDir, id);
    let inserted = false;
    try {
      // a modpack decides the loader and versions; its archive is downloaded now and stays in the folder for the installation
      let pack: PreparedPack | null = null;
      if (input.modpack !== undefined) {
        if (this.options.modpacks === undefined) throw new AppError(422, 'GAME_FEATURE_UNSUPPORTED', 'Modpacks are not available.');
        await mkdir(dir, { recursive: true });
        pack = await this.options.modpacks.prepare(input.modpack.projectId, input.modpack.versionId, dir);
      }
      const loader = pack?.target.loader ?? input.loader;
      const mcVersion = pack?.target.mcVersion ?? input.mcVersion;
      if (loader === undefined || mcVersion === undefined) throw new AppError(400, 'VALIDATION_ERROR', 'A loader and a Minecraft version, or a modpack, are required.');
      const requestedLoaderVersion = pack === null ? (input.loaderVersion ?? null) : pack.target.loaderVersion;

      const plan = await this.options.catalog.resolve(loader, mcVersion, requestedLoaderVersion);
      const port = input.port ?? nextMinecraftPort(await this.options.db.select().from(servers));
      const now = new Date();
      await this.options.db.transaction((tx) =>
        tx.insert(servers).values({
          id,
          name: input.name,
          game: game.id,
          loader,
          mcVersion,
          loaderVersion: plan.loaderVersion,
          requiredJavaMajor: plan.requiredJavaMajor,
          modpack: pack === null ? null : JSON.stringify(pack.ref),
          port,
          minRamMb,
          maxRamMb,
          eulaAccepted: input.eulaAccepted ?? false,
          createdAt: now,
          updatedAt: now,
        }),
      );
      inserted = true;
    } finally {
      if (!inserted) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    await mkdir(dir, { recursive: true });
    if (options.prepare !== undefined) {
      try {
        await options.prepare(id, dir);
      } catch (error) {
        await this.options.db.transaction((tx) => tx.delete(servers).where(eq(servers.id, id)));
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    }
    this.options.bus.emit({ type: 'server.changed', serverId: id, reason: 'created' });
    await this.options.install.enqueue(id, { checkJava: false });
    return this.get(id);
  }

  async update(id: string, input: UpdateServerInput): Promise<{ server: ServerDto; restartRequired: boolean }> {
    const current = await this.row(id);
    if (input.name !== undefined && input.name !== current.name) {
      this.options.games.forServer(current).checkName?.(current, input.name);
    }
    const minRamMb = input.minRamMb ?? current.minRamMb;
    const maxRamMb = input.maxRamMb ?? current.maxRamMb;
    if (input.minRamMb !== undefined || input.maxRamMb !== undefined) this.assertRam(minRamMb, maxRamMb);
    if (input.extraJvmArgs !== undefined) tokenizeArgs(input.extraJvmArgs);
    if (typeof input.javaPath === 'string') await this.options.java.validatePath(input.javaPath);
    const memoryLimitMb = input.memoryLimitMb === undefined ? current.memoryLimitMb : input.memoryLimitMb;
    const cpuLimitPercent = input.cpuLimitPercent === undefined ? current.cpuLimitPercent : input.cpuLimitPercent;
    // a Java server whose heap alone exceeds the limit would be killed as soon as the heap fills up
    if (memoryLimitMb !== null && (input.memoryLimitMb !== undefined || input.maxRamMb !== undefined) && current.game === 'minecraft' && memoryLimitMb < maxRamMb) {
      throw new AppError(
        422,
        'MEMORY_LIMIT_BELOW_HEAP',
        `The memory limit (${memoryLimitMb} MB) is lower than the maximum Java memory (${maxRamMb} MB). Please allow at least ${maxRamMb + 512} MB.`,
        { limitMb: memoryLimitMb, maxRamMb },
      );
    }

    if (input.idleStopMinutes !== undefined && input.idleStopMinutes !== null && !this.idleStopAvailable(current)) {
      throw new AppError(
        422,
        'IDLE_STOP_UNSUPPORTED',
        'Automatic stop when empty is not available for this server because its player count cannot be determined.',
      );
    }

    const changed = (key: keyof UpdateServerInput): boolean => input[key] !== undefined && input[key] !== current[key];
    const jvmChanged = (['minRamMb', 'maxRamMb', 'javaPath', 'useAikarFlags', 'extraJvmArgs'] as const).some(changed);
    const restartRequired = jvmChanged && this.options.manager.isRunning(id);

    await this.options.db.transaction((tx) =>
      tx
        .update(servers)
        .set({
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.minRamMb === undefined ? {} : { minRamMb }),
          ...(input.maxRamMb === undefined ? {} : { maxRamMb }),
          ...(input.javaPath === undefined ? {} : { javaPath: input.javaPath }),
          ...(input.useAikarFlags === undefined ? {} : { useAikarFlags: input.useAikarFlags }),
          ...(input.extraJvmArgs === undefined ? {} : { extraJvmArgs: input.extraJvmArgs }),
          ...(input.eulaAccepted === undefined ? {} : { eulaAccepted: input.eulaAccepted }),
          ...(input.autoStart === undefined ? {} : { autoStart: input.autoStart }),
          ...(input.restartOnCrash === undefined ? {} : { restartOnCrash: input.restartOnCrash }),
          ...(input.restartSchedule === undefined ? {} : { restartSchedule: serializeRestartSchedule(input.restartSchedule) }),
          ...(input.idleStopMinutes === undefined ? {} : { idleStopMinutes: input.idleStopMinutes }),
          ...(input.memoryLimitMb === undefined ? {} : { memoryLimitMb }),
          ...(input.cpuLimitPercent === undefined ? {} : { cpuLimitPercent }),
          ...(input.sandbox === undefined ? {} : { sandbox: input.sandbox }),
          updatedAt: new Date(),
        })
        .where(eq(servers.id, id)),
    );
    if (input.eulaAccepted === false && current.eulaAccepted && !this.options.manager.isRunning(id)) {
      await withdrawEulaFile(path.join(this.options.serversDir, id));
    }
    if (input.memoryLimitMb !== undefined || input.cpuLimitPercent !== undefined) {
      await this.options.manager.updateLimits(id, { memoryLimitMb, cpuLimitPercent });
    }
    this.options.bus.emit({ type: 'server.changed', serverId: id, reason: 'updated' });
    return { server: await this.get(id), restartRequired };
  }

  // Game settings that can change after creation (world, password, player limit …): the adapter checks and merges
  // them; the change applies on the next start, so the server must be stopped.
  async updateGameSettings(id: string, input: unknown): Promise<ServerDto> {
    const current = await this.row(id);
    const adapter = this.options.games.forServer(current);
    if (adapter.applySettings === undefined) throw new AppError(409, 'GAME_FEATURE_UNSUPPORTED', 'The settings of this game are changed in its settings files.');
    const running = (): AppError => new AppError(409, 'SERVER_RUNNING', 'The server is running. Please stop it before changing its settings.');
    if (this.options.manager.isRunning(id)) throw running();
    await this.options.lock.run(id, async () => {
      if (this.options.manager.isRunning(id)) throw running();
      const row = await this.row(id);
      const others = (await this.options.db.select().from(servers)).filter((other) => other.id !== id);
      const patch = await adapter.applySettings?.(row, input, others);
      if (patch === undefined) return;
      const nextRow: Server = {
        ...row,
        ...(patch.gameSettings === undefined ? {} : { gameSettings: patch.gameSettings }),
        ...(patch.port === undefined ? {} : { port: patch.port }),
      };
      const clearIdleStop = row.idleStopMinutes !== null && !supportsPlayerCount(adapter, nextRow);
      await this.options.db.transaction((tx) =>
        tx
          .update(servers)
          .set({
            ...(patch.gameSettings === undefined ? {} : { gameSettings: patch.gameSettings }),
            ...(patch.port === undefined ? {} : { port: patch.port }),
            ...(patch.installState === undefined ? {} : { installState: patch.installState, installError: null, installErrorRef: null }),
            ...(clearIdleStop ? { idleStopMinutes: null } : {}),
            updatedAt: new Date(),
          })
          .where(eq(servers.id, id)),
      );
    });
    this.options.bus.emit({ type: 'server.changed', serverId: id, reason: 'updated' });
    return this.get(id);
  }

  // ---- server-icon.png (Minecraft): read when the server starts ----

  async icon(id: string): Promise<Buffer | null> {
    await this.row(id);
    return readIcon(path.join(this.options.serversDir, id));
  }

  async setIcon(id: string, data: Buffer): Promise<{ restartRequired: boolean }> {
    await this.row(id);
    // no server lock: the file is replaced in one step, and an installation must not hold the upload up
    try {
      await writeIcon(path.join(this.options.serversDir, id), data);
    } catch (error) {
      rethrowFsError(error, 'server-icon.png');
    }
    this.options.bus.emit({ type: 'server.changed', serverId: id, reason: 'updated' });
    return { restartRequired: this.options.manager.isRunning(id) };
  }

  async removeIcon(id: string): Promise<{ restartRequired: boolean }> {
    await this.row(id);
    // no server lock: the file is replaced in one step, and an installation must not hold the upload up
    try {
      await removeIcon(path.join(this.options.serversDir, id));
    } catch (error) {
      rethrowFsError(error, 'server-icon.png');
    }
    this.options.bus.emit({ type: 'server.changed', serverId: id, reason: 'updated' });
    return { restartRequired: this.options.manager.isRunning(id) };
  }

  // `backups` says what happens to the server's backup archives; it must be given when there are any
  async remove(id: string, backups?: BackupDisposal): Promise<void> {
    // a copy in progress holds the lock: refused at once and not when it has ended
    this.assertDeletable(id, await this.row(id));
    this.options.lock.assertFree(id);
    await this.options.lock.run(id, async () => {
      const row = await this.row(id);
      this.assertDeletable(id, row);
      const archives = await this.options.backups.summary(id);
      if (archives.count > 0 && backups === undefined) {
        throw new AppError(
          409,
          'BACKUPS_DECISION_REQUIRED',
          `There are ${archives.count} backup(s) for this server. Please decide whether to delete them with the server or keep them.`,
          archives,
        );
      }
      const target = await this.safeServerDir(id);
      try {
        const info = await lstat(target).catch(() => null);
        await this.options.leftovers.forget(target);
        if (info?.isSymbolicLink() === true) await unlink(target);
        else if (info !== null) await removeFromServerRaw(this.options.serversDir, target);
      } catch (error) {
        rethrowDeleteError(error, row.name);
      }
      await this.options.db.transaction((tx) => tx.delete(servers).where(eq(servers.id, id)));
      await this.options.backups.dispose(row, backups ?? 'delete');
    });
    this.options.manager.forget(id);
    this.options.bus.emit({ type: 'server.changed', serverId: id, reason: 'deleted' });
  }

  private assertDeletable(id: string, row?: Server): void {
    if (this.options.manager.isRunning(id)) {
      throw new AppError(409, 'SERVER_RUNNING', 'The server is running. Please stop it first before it is deleted.');
    }
    if (this.options.backups.isBusy(id)) {
      throw new AppError(409, 'BACKUP_IN_PROGRESS', 'A backup is currently running for this server. Please wait before deleting it.');
    }
    if (this.options.install.isBusy(id) || row?.installState === 'installing') {
      throw new AppError(409, 'INSTALL_IN_PROGRESS', 'The installation is currently running. Please wait before the server is deleted.');
    }
  }

  // the only directory ever removed: exactly <serversDir>/<uuid>, checked after resolving
  private async safeServerDir(id: string): Promise<string> {
    const unsafe = (): AppError => new AppError(409, 'UNSAFE_SERVER_PATH', 'The server folder is in an unexpected location and is not deleted for security reasons.');
    if (!UUID_PATTERN.test(id)) throw unsafe();
    const root = path.resolve(this.options.serversDir);
    const target = path.resolve(root, id);
    if (path.dirname(target) !== root || path.basename(target) !== id) throw unsafe();
    const realRoot = await realpath(root).catch(() => null);
    const realParent = await realpath(path.dirname(target)).catch(() => null);
    if (realRoot === null || realParent === null || realRoot !== realParent) throw unsafe();
    return target;
  }
}
