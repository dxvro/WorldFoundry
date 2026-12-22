import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { unsafeEntry } from '../archive/safe-path.js';
import { extractZip } from '../archive/zip.js';
import type { BackupService } from '../backups/service.js';
import { readLevelName } from '../backups/world.js';
import type { Db } from '../db/client.js';
import { mods as modsTable, servers, type Server } from '../db/schema.js';
import type { EventBus } from '../events/bus.js';
import { AppError, errorMsg } from '../http/errors.js';
import type { LoaderCatalog } from '../installer/catalog.js';
import { parseLaunchSpec } from '../installer/launch-spec.js';
import type { InstallService } from '../installer/service.js';
import type { KeyedLock } from '../lib/keyed-lock.js';
import { silentLogger, type Logger } from '../lib/logger.js';
import { msg, MsgList, parseRef } from '../messages.js';
import type { DownloaderOptions } from '../mods/downloader.js';
import { mapLimit, removeQuietly } from '../mods/files.js';
import { rethrowFsError } from '../mods/fs-errors.js';
import { getLoaderProfile } from '../mods/profile.js';
import { scanServer } from '../mods/scanner.js';
import type { ModrinthApi } from '../modrinth/types.js';
import type { ProcessManager } from '../process/manager.js';
import { compareWorldToTarget } from '../worldio/data-versions.js';
import { readLevelDat } from '../worldio/level-dat.js';
import {
  assertNoSymlinks,
  collectPackInventory,
  detectWorldDirs,
  isProtectedPath,
  MANIFEST_REL_PATH,
  manifestFromInventory,
  readManifest,
  validateSafeServerPath,
  writeManifest,
  type ModpackManifest,
  type PackInventoryEntry,
} from './manifest.js';
import { MAX_OVERRIDE_ENTRIES } from './mrpack.js';
import { planModpackUpdate, type ModpackUpdatePlan } from './planner.js';
import {
  DOWNLOAD_CONCURRENCY,
  MAX_PACK_BYTES,
  PACK_DIR,
  parseModpackRef,
  type DownloadedPack,
  type ModpackService,
} from './service.js';
import type {
  ModpackRef,
  ModpackUpdateJob,
  ModpackUpdatePreview,
  ModpackUpdateResult,
  ServerModpackVersionsResponse,
} from './types.js';

export const ModpackUpdateSchema = z
  .object({
    versionId: z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/),
  })
  .strict();

export type ModpackUpdateInput = z.infer<typeof ModpackUpdateSchema>;

const KEEP_TOP_DIRS: ReadonlySet<string> = new Set(['mods', 'plugins', 'config', 'defaultconfigs']);
const stamp = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, 'Z').replaceAll(':', '-');

export interface ModpackUpdateServiceOptions {
  db: Db;
  serversDir: string;
  tmpDir: string;
  lock: KeyedLock;
  bus: EventBus;
  catalog: LoaderCatalog;
  install: InstallService;
  manager: ProcessManager;
  backups: BackupService;
  modpacks: ModpackService;
  modrinth: ModrinthApi;
  downloader: DownloaderOptions;
  isVersionChangeBusy?: (serverId: string) => boolean;
  logger?: Logger;
}

// Updates a Modrinth modpack on an existing stopped Minecraft server using a three-way merge.
export class ModpackUpdateService {
  private readonly jobs = new Map<string, ModpackUpdateJob>();
  private readonly active = new Map<string, Promise<void>>();
  private readonly abort = new AbortController();
  private readonly logger: Logger;

  constructor(private readonly options: ModpackUpdateServiceOptions) {
    this.logger = options.logger ?? silentLogger;
  }

  job(serverId: string): ModpackUpdateJob | null {
    return this.jobs.get(serverId) ?? null;
  }

  isBusy(serverId: string): boolean {
    return this.active.has(serverId) || this.jobs.get(serverId)?.status === 'running';
  }

  isAnyBusy(): boolean {
    return this.active.size > 0;
  }

  async idle(): Promise<void> {
    while (this.active.size > 0) await Promise.allSettled([...this.active.values()]);
  }

  async shutdown(timeoutMs = 15_000): Promise<void> {
    this.abort.abort();
    await Promise.race([this.idle(), new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref())]);
  }

  async versions(serverId: string): Promise<ServerModpackVersionsResponse> {
    const server = await this.row(serverId);
    const modpack = this.requireModpack(server);
    const versions = await this.options.modpacks.versions(modpack.projectId);
    const installedIndex = versions.findIndex((v) => v.id === modpack.versionId);
    const installed = installedIndex === -1 ? undefined : versions[installedIndex];
    const installedTime = installed === undefined ? null : Date.parse(installed.datePublished);
    const newerSupported = versions.filter((v, idx) => {
      if (!v.supported || v.id === modpack.versionId) return false;
      if (installedTime === null) return true;
      const published = Date.parse(v.datePublished);
      return published > installedTime || (published === installedTime && idx < installedIndex);
    });
    const latestVersion = newerSupported.find((v) => v.versionType === 'release') ?? newerSupported[0] ?? null;
    return {
      modpack,
      installedVersionId: modpack.versionId,
      versions,
      hasNewer: latestVersion !== null,
      latestVersion,
    };
  }

  async preview(serverId: string, versionId: string): Promise<ModpackUpdatePreview> {
    const server = await this.row(serverId);
    const currentRef = this.requireModpack(server);
    const serverDir = this.serverDir(server.id);
    const workDir = path.join(this.options.tmpDir, `preview-${randomUUID()}`);
    await mkdir(workDir, { recursive: true });
    try {
      const newDir = path.join(workDir, 'new');
      const newPack = await this.options.modpacks.downloadPackArchive(currentRef.projectId, versionId, newDir, this.abort.signal);
      const newUnpacked = path.join(newDir, 'unpacked');
      await extractZip(newPack.archive, newUnpacked, {
        maxBytes: MAX_PACK_BYTES * 2,
        maxEntries: MAX_OVERRIDE_ENTRIES,
        checkpoint: () => this.checkAborted(),
      });
      const newInventory = await collectPackInventory(newPack.index, newUnpacked, serverDir);
      const { manifest: oldManifest, rebuilt: rebuiltManifest } = await this.loadOrRebuildManifest(serverDir, currentRef, path.join(workDir, 'old'));
      const resolved = await this.options.catalog.resolve(newPack.target.loader, newPack.target.mcVersion, newPack.target.loaderVersion);
      const world = await this.worldVersion(server);
      const rawOrder = world === null ? 'unknown' : compareWorldToTarget(world, newPack.target.mcVersion);
      const worldOrder = world === null ? 'unknown' : rawOrder === 'unknown' && world.name === newPack.target.mcVersion ? 'same' : rawOrder;
      const plan = await planModpackUpdate({
        db: this.options.db,
        modrinth: this.options.modrinth,
        serverId: server.id,
        serverDir,
        oldManifest,
        newInventory,
      });
      const loaderChanged = this.isLoaderChanged(server, newPack.target.loader, newPack.target.mcVersion, resolved.loaderVersion);
      return {
        projectId: currentRef.projectId,
        title: newPack.ref.title,
        fromVersionId: currentRef.versionId,
        fromVersionNumber: currentRef.versionNumber,
        toVersionId: newPack.ref.versionId,
        toVersionNumber: newPack.ref.versionNumber,
        currentMcVersion: server.mcVersion,
        targetMcVersion: newPack.target.mcVersion,
        currentLoader: server.loader,
        targetLoader: newPack.target.loader,
        currentLoaderVersion: server.loaderVersion,
        targetLoaderVersion: resolved.loaderVersion,
        loaderChanged,
        worldVersion: world?.name ?? null,
        worldOrder,
        modsAdded: plan.modsAdded,
        modsUpdated: plan.modsUpdated,
        modsRemoved: plan.modsRemoved,
        modsSkippedRemovedByUser: plan.modsSkippedRemovedByUser,
        filesToReplace: plan.filesToReplace,
        filesToAdd: plan.filesToAdd,
        filesToRemove: plan.filesToRemove,
        keptUserFiles: plan.keptUserFiles,
        rebuiltManifest,
      };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // Validates the target version and world compatibility, then runs staging, backup, apply and optional loader install in the background.
  async start(serverId: string, versionId: string): Promise<ModpackUpdateJob> {
    if (this.abort.signal.aborted) throw new AppError(503, 'SHUTTING_DOWN', 'The application is shutting down.');
    if (this.isBusy(serverId)) throw new AppError(409, 'MODPACK_UPDATE_IN_PROGRESS', 'A modpack update of this server is already running.');
    if (this.options.isVersionChangeBusy?.(serverId) === true) {
      throw new AppError(409, 'VERSION_CHANGE_IN_PROGRESS', 'A version change of this server is already running.');
    }
    this.options.lock.assertFree(serverId);

    let release: () => void = () => undefined;
    const reservation = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.active.set(serverId, reservation);
    let started = false;
    let packDirToClean: string | null = null;
    try {
      const server = await this.row(serverId);
      const currentRef = this.requireModpack(server);
      if (versionId === currentRef.versionId && server.installState === 'installed') {
        throw new AppError(409, 'MODPACK_VERSION_UNCHANGED', `The server already runs version ${currentRef.versionNumber} of this modpack.`, undefined, {
          version: currentRef.versionNumber,
        });
      }
      this.assertStopped(server);
      this.assertNotBusy(server);

      const serverDir = this.serverDir(server.id);
      const packDir = path.join(serverDir, PACK_DIR);
      packDirToClean = packDir;
      await rm(packDir, { recursive: true, force: true }).catch(() => undefined);

      const newPack = await this.options.modpacks.downloadPackArchive(
        currentRef.projectId,
        versionId,
        path.join(packDir, 'new'),
        this.abort.signal,
      );
      const world = await this.worldVersion(server);
      if (world !== null && compareWorldToTarget(world, newPack.target.mcVersion) === 'newer') {
        throw new AppError(
          409,
          'VERSION_DOWNGRADE',
          `The world was last saved by Minecraft ${world.name ?? 'a newer version'}. It cannot be moved to the older version ${newPack.target.mcVersion}: Minecraft would damage it.`,
          undefined,
          { world: world.name ?? '?', target: newPack.target.mcVersion },
        );
      }
      const resolved = await this.options.catalog.resolve(newPack.target.loader, newPack.target.mcVersion, newPack.target.loaderVersion);
      const loaderChanged = this.isLoaderChanged(server, newPack.target.loader, newPack.target.mcVersion, resolved.loaderVersion);

      const job: ModpackUpdateJob = {
        serverId,
        status: 'running',
        phase: 'prepare',
        progress: null,
        result: null,
        error: null,
        errorRef: null,
        rolledBack: false,
      };
      this.jobs.set(serverId, job);

      const work = this.runUpdate(job, server, currentRef, newPack, resolved, loaderChanged)
        .then(
          (result) => {
            job.status = 'done';
            job.progress = null;
            job.result = result;
            this.options.bus.emit({ type: 'server.changed', serverId, reason: 'updated' });
          },
          (error: unknown) => {
            const failure = errorMsg(error, msg('UNEXPECTED_ERROR'));
            if (!(error instanceof AppError)) this.logger.error({ err: error, serverId }, 'Modpack update failed');
            job.status = 'failed';
            job.progress = null;
            if (job.rolledBack) {
              const wrapped = msg('MODPACK_UPDATE_ROLLED_BACK', { reason: failure });
              job.error = wrapped.text;
              job.errorRef = wrapped.ref;
              this.options.manager.announce(serverId, wrapped);
            } else {
              job.error = failure.text;
              job.errorRef = failure.ref;
              this.options.manager.announce(serverId, msg('MODPACK_UPDATE_FAILED_REASON', { reason: failure }));
            }
            this.options.bus.emit({ type: 'server.changed', serverId, reason: 'updated' });
          },
        )
        .finally(() => {
          if (this.active.get(serverId) === work) this.active.delete(serverId);
          release();
        });
      this.active.set(serverId, work);
      started = true;
      return job;
    } finally {
      if (!started) {
        if (packDirToClean !== null) await rm(packDirToClean, { recursive: true, force: true }).catch(() => undefined);
        if (this.active.get(serverId) === reservation) this.active.delete(serverId);
        release();
      }
    }
  }

  private async runUpdate(
    job: ModpackUpdateJob,
    server: Server,
    currentRef: ModpackRef,
    newPack: DownloadedPack,
    resolved: { loaderVersion: string | null; requiredJavaMajor: number | null },
    loaderChanged: boolean,
  ): Promise<ModpackUpdateResult> {
    const serverDir = this.serverDir(server.id);
    const packDir = path.join(serverDir, PACK_DIR);
    const signal = this.abort.signal;

    try {
      this.checkAborted();
      const newUnpacked = path.join(packDir, 'new', 'unpacked');
      await extractZip(newPack.archive, newUnpacked, {
        maxBytes: MAX_PACK_BYTES * 2,
        maxEntries: MAX_OVERRIDE_ENTRIES,
        checkpoint: () => this.checkAborted(),
      });
      const newInventory = await collectPackInventory(newPack.index, newUnpacked, serverDir);
      const { manifest: oldManifest, raw: previousManifestRaw } = await this.loadOrRebuildManifest(
        serverDir,
        currentRef,
        path.join(packDir, 'old'),
      );

      // Phase 1: Stage and verify all downloads inside .modpack/staging before touching any server file.
      const initialPlan = await planModpackUpdate({
        db: this.options.db,
        modrinth: this.options.modrinth,
        serverId: server.id,
        serverDir,
        oldManifest,
        newInventory,
      });
      const stagedFiles = new Map<string, string>();
      const stagingDir = path.join(packDir, 'staging');
      const dlTmpDir = path.join(stagingDir, 'tmp');
      await this.stageDownloads(job, initialPlan, stagingDir, dlTmpDir, stagedFiles, signal);

      // Phase 2: Lock server, re-verify state, safety backup, apply with rollback journal, optional loader install, scan mods.
      return await this.options.lock.run(server.id, async () => {
        this.checkAborted();
        const current = await this.row(server.id);
        this.assertStopped(current);
        this.assertNotBusy(current);

        // Re-evaluate plan under the lock so files changed during download are respected.
        const plan = await planModpackUpdate({
          db: this.options.db,
          modrinth: this.options.modrinth,
          serverId: server.id,
          serverDir,
          oldManifest,
          newInventory,
        });
        await this.stageDownloads(job, plan, stagingDir, dlTmpDir, stagedFiles, signal);
        this.checkAborted();

        job.phase = 'backup';
        job.progress = null;
        const safety = await this.options.backups.safetyBackupLocked(
          server.id,
          msg('BACKUP_NOTE_BEFORE_MODPACK', { name: currentRef.title, from: currentRef.versionNumber, to: newPack.ref.versionNumber }),
          true,
        );
        await this.backupReplacedMods(serverDir, current.loader, plan);

        job.phase = 'apply';
        const rollbackDir = path.join(packDir, 'rollback');
        const restorable: Array<{ targetAbs: string; backupAbs: string }> = [];
        const created: string[] = [];
        const backedUp = new Set<string>();
        let rollbackIndex = 0;

        const snapshot = async (targetAbs: string, label: string): Promise<boolean> => {
          const info = await lstat(targetAbs).catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
            throw error;
          });
          if (info === null) return false;
          if (info.isSymbolicLink() || !info.isFile()) throw unsafeEntry(label, 'lies behind a symlink');
          if (!backedUp.has(targetAbs)) {
            await mkdir(rollbackDir, { recursive: true });
            const backupAbs = path.join(rollbackDir, `${rollbackIndex++}.bak`);
            await copyFile(targetAbs, backupAbs);
            backedUp.add(targetAbs);
            restorable.push({ targetAbs, backupAbs });
          }
          return true;
        };

        const previousServer = {
          loader: current.loader,
          mcVersion: current.mcVersion,
          loaderVersion: current.loaderVersion,
          requiredJavaMajor: current.requiredJavaMajor,
          launchSpec: current.launchSpec,
          installState: current.installState,
          installError: current.installError,
          installErrorRef: current.installErrorRef,
          modpack: current.modpack,
        };
        const worldDirs = await detectWorldDirs(serverDir);
        let mutated = false;

        try {
          mutated = true;
          for (const rem of plan.removals) {
            const { rel, target } = await validateSafeServerPath(serverDir, rem.relPath);
            if (isProtectedPath(rel, worldDirs)) continue;
            const existed = await snapshot(target, rem.relPath);
            if (!existed) continue;
            try {
              await rm(target, { force: true });
            } catch (error) {
              rethrowFsError(error, rem.relPath);
            }
            await pruneEmptyParents(serverDir, path.dirname(target));
          }

          for (const write of plan.writes) {
            const { rel, segments, target } = await validateSafeServerPath(serverDir, write.targetRelPath);
            if (isProtectedPath(rel, worldDirs)) continue;
            const sourceFile = write.entry.source === 'download' ? stagedFiles.get(write.entry.path) : write.entry.overrideFile;
            if (sourceFile === undefined) throw new AppError(500, 'INTERNAL_ERROR', 'Missing staged file for modpack update.');
            const existed = await snapshot(target, write.targetRelPath);
            await mkdir(path.dirname(target), { recursive: true });
            await assertNoSymlinks(serverDir, segments, write.targetRelPath);
            const tmpTarget = `${target}.wf-tmp`;
            try {
              await copyFile(sourceFile, tmpTarget);
              await rename(tmpTarget, target);
            } catch (error) {
              await removeQuietly(tmpTarget);
              rethrowFsError(error, write.targetRelPath);
            }
            if (!existed) created.push(target);
          }

          await writeManifest(serverDir, manifestFromInventory(newPack.ref, newInventory));

          if (loaderChanged) {
            job.phase = 'install';
            const prevLaunch = parseLaunchSpec(current.launchSpec);
            if (prevLaunch?.kind === 'jar') {
              const { target: launchAbs } = await validateSafeServerPath(serverDir, prevLaunch.jar);
              await snapshot(launchAbs, prevLaunch.jar).catch(() => undefined);
            }
            await this.options.db.transaction((tx) =>
              tx
                .update(servers)
                .set({
                  loader: newPack.target.loader,
                  mcVersion: newPack.target.mcVersion,
                  loaderVersion: resolved.loaderVersion,
                  requiredJavaMajor: resolved.requiredJavaMajor,
                  modpack: JSON.stringify(newPack.ref),
                  installState: 'pending',
                  installError: null,
                  installErrorRef: null,
                  updatedAt: new Date(),
                })
                .where(eq(servers.id, server.id)),
            );
            await this.options.install.runLocked(server.id, { checkJava: true, skipModpack: true });
          } else {
            await this.options.db.transaction((tx) =>
              tx
                .update(servers)
                .set({
                  modpack: JSON.stringify(newPack.ref),
                  updatedAt: new Date(),
                })
                .where(eq(servers.id, server.id)),
            );
          }

          const warnings = new MsgList();
          const newProfile = getLoaderProfile(newPack.target.loader);
          if (newProfile !== null) {
            try {
              await scanServer({
                db: this.options.db,
                modrinth: this.options.modrinth,
                profile: newProfile,
                serverDir,
                serverId: server.id,
                fresh: true,
              });
            } catch (scanError) {
              this.logger.warn({ err: scanError, serverId: server.id }, 'Modpack update: scanning mods failed');
              warnings.push(msg('MODPACK_SCAN_WARN'));
            }
          } else {
            await this.options.db.transaction((tx) => tx.delete(modsTable).where(eq(modsTable.serverId, server.id)));
          }

          return {
            serverId: server.id,
            fromVersionId: currentRef.versionId,
            fromVersionNumber: currentRef.versionNumber,
            toVersionId: newPack.ref.versionId,
            toVersionNumber: newPack.ref.versionNumber,
            loaderChanged,
            safetyBackupId: safety?.id ?? null,
            modsAdded: plan.modsAdded,
            modsUpdated: plan.modsUpdated,
            modsRemoved: plan.modsRemoved,
            modsSkippedRemovedByUser: plan.modsSkippedRemovedByUser,
            keptUserFiles: plan.keptUserFiles.map((entry) => entry.path),
            newFiles: plan.newFiles,
            warnings: warnings.texts,
            warningRefs: warnings.refs,
          };
        } catch (applyError) {
          if (mutated) {
            await this.rollback({
              serverId: server.id,
              serverDir,
              created,
              restorable,
              previousManifestRaw,
              previousServer,
              loaderChanged,
            });
            job.rolledBack = true;
          }
          throw applyError;
        }
      });
    } finally {
      await rm(packDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async stageDownloads(
    job: ModpackUpdateJob,
    plan: ModpackUpdatePlan,
    stagingDir: string,
    dlTmpDir: string,
    stagedFiles: Map<string, string>,
    signal: AbortSignal,
  ): Promise<void> {
    const missing: Array<Extract<PackInventoryEntry, { source: 'download' }>> = [];
    const seen = new Set<string>();
    for (const write of plan.writes) {
      if (write.entry.source !== 'download') continue;
      if (stagedFiles.has(write.entry.path) || seen.has(write.entry.path)) continue;
      seen.add(write.entry.path);
      missing.push(write.entry);
    }
    if (missing.length === 0) return;
    job.phase = 'download';
    let done = 0;
    job.progress = { done, total: missing.length };
    const downloader: DownloaderOptions = { ...this.options.downloader, signal };
    const filesDir = path.join(stagingDir, 'files');
    await mkdir(filesDir, { recursive: true });
    let index = stagedFiles.size;
    await mapLimit(missing, DOWNLOAD_CONCURRENCY, async (entry) => {
      this.checkAborted();
      const dest = path.join(filesDir, `${index++}-${path.posix.basename(entry.path)}`);
      await this.options.modpacks.downloadPackFile(entry.packFile, dest, dlTmpDir, downloader);
      stagedFiles.set(entry.path, dest);
      done++;
      job.progress = { done, total: missing.length };
    });
  }

  // Copies replaced and removed mod jars into mods_backup/ so the previous mods survive even after a successful update.
  private async backupReplacedMods(serverDir: string, loader: Server['loader'], plan: ModpackUpdatePlan): Promise<void> {
    const toBackup = new Set<string>();
    for (const rem of plan.removals) {
      if (rem.isMod) toBackup.add(rem.relPath);
    }
    for (const write of plan.writes) {
      if (write.isMod && !write.isNewConflict) toBackup.add(write.targetRelPath);
    }
    if (toBackup.size === 0) return;
    const backupDirName = getLoaderProfile(loader)?.backupDir ?? 'mods_backup';
    const backupDir = path.join(serverDir, backupDirName);
    const prefix = `modpack-${stamp(new Date())}-`;
    for (const relPath of toBackup) {
      const { target } = await validateSafeServerPath(serverDir, relPath);
      const info = await lstat(target).catch(() => null);
      if (info === null || info.isSymbolicLink() || !info.isFile()) continue;
      await mkdir(backupDir, { recursive: true });
      const dest = path.join(backupDir, `${prefix}${path.posix.basename(relPath)}`);
      await copyFile(target, dest);
    }
  }

  private async rollback(ctx: {
    serverId: string;
    serverDir: string;
    created: readonly string[];
    restorable: ReadonlyArray<{ targetAbs: string; backupAbs: string }>;
    previousManifestRaw: Buffer | null;
    previousServer: {
      loader: Server['loader'];
      mcVersion: string;
      loaderVersion: string | null;
      requiredJavaMajor: number | null;
      launchSpec: string | null;
      installState: Server['installState'];
      installError: string | null;
      installErrorRef: string | null;
      modpack: string | null;
    };
    loaderChanged: boolean;
  }): Promise<void> {
    for (const file of [...ctx.created].reverse()) {
      await rm(file, { force: true }).catch(() => undefined);
      await pruneEmptyParents(ctx.serverDir, path.dirname(file)).catch(() => undefined);
    }
    for (const entry of [...ctx.restorable].reverse()) {
      await mkdir(path.dirname(entry.targetAbs), { recursive: true }).catch(() => undefined);
      await copyFile(entry.backupAbs, entry.targetAbs).catch((error: unknown) => {
        this.logger.error({ err: error, serverId: ctx.serverId, file: entry.targetAbs }, 'Modpack rollback: file could not be restored');
      });
    }
    const { target: manifestTarget } = await validateSafeServerPath(ctx.serverDir, MANIFEST_REL_PATH).catch(() => ({
      target: path.join(ctx.serverDir, MANIFEST_REL_PATH),
    }));
    if (ctx.previousManifestRaw !== null) {
      await mkdir(path.dirname(manifestTarget), { recursive: true }).catch(() => undefined);
      await writeFile(manifestTarget, ctx.previousManifestRaw).catch(() => undefined);
    } else {
      await rm(manifestTarget, { force: true }).catch(() => undefined);
    }
    await this.options.db
      .transaction((tx) =>
        tx
          .update(servers)
          .set({
            ...ctx.previousServer,
            updatedAt: new Date(),
          })
          .where(eq(servers.id, ctx.serverId)),
      )
      .catch((error: unknown) => {
        this.logger.error({ err: error, serverId: ctx.serverId }, 'Modpack rollback: database row could not be restored');
      });
    if (ctx.loaderChanged) {
      this.options.bus.emit({
        type: 'install.state',
        serverId: ctx.serverId,
        installState: ctx.previousServer.installState,
        installError: ctx.previousServer.installError,
        installErrorRef: parseRef(ctx.previousServer.installErrorRef),
      });
    }
    const oldProfile = getLoaderProfile(ctx.previousServer.loader);
    if (oldProfile !== null) {
      await scanServer({
        db: this.options.db,
        modrinth: this.options.modrinth,
        profile: oldProfile,
        serverDir: ctx.serverDir,
        serverId: ctx.serverId,
        fresh: true,
      }).catch(() => undefined);
    }
  }

  private async loadOrRebuildManifest(
    serverDir: string,
    currentRef: ModpackRef,
    oldPackDir: string,
  ): Promise<{ manifest: ModpackManifest; raw: Buffer | null; rebuilt: boolean }> {
    const stored = await readManifest(serverDir);
    if (stored !== null && stored.manifest.versionId === currentRef.versionId && stored.manifest.projectId === currentRef.projectId) {
      return { manifest: stored.manifest, raw: stored.raw, rebuilt: false };
    }
    // Servers installed before manifests existed (or missing one): rebuild from the old .mrpack archive.
    const oldPack = await this.options.modpacks.downloadPackArchive(
      currentRef.projectId,
      currentRef.versionId,
      oldPackDir,
      this.abort.signal,
    );
    const oldUnpacked = path.join(oldPackDir, 'unpacked');
    await extractZip(oldPack.archive, oldUnpacked, {
      maxBytes: MAX_PACK_BYTES * 2,
      maxEntries: MAX_OVERRIDE_ENTRIES,
      checkpoint: () => this.checkAborted(),
    });
    const oldInventory = await collectPackInventory(oldPack.index, oldUnpacked, serverDir);
    return {
      manifest: manifestFromInventory(currentRef, oldInventory),
      raw: stored?.raw ?? null,
      rebuilt: true,
    };
  }

  private checkAborted(): void {
    if (this.abort.signal.aborted) {
      throw new AppError(500, 'MODPACK_UPDATE_ABORTED', 'The modpack update was cancelled.');
    }
  }

  private isLoaderChanged(server: Server, loader: Server['loader'], mcVersion: string, loaderVersion: string | null): boolean {
    return loader !== server.loader || mcVersion !== server.mcVersion || loaderVersion !== server.loaderVersion;
  }

  private requireModpack(server: Server): ModpackRef {
    if (server.game !== 'minecraft') throw new AppError(409, 'GAME_FEATURE_UNSUPPORTED', 'This game does not support Modrinth modpacks.');
    const ref = parseModpackRef(server.modpack);
    if (ref === null) throw new AppError(409, 'SERVER_NOT_MODPACK', 'This server was not created from a modpack.');
    return ref;
  }

  private assertStopped(server: Server): void {
    if (this.options.manager.isRunning(server.id)) throw new AppError(409, 'SERVER_RUNNING', 'The server is running. Please stop it first.');
  }

  private assertNotBusy(server: Server): void {
    if (this.options.install.isBusy(server.id) || server.installState === 'installing') {
      throw new AppError(409, 'INSTALL_IN_PROGRESS', 'The installation is already running.');
    }
    if (this.options.backups.isBusy(server.id)) {
      throw new AppError(409, 'BACKUP_IN_PROGRESS', 'A backup is currently running for this server.');
    }
  }

  private async worldVersion(server: Server): Promise<{ name: string | null; dataVersion: number | null } | null> {
    const dir = this.serverDir(server.id);
    try {
      const level = await readLevelName(dir);
      const info = await readLevelDat(path.join(dir, level, 'level.dat'));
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

async function pruneEmptyParents(root: string, startDir: string): Promise<void> {
  const resolvedRoot = path.resolve(root);
  let cur = path.resolve(startDir);
  while (cur !== resolvedRoot && cur.startsWith(resolvedRoot + path.sep)) {
    const rel = path.relative(resolvedRoot, cur).replaceAll('\\', '/');
    if (KEEP_TOP_DIRS.has(rel.toLowerCase())) break;
    const entries = await readdir(cur).catch(() => null);
    if (entries === null || entries.length > 0) break;
    await rmdir(cur).catch(() => undefined);
    cur = path.dirname(cur);
  }
}
