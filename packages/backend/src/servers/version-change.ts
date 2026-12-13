import { eq } from 'drizzle-orm';
import { lstatSync } from 'node:fs';
import { copyFile, cp, lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { BackupService } from '../backups/service.js';
import { leftOut, readLevelName } from '../backups/world.js';
import type { ModCompatibility, ModVersionAdjustment, VersionChangeMode, VersionChangePreview, VersionChangeResult, VersionJob } from '../contract.js';

export type { VersionJob };
import type { Db } from '../db/client.js';
import { servers, type Server } from '../db/schema.js';
import type { EventBus } from '../events/bus.js';
import { AppError, errorMsg } from '../http/errors.js';
import type { LoaderCatalog } from '../installer/catalog.js';
import type { InstallService } from '../installer/service.js';
import { assertFreeSpace, freeBytes, type FreeSpaceReader } from '../lib/disk.js';
import type { KeyedLock } from '../lib/keyed-lock.js';
import { silentLogger, type Logger } from '../lib/logger.js';
import { msg, type Msg, type MessageRef } from '../messages.js';
import { getLoaderProfile } from '../mods/profile.js';
import type { ModService } from '../mods/service.js';
import type { ProcessManager } from '../process/manager.js';
import { loadProperties, saveProperties } from '../properties/store.js';
import { compareWorldToTarget } from '../worldio/data-versions.js';
import { parseLevelDat } from '../worldio/level-dat.js';
import { ServerNameSchema, stripControlChars } from './schemas.js';
import type { ServerService } from './service.js';

const versionField = z.string().trim().min(1).max(64);
const NO_MOD_CHANGES: ModVersionAdjustment = { updated: [], disabled: [] };

export const VersionPreviewQuerySchema = z.object({ mcVersion: versionField }).strict();

export const VersionChangeSchema = z
  .object({
    mcVersion: versionField,
    loaderVersion: versionField.optional(),
    mode: z.enum(['in-place', 'copy']),
    // the name of the new server (copy only); defaults to "<name> (<version>)"
    name: ServerNameSchema.optional(),
  })
  .strict();

export type VersionChangeInput = z.infer<typeof VersionChangeSchema>;

// Folders and files in the server folder that belong to the installed version, not to the server: the copy leaves
// them out, and the installation of the new version writes its own.
const VERSION_BOUND_DIRS: ReadonlySet<string> = new Set(['libraries', 'versions', '.fabric', '.mixin.out', 'logs', 'crash-reports', 'cache', 'bundler', '.tmp', 'mods_backup', 'plugins_backup']);
const VERSION_BOUND_FILES: ReadonlySet<string> = new Set(['install.log', 'run.sh', 'run.bat', 'user_jvm_args.txt', 'session.lock']);
// the start files of every loader lie directly in the server folder: server.jar, fabric-server-launch.jar, paper-*.jar ...
const ROOT_JAR = /\.jar$/i;
// staging folders of a running import or restore
const STAGING = /^\.(import|restore|backup)-/;


export interface VersionChangeOptions {
  db: Db;
  serversDir: string;
  lock: KeyedLock;
  bus: EventBus;
  catalog: LoaderCatalog;
  install: InstallService;
  manager: ProcessManager;
  backups: BackupService;
  mods: ModService;
  servers: ServerService;
  freeSpace?: FreeSpaceReader;
  logger?: Logger;
  isModpackUpdateBusy?: (serverId: string) => boolean;
}

// Moving a Minecraft server to another version: either the server itself is reinstalled with the new version (after a
// safety backup of the world and the configuration), or a copy of it is created on the new version and the original
// stays as it is. A world saved by a newer version than the target is refused: Minecraft cannot downgrade a world.
export class VersionChangeService {
  private readonly jobs = new Map<string, VersionJob>();
  private readonly logger: Logger;
  private readonly freeSpace: FreeSpaceReader;

  constructor(private readonly options: VersionChangeOptions) {
    this.logger = options.logger ?? silentLogger;
    this.freeSpace = options.freeSpace ?? freeBytes;
  }

  job(serverId: string): VersionJob | null {
    return this.jobs.get(serverId) ?? null;
  }

  isBusy(serverId: string): boolean {
    return this.jobs.get(serverId)?.status === 'running';
  }

  async preview(serverId: string, mcVersion: string): Promise<VersionChangePreview> {
    const server = await this.row(serverId);
    this.assertChangeable(server);
    const plan = await this.options.catalog.resolve(server.loader, mcVersion, null);
    const world = await this.worldVersion(server);
    const worldOrder = world === null ? 'unknown' : compareWorldToTarget(world, mcVersion);
    let mods: ModCompatibility[] = [];
    let modrinthAvailable = true;
    if (getLoaderProfile(server.loader) !== null) {
      try {
        mods = await this.options.mods.compatibility(serverId, mcVersion);
      } catch (error) {
        if (!(error instanceof AppError && error.code.startsWith('MODRINTH_'))) throw error;
        this.logger.warn({ err: error, serverId }, 'Mod compatibility could not be checked');
        modrinthAvailable = false;
        mods = (await this.options.mods.list(serverId)).map((mod) => ({ modId: mod.id, name: mod.name, fileName: mod.fileName, status: 'unknown' as const, newVersionNumber: null, enabled: mod.enabled, requires: [] }));
      }
    }
    return {
      mcVersion,
      loader: server.loader,
      loaderVersion: plan.loaderVersion,
      currentMcVersion: server.mcVersion,
      worldVersion: world?.name ?? null,
      worldOrder: world === null ? 'unknown' : worldOrder === 'unknown' && world.name === mcVersion ? 'same' : worldOrder,
      mods,
      modrinthAvailable,
    };
  }

  // Checks the request, then runs the change in the background; `job` tells how it goes.
  async start(serverId: string, input: VersionChangeInput): Promise<VersionJob> {
    const running = this.jobs.get(serverId);
    if (running?.status === 'running') throw new AppError(409, 'VERSION_CHANGE_IN_PROGRESS', 'A version change of this server is already running.');
    if (this.options.isModpackUpdateBusy?.(serverId) === true) {
      throw new AppError(409, 'MODPACK_UPDATE_IN_PROGRESS', 'A modpack update of this server is already running.');
    }
    const server = await this.row(serverId);
    this.assertChangeable(server);
    if (input.mode === 'in-place' && input.mcVersion === server.mcVersion && server.installState === 'installed') {
      throw new AppError(409, 'VERSION_UNCHANGED', `The server already runs Minecraft ${server.mcVersion}.`, undefined, { version: server.mcVersion });
    }
    this.assertStopped(server);
    const plan = await this.options.catalog.resolve(server.loader, input.mcVersion, input.loaderVersion ?? null);
    const world = await this.worldVersion(server);
    if (world !== null && compareWorldToTarget(world, input.mcVersion) === 'newer') {
      throw new AppError(
        409,
        'VERSION_DOWNGRADE',
        `The world was last saved by Minecraft ${world.name ?? 'a newer version'}. It cannot be moved to the older version ${input.mcVersion}: Minecraft would damage it.`,
        undefined,
        { world: world.name ?? '?', target: input.mcVersion },
      );
    }

    const job: VersionJob = { serverId, mode: input.mode, status: 'running', phase: input.mode === 'copy' ? 'copy' : 'backup', result: null, error: null, errorRef: null };
    this.jobs.set(serverId, job);
    const work = input.mode === 'copy' ? this.copy(job, server, input, plan) : this.inPlace(job, server, input.mcVersion, plan);
    void work.then(
      (result) => {
        job.status = 'done';
        job.result = result;
        this.options.bus.emit({ type: 'server.changed', serverId, reason: 'updated' });
      },
      (error: unknown) => {
        const failure = errorMsg(error, msg('UNEXPECTED_ERROR'));
        if (!(error instanceof AppError)) this.logger.error({ err: error, serverId }, 'Version change failed');
        job.status = 'failed';
        job.error = failure.text;
        job.errorRef = failure.ref;
        this.options.manager.announce(serverId, msg('VERSION_CHANGE_FAILED_REASON', { reason: failure }));
        this.options.bus.emit({ type: 'server.changed', serverId, reason: 'updated' });
      },
    );
    return job;
  }

  // ---- the same server on the new version ----------------------------------------------------

  private async inPlace(job: VersionJob, server: Server, mcVersion: string, plan: { loaderVersion: string | null; requiredJavaMajor: number | null }): Promise<VersionChangeResult> {
    const safety = await this.options.lock.run(server.id, async () => {
      const current = await this.row(server.id);
      this.assertStopped(current);
      this.assertNotBusy(current);
      const backup = await this.options.backups.safetyBackupLocked(server.id, msg('BACKUP_NOTE_BEFORE_VERSION', { from: current.mcVersion, to: mcVersion }), true);
      await this.options.db.transaction((tx) =>
        tx
          .update(servers)
          .set({
            mcVersion,
            loaderVersion: plan.loaderVersion,
            requiredJavaMajor: plan.requiredJavaMajor,
            installState: 'pending',
            installError: null,
            installErrorRef: null,
            updatedAt: new Date(),
          })
          .where(eq(servers.id, server.id)),
      );
      return backup;
    });
    job.phase = 'mods';
    const mods = await this.adaptMods(server.id, server.loader);
    job.phase = 'install';
    await this.options.install.enqueue(server.id, { checkJava: true });
    return { mode: 'in-place', serverId: server.id, safetyBackupId: safety?.id ?? null, mods, warnings: [], warningRefs: [] };
  }

  // ---- a copy on the new version -----------------------------------------------------------

  private async copy(job: VersionJob, source: Server, input: VersionChangeInput, plan: { loaderVersion: string | null }): Promise<VersionChangeResult> {
    const warnings: Msg[] = [];
    let mods: ModVersionAdjustment = NO_MOD_CHANGES;
    const sourceDir = this.serverDir(source.id);
    const baseName = stripControlChars(source.name).trim() || 'Server';
    const created = await this.options.servers.create(
      {
        name: input.name ?? `${baseName} (${input.mcVersion})`.slice(0, 60),
        game: 'minecraft',
        loader: source.loader,
        mcVersion: input.mcVersion,
        ...(plan.loaderVersion === null ? {} : { loaderVersion: plan.loaderVersion }),
        minRamMb: source.minRamMb,
        maxRamMb: source.maxRamMb,
        eulaAccepted: source.eulaAccepted,
      },
      {
        // the source is locked while it is read, so it cannot start, be restored or be changed in the meantime
        prepare: async (id, targetDir) => {
          await this.options.lock.run(source.id, async () => {
            const current = await this.row(source.id);
            this.assertStopped(current);
            this.assertNotBusy(current);
            const entries = await this.copyEntries(sourceDir);
            await assertFreeSpace(this.freeSpace, targetDir, (await sizeOf(entries)) + 64 * 1024 * 1024, 'server-copy');
            for (const entry of entries) {
              try {
                await cp(entry.abs, path.join(targetDir, entry.name), {
                  recursive: true,
                  force: true,
                  verbatimSymlinks: true,
                  filter: (from) => from === entry.abs || !leftOut(path.basename(from), isDirSync(from)),
                });
              } catch (error) {
                this.logger.warn({ err: error, serverId: source.id, item: entry.name }, 'Copying for a new version failed');
                warnings.push(msg('VERSION_COPY_WARN_ITEM', { item: entry.name }));
              }
            }
          });
          const port = (await this.row(id)).port;
          await this.adjustProperties(sourceDir, targetDir, source.port, port).catch(() => warnings.push(msg('VERSION_COPY_WARN_ITEM', { item: 'server.properties' })));
          // the copied mod files become the mod list of the new server, adapted to its version before it is installed
          job.phase = 'mods';
          mods = await this.adaptMods(id, source.loader);
        },
      },
    );
    job.phase = 'install';
    return { mode: 'copy', serverId: created.id, safetyBackupId: null, mods, warnings: warnings.map((w) => w.text), warningRefs: warnings.map((w) => w.ref) };
  }

  // A failure here must not stop the change: the mods can still be handled on the Mods page
  private async adaptMods(serverId: string, loader: Server['loader']): Promise<ModVersionAdjustment> {
    if (getLoaderProfile(loader) === null) return NO_MOD_CHANGES;
    try {
      return await this.options.mods.adaptToVersion(serverId);
    } catch (error) {
      this.logger.warn({ err: error, serverId }, 'Adapting the mods to the new version failed');
      return NO_MOD_CHANGES;
    }
  }

  private async copyEntries(sourceDir: string): Promise<{ name: string; abs: string }[]> {
    const out: { name: string; abs: string }[] = [];
    for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
      const name = entry.name;
      if (entry.isSymbolicLink() || STAGING.test(name)) continue;
      if (entry.isDirectory() ? VERSION_BOUND_DIRS.has(name) : VERSION_BOUND_FILES.has(name) || ROOT_JAR.test(name)) continue;
      out.push({ name, abs: path.join(sourceDir, name) });
    }
    return out;
  }

  // The copy gets its own port: server-port and query.port follow it, and rcon.port keeps its distance to the game port
  private async adjustProperties(sourceDir: string, targetDir: string, oldPort: number, newPort: number): Promise<void> {
    const { doc, exists } = await loadProperties(targetDir);
    if (!exists) {
      if ((await lstat(path.join(sourceDir, 'server.properties')).catch(() => null)) !== null) await copyFile(path.join(sourceDir, 'server.properties'), path.join(targetDir, 'server.properties'));
      else return;
    }
    const shift = (key: string): void => {
      const raw = doc.get(key);
      const value = raw === undefined ? NaN : Number(raw.trim());
      if (!Number.isInteger(value)) return;
      const moved = value + (newPort - oldPort);
      if (moved >= 1 && moved <= 65535) doc.set(key, String(moved));
    };
    doc.set('server-port', String(newPort));
    shift('query.port');
    shift('rcon.port');
    await saveProperties(targetDir, doc);
  }

  // ---- checks --------------------------------------------------------------------------------

  private assertChangeable(server: Server): void {
    if (server.game !== 'minecraft') throw new AppError(409, 'GAME_FEATURE_UNSUPPORTED', 'This game has no Minecraft version.');
    if (server.modpack !== null) {
      throw new AppError(409, 'VERSION_CHANGE_MODPACK', 'The server was created from a modpack. The modpack decides its Minecraft version; install a newer version of the modpack as a new server instead.');
    }
  }

  private assertStopped(server: Server): void {
    if (this.options.manager.isRunning(server.id)) throw new AppError(409, 'SERVER_RUNNING', 'The server is running. Please stop it first.');
  }

  private assertNotBusy(server: Server): void {
    if (this.options.install.isBusy(server.id) || server.installState === 'installing') throw new AppError(409, 'INSTALL_IN_PROGRESS', 'The installation is already running.');
    if (this.options.backups.isBusy(server.id)) throw new AppError(409, 'BACKUP_IN_PROGRESS', 'A backup is currently running for this server.');
  }

  private async worldVersion(server: Server): Promise<{ name: string | null; dataVersion: number | null } | null> {
    const dir = this.serverDir(server.id);
    try {
      const level = await readLevelName(dir);
      const info = parseLevelDat(await readFile(path.join(dir, level, 'level.dat')));
      return { name: info.mcVersion, dataVersion: info.dataVersion };
    } catch {
      return null;
    }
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

// cp calls its filter for every path; a name is only left out when it is of the matching kind
function isDirSync(file: string): boolean {
  try {
    return lstatSync(file).isDirectory();
  } catch {
    return false;
  }
}

async function sizeOf(entries: readonly { abs: string }[]): Promise<number> {
  let total = 0;
  const visit = async (abs: string): Promise<void> => {
    const info = await lstat(abs).catch(() => null);
    if (info === null || info.isSymbolicLink()) return;
    if (!info.isDirectory()) {
      total += info.size;
      return;
    }
    for (const child of await readdir(abs).catch(() => [])) await visit(path.join(abs, child));
  };
  for (const entry of entries) await visit(entry.abs);
  return total;
}

