import { and, eq, inArray } from 'drizzle-orm';
import path from 'node:path';
import type { InstallResult, ModBackupList, ModCompatibility, ModVersionAdjustment, ModUpdateLogEntry, RemoveResult, SearchHitDto, SearchResponse, ToggleResult } from '../contract.js';
import type { Db } from '../db/client.js';
import { modDependencies, mods, servers, type Mod, type Server } from '../db/schema.js';
import { AppError } from '../http/errors.js';
import type { Category, ModrinthApi, SearchHit, SearchIndex } from '../modrinth/types.js';
import { defaultDownloaderOptions, type DownloaderOptions } from './downloader.js';
import { DISABLED_SUFFIX } from './files.js';
import { requiredBy } from './graph.js';
import { listModBackups, pruneModBackups, type PruneResult } from './mod-backups.js';
import { setModEnabled } from './toggle.js';
import { lockedFileError, type ModLogger } from './fs-errors.js';
import { installPlan } from './installer.js';
import { installFromCurseForge, type CfInstallResult } from './curseforge.js';
import type { CurseForgeApi } from '../curseforge/client.js';
import { KeyedLock } from '../lib/keyed-lock.js';
import { allowedImageUrl } from '../lib/images.js';
import { assertInServer, removeFromServerRaw, rethrowDeleteError } from '../lib/server-files.js';
import { requireLoaderProfile, type LoaderProfile } from './profile.js';
import { planInstall } from './resolver.js';
import { assertNotRunning, type ServerRuntimeGuard } from './runtime-guard.js';
import { scanServer, type ScanReport } from './scanner.js';
import {
  applyUpdates,
  checkCompatibility,
  checkUpdates,
  DEFAULT_BACKUP_KEEP,
  listUpdateLog,
  loadResolverContext,
  type UpdateCandidate,
  type UpdateEnv,
  type UpdateResult,
} from './updater.js';

export interface ModServiceOptions {
  db: Db;
  modrinth: ModrinthApi;
  guard: ServerRuntimeGuard;
  serversDir: string;
  downloader?: DownloaderOptions;
  logger?: ModLogger;
  lock?: KeyedLock;
  // backups per project kept in <mods|plugins>_backup
  backupKeep?: number;
  // the user's CurseForge key, when one is set: CurseForge mods are then checked for updates and versions too
  curseforgeAccess?: () => Promise<{ api: CurseForgeApi; apiKey: string } | null>;
}

export type { RemoveResult, SearchResponse };

export interface SearchQuery {
  query: string;
  categories: string[];
  limit: number;
  offset: number;
  index: SearchIndex;
}


interface Context {
  server: Server;
  profile: LoaderProfile;
  env: UpdateEnv;
}

// The game can put links in the place of these folders; mods must not be moved to or deleted from another server
async function assertOwnFolders({ env, profile }: Context): Promise<void> {
  for (const folder of [profile.contentDir, profile.backupDir, '.tmp']) await assertInServer(env.serverDir, path.join(env.serverDir, folder));
}

export class ModService {
  private readonly lock: KeyedLock;
  private readonly downloader: DownloaderOptions;
  private readonly backupKeep: number;

  constructor(private readonly options: ModServiceOptions) {
    this.downloader = options.downloader ?? defaultDownloaderOptions();
    this.lock = options.lock ?? new KeyedLock();
    this.backupKeep = options.backupKeep ?? DEFAULT_BACKUP_KEEP;
  }

  private async context(serverId: string): Promise<Context> {
    const server = (await this.options.db.select().from(servers).where(eq(servers.id, serverId)))[0];
    if (server === undefined) throw new AppError(404, 'SERVER_NOT_FOUND', 'The server was not found.');
    const profile = requireLoaderProfile(server.loader);
    const curseforge = (await this.options.curseforgeAccess?.()) ?? null;
    return {
      server,
      profile,
      env: {
        db: this.options.db,
        modrinth: this.options.modrinth,
        profile,
        serverDir: path.join(this.options.serversDir, server.id),
        serverId: server.id,
        downloader: this.downloader,
        mcVersion: server.mcVersion,
        backupKeep: this.backupKeep,
        curseforge: curseforge === null ? null : { ...curseforge, loader: server.loader },
        ...(this.options.logger === undefined ? {} : { logger: this.options.logger }),
      },
    };
  }

  async list(serverId: string): Promise<Mod[]> {
    await this.context(serverId);
    return this.options.db.select().from(mods).where(eq(mods.serverId, serverId)).orderBy(mods.name);
  }

  async categories(): Promise<Category[]> {
    return this.options.modrinth.categories();
  }

  async search(serverId: string, query: SearchQuery): Promise<SearchResponse> {
    const { server, profile } = await this.context(serverId);
    // hard filters first; user categories can only add further AND groups
    const facets: string[][] = [
      [`project_type:${profile.projectType}`],
      [`versions:${server.mcVersion}`],
      profile.loaders.map((loader) => `categories:${loader}`),
      ['server_side:required', 'server_side:optional'],
      ...query.categories.map((category) => [`categories:${category}`]),
    ];
    const result = await this.options.modrinth.search({
      query: query.query,
      facets,
      index: query.index,
      limit: query.limit,
      offset: query.offset,
    });
    const installed = new Map(
      (await this.options.db.select({ projectId: mods.projectId, id: mods.id, enabled: mods.enabled }).from(mods).where(eq(mods.serverId, serverId)))
        .filter((row): row is { projectId: string; id: string; enabled: boolean } => row.projectId !== null)
        .map((row) => [row.projectId, row]),
    );
    const toHit = (hit: SearchHit): SearchHitDto => ({
      projectId: hit.project_id,
      slug: hit.slug,
      title: hit.title,
      description: hit.description,
      author: hit.author,
      categories: hit.categories,
      downloads: hit.downloads,
      follows: hit.follows,
      iconUrl: allowedImageUrl(hit.icon_url),
      serverSide: hit.server_side ?? null,
      installed: installed.has(hit.project_id),
      modId: installed.get(hit.project_id)?.id ?? null,
      enabled: installed.get(hit.project_id)?.enabled ?? true,
    });
    return { hits: result.hits.map(toHit), totalHits: result.total_hits, offset: result.offset, limit: result.limit };
  }

  // the installed mods on another Minecraft version; the files are scanned first so manual changes are included
  compatibility(serverId: string, target: string): Promise<ModCompatibility[]> {
    return this.locked(serverId, false, async ({ env }) => {
      await scanServer(env);
      return checkCompatibility(env, target);
    });
  }

  // After the server was moved to another Minecraft version (the server row already names it): mods with a version
  // for it are updated, the others are switched off together with every mod that needs them, so the server can start.
  // Manual files stay as they are; CurseForge files are handled like Modrinth ones when a CurseForge key is set.
  adaptToVersion(serverId: string): Promise<ModVersionAdjustment> {
    return this.locked(serverId, true, async ({ env }) => {
      await scanServer(env);
      const before = await checkCompatibility(env, env.mcVersion);
      const rows = new Map((await this.options.db.select().from(mods).where(eq(mods.serverId, serverId))).map((row) => [row.id, row]));
      const toUpdate = before.filter((entry) => entry.status === 'update').map((entry) => rows.get(entry.modId)?.projectId ?? null).filter((id): id is string => id !== null);
      const updated: string[] = [];
      if (toUpdate.length > 0) {
        for (const result of await applyUpdates(env, toUpdate)) if (result.status === 'success') updated.push(result.name);
      }
      const after = await checkCompatibility(env, env.mcVersion);
      const disabled: ModVersionAdjustment['disabled'] = [];
      for (const entry of after) {
        if (!entry.enabled || entry.status === 'ok' || entry.status === 'unknown') continue;
        await setModEnabled(env, entry.modId, false, true);
        disabled.push({ name: entry.name, reason: entry.status === 'dependent' ? 'dependent' : 'incompatible', requires: entry.requires });
      }
      return { updated, disabled };
    });
  }

  scan(serverId: string): Promise<ScanReport> {
    return this.locked(serverId, false, async ({ env }) => scanServer({ ...env, fresh: true }));
  }

  install(serverId: string, projectId: string, versionId?: string): Promise<InstallResult> {
    return this.locked(serverId, true, async ({ env }) => {
      await scanServer(env);
      const decision = await planInstall(await loadResolverContext(env), projectId, versionId);
      if (decision.kind === 'flip') {
        await env.db.transaction((tx) =>
          tx.update(mods).set({ isDependency: false, updatedAt: new Date() }).where(eq(mods.id, decision.mod.id)),
        );
        return { installed: [{ ...decision.mod, isDependency: false }], reenabled: [], warnings: [], warningRefs: [] };
      }
      const { installed, reenabled } = await installPlan(env, decision.plan);
      return { installed, reenabled, warnings: decision.plan.warnings, warningRefs: decision.plan.warningRefs };
    });
  }

  remove(serverId: string, modId: string, force: boolean): Promise<RemoveResult> {
    return this.locked(serverId, true, async ({ env }) => {
      const { db } = env;
      const mod = (await db.select().from(mods).where(and(eq(mods.id, modId), eq(mods.serverId, serverId))))[0];
      if (mod === undefined) throw new AppError(404, 'MOD_NOT_FOUND', 'The mod was not found.');

      const dependents = await requiredBy(db, mod.id);
      if (dependents.length > 0 && !force) {
        throw new AppError(
          409,
          'MOD_REQUIRED_BY_OTHERS',
          `"${mod.name}" is required by other mods: ${dependents.map((d) => d.name).join(', ')}.`,
          { dependents: dependents.map((d) => ({ id: d.id, name: d.name })) },
        );
      }
      const required = await db
        .select({ target: modDependencies.dependsOnModId })
        .from(modDependencies)
        .where(and(eq(modDependencies.modId, mod.id), eq(modDependencies.dependencyType, 'required')));
      const targetIds = required.map((row) => row.target).filter((id): id is string => id !== null);

      try {
        // both spellings, so a file switched by hand since the last scan does not stay behind
        const file = path.join(env.serverDir, env.profile.contentDir, mod.fileName);
        await removeFromServerRaw(env.serverDir, file);
        await removeFromServerRaw(env.serverDir, `${file}${DISABLED_SUFFIX}`);
      } catch (error) {
        this.options.logger?.error({ err: error, modId: mod.id, fileName: mod.fileName }, 'Mod file could not be deleted');
        const locked = lockedFileError(error, mod.fileName);
        if (locked !== null) throw locked;
        rethrowDeleteError(error, `${env.profile.contentDir}/${mod.fileName}`);
      }
      await db.transaction((tx) => tx.delete(mods).where(eq(mods.id, mod.id)));

      const orphaned: Mod[] = [];
      if (targetIds.length > 0) {
        const candidates = await db
          .select()
          .from(mods)
          .where(and(inArray(mods.id, targetIds), eq(mods.isDependency, true)));
        for (const candidate of candidates) {
          if ((await requiredBy(db, candidate.id)).length === 0) orphaned.push(candidate);
        }
      }
      return { removed: mod, orphaned };
    });
  }

  setEnabled(serverId: string, modId: string, enabled: boolean, force: boolean): Promise<ToggleResult> {
    return this.locked(serverId, true, async ({ env }) => {
      await scanServer(env);
      return setModEnabled(env, modId, enabled, force);
    });
  }

  async backups(serverId: string): Promise<ModBackupList> {
    const { env } = await this.context(serverId);
    return listModBackups(env, this.backupKeep);
  }

  // not a "mutating" operation: the backup folder is not read by the game, so it may run next to a started server
  cleanBackups(serverId: string): Promise<PruneResult> {
    return this.locked(serverId, false, async ({ env }) => pruneModBackups(env, this.backupKeep, null));
  }

  checkUpdates(serverId: string): Promise<{ updates: UpdateCandidate[]; scan: ScanReport }> {
    return this.locked(serverId, false, async ({ env }) => {
      const scan = await scanServer(env);
      return { updates: await checkUpdates(env), scan };
    });
  }

  applyUpdates(serverId: string, projectIds?: string[]): Promise<{ results: UpdateResult[] }> {
    return this.locked(serverId, true, async ({ env }) => {
      await scanServer(env);
      return { results: await applyUpdates(env, projectIds) };
    });
  }

  async updateLog(serverId: string, limit: number): Promise<ModUpdateLogEntry[]> {
    const { env } = await this.context(serverId);
    return listUpdateLog(env, limit);
  }

  // Installs a CurseForge project and its required dependencies, under the same lock and checks as every other change.
  installFromCurseForge(serverId: string, api: CurseForgeApi, apiKey: string, modId: number, fileId?: number): Promise<CfInstallResult> {
    return this.locked(serverId, true, async ({ server, env }) => {
      await scanServer(env);
      return installFromCurseForge({ ...env, loader: server.loader, mcVersion: server.mcVersion, api, apiKey }, modId, fileId);
    });
  }

  private async locked<T>(serverId: string, mutating: boolean, task: (context: Context) => Promise<T>): Promise<T> {
    const context = await this.context(serverId);
    if (mutating) assertNotRunning(this.options.guard, serverId);
    return this.lock.run(serverId, async () => {
      if (mutating) {
        assertNotRunning(this.options.guard, serverId);
        await assertOwnFolders(context);
      }
      return task(context);
    });
  }
}
