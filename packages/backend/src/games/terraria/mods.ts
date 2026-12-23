import { open, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { servers, type Server } from '../../db/schema.js';
import { AppError } from '../../http/errors.js';
import { assertFreeSpace, type FreeSpaceReader } from '../../lib/disk.js';
import type { KeyedLock } from '../../lib/keyed-lock.js';
import type { Leftovers } from '../../lib/leftovers.js';
import type { Logger } from '../../lib/logger.js';
import { copyServerFile, removeFromServer } from '../../lib/server-files.js';
import type { ServerRuntimeGuard } from '../../mods/runtime-guard.js';
import type { SteamCmd } from '../../steam/steamcmd.js';
import type { WorkshopPagesApi } from '../../steam/workshop-page.js';
import { workshopIdOf, type WorkshopApi, type WorkshopDetails } from '../zomboid/workshop.js';
import { parseTerrariaSettings } from './adapter.js';
import { modFile, readMods, saveMods, writeEnabled, type InstalledMod, type ModStore } from './mod-store.js';
import { isModName, readTmod, satisfies, type ModReference, type TmodInfo } from './tmod.js';

// Mods of a Terraria server with tModLoader, from the Steam Workshop of tModLoader. SteamCMD downloads the items without
// an account into a working folder of WorldFoundry. Everything is downloaded and checked before the first file of the
// server changes, and only that last step takes the lock of the server.
export const TMODLOADER_WORKSHOP_APP = 1281930;
const MIB = 1024 * 1024;
// the most mods one installation or update may bring on top of those it was asked for
const MAX_MODS = 100;
// SteamCMD gives up on an item now and then and has it at the next try
const DOWNLOAD_TRIES = 2;
// Older folders hold mods for an earlier Terraria (1.4.3 and the time of the change to 1.4.4), which no longer load
const OLDEST_RELEASE = '2023.4';

export const TmodInstallSchema = z.object({ item: z.string().min(1).max(500) }).strict();
export const TmodUpdateSchema = z.object({ name: z.string().refine(isModName).optional() }).strict();
export const TmodToggleSchema = z.object({ enabled: z.boolean() }).strict();

export interface TmodView {
  // the server runs tModLoader; false: mods cannot be changed
  tmodloader: boolean;
  // the installed tModLoader; null: none yet
  version: string | null;
  // tModLoader has been updated since a mod was chosen for it
  programUpdated: boolean;
  mods: Array<Omit<InstalledMod, 'requires' | 'tmodloader'> & { neededBy: string[] }>;
  // files the user put into the folder: WorldFoundry leaves them alone
  own: Array<{ file: string; name: string | null; version: string | null; enabled: boolean }>;
  // what is being installed or updated right now
  task: TmodTask | null;
}

export interface TmodTask {
  step: 'check' | 'download' | 'install';
  names: string[];
}

export interface TmodChange {
  mods: Array<{ name: string; displayName: string; version: string }>;
  // the "Required items" of these mods could not be read; what they cannot do without is there
  unchecked: string[];
}

interface PlannedMod extends TmodInfo {
  source: string;
  workshopId: string;
  updatedAt: number | null;
}

// "2026.10.3.1" and "2026.10" -> 202610, to compare the monthly releases
const monthOf = (version: string): number => {
  const [year = 0, month = 0] = version.split('.').map(Number);
  return year * 100 + month;
};
const releaseOf = (version: string): string => version.split('.').slice(0, 2).join('.');
const isOlder = (mod: Pick<InstalledMod, 'tmodloader'>, version: string): boolean => monthOf(mod.tmodloader) !== monthOf(version);

const needs = (mod: { requires: readonly ModReference[] }, name: string): boolean => mod.requires.some((reference) => reference.name === name);

export interface TmodServiceOptions {
  db: Db;
  serversDir: string;
  // working folder of the downloads alone; everything in it is deleted at the start
  tmpDir: string;
  lock: KeyedLock;
  leftovers: Leftovers;
  guard: ServerRuntimeGuard;
  api: WorkshopApi;
  pages: WorkshopPagesApi;
  steam: Pick<SteamCmd, 'workshopDownload'>;
  freeSpace: FreeSpaceReader;
  logger: Logger;
}

export class TerrariaModsService {
  private readonly tasks = new Map<string, TmodTask>();
  private readonly running = new Set<Promise<unknown>>();
  private readonly stopping = new AbortController();

  constructor(private readonly options: TmodServiceOptions) {}

  private async server(serverId: string): Promise<{ dir: string; tmodloader: boolean; version: string | null }> {
    const row: Server | undefined = (await this.options.db.select().from(servers).where(eq(servers.id, serverId)))[0];
    if (row === undefined) throw new AppError(404, 'SERVER_NOT_FOUND', 'The server was not found.');
    if (row.game !== 'terraria') throw new AppError(409, 'GAME_FEATURE_UNSUPPORTED', 'These mods are only available for Terraria servers.', undefined, { game: row.game });
    const { program, installedProgram, version } = parseTerrariaSettings(row);
    const tmodloader = program === 'tmodloader';
    return { dir: path.join(this.options.serversDir, row.id), tmodloader, version: tmodloader && installedProgram === program && version !== '' ? version : null };
  }

  // the server of a change: it runs tModLoader, which is installed
  private async moddable(serverId: string): Promise<{ dir: string; version: string }> {
    const { dir, tmodloader, version } = await this.server(serverId);
    if (!tmodloader) throw new AppError(409, 'TMODLOADER_REQUIRED', 'This server runs the official Terraria server, which loads no mods. Choose tModLoader as the server program in the settings of the server first.');
    if (version === null) throw new AppError(409, 'TMODLOADER_NOT_INSTALLED', 'tModLoader is not installed yet. Please install the server first.');
    return { dir, version };
  }

  private assertStopped(serverId: string): void {
    if (this.options.guard.isRunning(serverId)) throw new AppError(409, 'SERVER_RUNNING', 'The server is running. Please stop it before changing its mods.');
  }

  async list(serverId: string): Promise<TmodView> {
    const { dir, tmodloader, version } = await this.server(serverId);
    const { mods, own } = await readMods(dir);
    const all = [...mods.values()];
    return {
      tmodloader,
      version,
      programUpdated: version !== null && all.some((mod) => isOlder(mod, version)),
      mods: all
        .map(({ requires: _requires, tmodloader: _tmodloader, ...mod }) => ({ ...mod, neededBy: dependents(mod.name, { mods, own }).map((other) => other.displayName) }))
        .sort((a, b) => a.displayName.localeCompare(b.displayName)),
      own: own.map(({ file, info, enabled }) => ({ file, name: info?.displayName ?? null, version: info?.version ?? null, enabled })),
      task: this.tasks.get(serverId) ?? null,
    };
  }

  // One change of the mods of a server at a time. `task` runs without the lock of the server.
  private async change<T>(serverId: string, step: TmodTask['step'], task: (show: (step: TmodTask['step'], names?: string[]) => void) => Promise<T>): Promise<T> {
    this.assertStopped(serverId);
    this.options.lock.assertFree(serverId);
    if (this.stopping.signal.aborted) throw new AppError(503, 'SHUTTING_DOWN', 'The application is shutting down.');
    if (this.tasks.has(serverId)) throw new AppError(409, 'SERVER_BUSY', 'Another task is changing this server right now. Please try again when it has ended.');
    this.tasks.set(serverId, { step, names: [] });
    const run = task((next, names) => this.tasks.set(serverId, { step: next, names: names ?? this.tasks.get(serverId)?.names ?? [] }));
    this.running.add(run);
    try {
      return await run;
    } finally {
      this.running.delete(run);
      this.tasks.delete(serverId);
    }
  }

  private locked<T>(serverId: string, task: (server: { dir: string; version: string }) => Promise<T>): Promise<T> {
    return this.options.lock.run(serverId, async () => {
      this.assertStopped(serverId);
      return task(await this.moddable(serverId));
    });
  }

  install(serverId: string, item: string): Promise<TmodChange> {
    return this.change(serverId, 'check', async (show) => {
      const { dir } = await this.moddable(serverId);
      const id = workshopIdOf(item);
      if (id === null) throw new AppError(422, 'WORKSHOP_ID_INVALID', 'Please enter a Workshop id or the link of a Workshop item.');
      const present = [...(await readMods(dir)).mods.values()].find((mod) => mod.workshopId === id);
      if (present !== undefined && present.incomplete !== true) throw new AppError(409, 'MOD_ALREADY_INSTALLED', 'This mod is already installed.', undefined, { name: present.displayName });
      return this.bring(serverId, [id], show);
    });
  }

  // The mods with a newer version on the Workshop, and those chosen for another monthly release of tModLoader: the item may
  // hold a file for the new one.
  async updates(serverId: string): Promise<{ updates: string[]; gone: string[] }> {
    const { dir, version } = await this.moddable(serverId);
    const mods = [...(await readMods(dir)).mods.values()];
    const details = new Map((await this.options.api.details(mods.map((mod) => mod.workshopId))).map((entry) => [entry.id, entry]));
    const found = (mod: InstalledMod): WorkshopDetails | null => {
      const entry = details.get(mod.workshopId);
      return entry?.found === true ? entry : null;
    };
    return {
      updates: mods.filter((mod) => found(mod) !== null && (mod.incomplete === true || isOlder(mod, version) || (found(mod)?.updatedAt ?? 0) > (mod.updatedAt ?? 0))).map((mod) => mod.name),
      gone: mods.filter((mod) => found(mod) === null).map((mod) => mod.name),
    };
  }

  // one mod, or all that have an update
  update(serverId: string, name?: string): Promise<TmodChange> {
    return this.change(serverId, 'check', async (show) => {
      const { dir } = await this.moddable(serverId);
      const names = name === undefined ? (await this.updates(serverId)).updates : [name];
      if (names.length === 0) return { mods: [], unchecked: [] };
      const { mods } = await readMods(dir);
      return this.bring(serverId, names.map((entry) => installed(mods, entry).workshopId), show);
    });
  }

  // Switching on also switches on what the mod needs
  async setEnabled(serverId: string, name: string, enabled: boolean): Promise<{ changed: string[] }> {
    return this.change(serverId, 'install', () =>
      this.locked(serverId, async ({ dir }) => {
        const store = await readMods(dir);
        const mod = installed(store.mods, name);
        if (!enabled) assertUnneeded(mod, dependents(name, store).filter((other) => other.enabled));
        const changed = enabled ? enableWithNeeds(store.mods, name) : mod.enabled ? [name] : [];
        mod.enabled = enabled;
        await saveMods(dir, store.mods);
        await writeEnabled(dir);
        return { changed };
      }),
    );
  }

  async remove(serverId: string, name: string): Promise<{ removed: string }> {
    return this.change(serverId, 'install', () =>
      this.locked(serverId, async ({ dir }) => {
        const store = await readMods(dir);
        const mod = installed(store.mods, name);
        assertUnneeded(mod, dependents(name, store));
        // named as incomplete until its file is gone; if that fails, the file is still whole
        store.mods.set(name, { ...mod, incomplete: true });
        await saveMods(dir, store.mods);
        try {
          await removeFromServer(dir, modFile(dir, name));
        } catch (error) {
          store.mods.set(name, mod);
          await saveMods(dir, store.mods).catch(() => undefined);
          throw error;
        }
        store.mods.delete(name);
        await saveMods(dir, store.mods);
        await writeEnabled(dir, name);
        return { removed: name };
      }),
    );
  }

  // ---- download ------------------------------------------------------------------------------

  // Downloads the items with everything they need, and puts them into the server folder
  private async bring(serverId: string, ids: string[], show: (step: TmodTask['step'], names?: string[]) => void): Promise<TmodChange> {
    const { dir, version } = await this.moddable(serverId);
    const work = path.join(this.options.tmpDir, serverId);
    await rm(work, { recursive: true, force: true });
    try {
      const { plan, unchecked } = await this.collect(await readMods(dir), ids, version, work, show);
      show('install');
      return await this.locked(serverId, async (server) => {
        // the server was free meanwhile
        if (monthOf(server.version) !== monthOf(version)) throw new AppError(409, 'SERVER_BUSY', 'Another task is changing this server right now. Please try again when it has ended.');
        const store = await readMods(dir);
        for (const mod of plan) assertFree(mod, store);
        assertComplete(plan, store, null);
        // what a mod needs comes first, so a failure on the way leaves no mod without it
        for (const mod of [...plan].reverse()) await this.place(dir, store.mods, mod, releaseOf(version));
        const enabledBefore = [...store.mods.values()].filter((mod) => mod.enabled).length;
        for (const mod of plan) if (store.mods.get(mod.name)?.enabled === true) enableWithNeeds(store.mods, mod.name);
        if ([...store.mods.values()].filter((mod) => mod.enabled).length !== enabledBefore) await saveMods(dir, store.mods);
        await writeEnabled(dir);
        return { mods: plan.map((mod) => ({ name: mod.name, displayName: mod.displayName, version: mod.version })), unchecked };
      });
    } finally {
      await rm(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch((error: unknown) => this.options.logger.warn({ err: error, serverId }, 'Downloaded mods could not be deleted'));
    }
  }

  // The items, then what they need, then what that needs …; nothing in the server folder changes. An item is looked at
  // once, so a circle of mods that need each other ends.
  private async collect(store: ModStore, roots: string[], version: string, work: string, show: (step: TmodTask['step'], names?: string[]) => void): Promise<{ plan: PlannedMod[]; unchecked: string[] }> {
    const plan = new Map<string, PlannedMod>();
    const seen = new Set(roots);
    const unchecked: string[] = [];
    let pageError: AppError | null = null;
    // what the mods found so far ask of this one
    const enough = (name: string, have: string): boolean => [...plan.values()].every((mod) => mod.requires.every((reference) => reference.name !== name || satisfies(have, reference)));
    for (let level = roots; level.length > 0; ) {
      if (seen.size - roots.length > MAX_MODS) throw new AppError(422, 'TMOD_TOO_MANY', 'The mod needs too many other mods to install them at once.');
      show('check');
      const items = (await this.options.api.details(level)).filter((item) => {
        if (item.found && item.appId === TMODLOADER_WORKSHOP_APP) return true;
        // a required item that is gone or no mod: what the mods say they need decides below
        if (!roots.includes(item.id)) return false;
        if (!item.found) throw new AppError(404, 'WORKSHOP_NOT_FOUND', 'This Workshop item was not found or is not public.');
        throw new AppError(422, 'TMOD_WRONG_APP', 'This Workshop item is not a mod for tModLoader.');
      });
      if (items.length === 0) break;
      const titles = new Map(items.map((item) => [item.id, item.title ?? item.id]));
      show('download', [...titles.values()]);
      await this.download(items, titles, work);
      show('check');
      const next = new Set<string>();
      for (const item of items) {
        const mod: PlannedMod = { ...(await this.choose(work, item.id, titles.get(item.id) as string, version)), workshopId: item.id, updatedAt: item.updatedAt };
        if (plan.has(mod.name)) continue;
        if (!roots.includes(item.id)) {
          // a required mod that the user, or another Workshop item, brought already
          const own = store.own.find((entry) => entry.info?.name === mod.name)?.info;
          const other = store.mods.get(mod.name);
          const have = own ?? (other !== undefined && other.incomplete !== true && other.workshopId !== item.id ? other : undefined);
          if (have !== undefined && enough(mod.name, have.version)) continue;
        }
        assertFree(mod, store);
        plan.set(mod.name, mod);
        const required = await this.options.pages.requiredItems(item.id, this.stopping.signal).catch((error: unknown) => {
          if (!(error instanceof AppError) || this.stopping.signal.aborted) throw error;
          pageError ??= error;
          unchecked.push(mod.displayName);
          return [];
        });
        for (const id of required) if (!seen.has(id)) next.add(id);
      }
      level = [...next].filter((id) => {
        const present = [...store.mods.values()].find((mod) => mod.workshopId === id);
        return present === undefined || present.incomplete === true || !enough(present.name, present.version);
      });
      for (const id of level) seen.add(id);
    }
    assertComplete([...plan.values()], store, pageError);
    return { plan: [...plan.values()], unchecked };
  }

  private async download(items: readonly WorkshopDetails[], titles: ReadonlyMap<string, string>, work: string): Promise<void> {
    await assertFreeSpace(this.options.freeSpace, this.options.tmpDir, items.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 64 * MIB), 'mods');
    let missing = items.map((item) => item.id);
    let output: string[] = [];
    for (let attempt = 0; attempt < DOWNLOAD_TRIES && missing.length > 0; attempt++) {
      const { done, tail } = await this.options.steam.workshopDownload({ appId: TMODLOADER_WORKSHOP_APP, ids: missing, dir: work, signal: this.stopping.signal, onLine: () => undefined });
      missing = missing.filter((id) => !done.has(id));
      output = tail;
    }
    const [first] = missing;
    if (first === undefined) return;
    const name = titles.get(first) ?? first;
    this.options.logger.warn({ item: first, output }, 'SteamCMD could not download a Workshop item');
    throw new AppError(502, 'TMOD_DOWNLOAD_FAILED', `SteamCMD could not download "${name}" from the Steam Workshop. Please try again later.`, undefined, { name });
  }

  // An item holds one file per monthly release of tModLoader it was published for, in folders like 2026.9. tModLoader takes
  // the newest one that is not newer than itself.
  private async choose(work: string, id: string, title: string, version: string): Promise<TmodInfo & { source: string }> {
    const item = path.join(work, 'steamapps', 'workshop', 'content', String(TMODLOADER_WORKSHOP_APP), id);
    const releases = (await readdir(item, { withFileTypes: true }).catch(() => []))
      .filter((entry) => entry.isDirectory() && /^\d{4}\.\d{1,2}$/.test(entry.name) && monthOf(entry.name) <= monthOf(version) && monthOf(entry.name) >= monthOf(OLDEST_RELEASE))
      .map((entry) => entry.name)
      .sort((a, b) => monthOf(b) - monthOf(a));
    for (const release of releases) {
      // isFile() is false for a link
      const file = (await readdir(path.join(item, release), { withFileTypes: true })).filter((entry) => entry.isFile() && entry.name.endsWith('.tmod')).map((entry) => entry.name).sort()[0];
      if (file === undefined) continue;
      const source = path.join(item, release, file);
      const handle = await open(source, 'r');
      try {
        return { ...(await readTmod(handle, { checksum: true })), source };
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== 'TMOD_INVALID') throw error;
        throw new AppError(422, 'TMOD_INVALID', `"${title}": ${error.message}`, undefined, { name: title });
      } finally {
        await handle.close();
      }
    }
    throw new AppError(422, 'TMOD_NO_VERSION', `"${title}" has no version for tModLoader ${version}.`, undefined, { name: title, version });
  }

  // ---- the server folder ---------------------------------------------------------------------

  // Puts one mod in the place of its old version. The list on the disk names it as incomplete before its file changes. The
  // file is replaced in one step: when that fails, the old one is still there, and the list says so again.
  private async place(dir: string, mods: Map<string, InstalledMod>, mod: PlannedMod, release: string): Promise<void> {
    const before = mods.get(mod.name);
    const { source, ...info } = mod;
    const next: InstalledMod = { ...info, tmodloader: release, enabled: before?.enabled ?? true };
    mods.set(mod.name, { ...next, incomplete: true });
    await saveMods(dir, mods);
    try {
      await copyServerFile(dir, source, modFile(dir, mod.name));
    } catch (error) {
      if (before === undefined) mods.delete(mod.name);
      else mods.set(mod.name, before);
      // if even that fails, it stays listed as incomplete and can be installed again or removed
      await saveMods(dir, mods).catch(() => undefined);
      throw error;
    }
    mods.set(mod.name, next);
    await saveMods(dir, mods);
  }

  // ---- start and end of WorldFoundry -----------------------------------------------------------

  async recoverInterrupted(): Promise<void> {
    await this.options.leftovers.addContents(this.options.tmpDir);
  }

  async shutdown(): Promise<void> {
    this.stopping.abort();
    await Promise.allSettled(this.running);
  }
}

function installed(mods: ReadonlyMap<string, InstalledMod>, name: string): InstalledMod {
  const mod = mods.get(name);
  if (mod === undefined) throw new AppError(404, 'TMOD_NOT_FOUND', 'This mod is not installed.');
  return mod;
}

// the mods that need this one, also those the user put there
const dependents = (name: string, { mods, own }: ModStore): Array<{ name: string; displayName: string; enabled: boolean }> =>
  [...mods.values(), ...own.flatMap(({ info, enabled }) => (info === null ? [] : [{ ...info, enabled }]))].filter((mod) => mod.name !== name && needs(mod, name));

function assertUnneeded(mod: InstalledMod, others: ReadonlyArray<{ name: string; displayName: string }>): void {
  if (others.length === 0) return;
  const names = others.map((other) => other.displayName).join(', ');
  throw new AppError(409, 'MOD_REQUIRED_BY_OTHERS', `"${mod.displayName}" is required by other mods: ${names}.`, { dependents: others.map((other) => ({ id: other.name, name: other.displayName })) }, { name: mod.displayName, dependents: names });
}

function enableWithNeeds(mods: ReadonlyMap<string, InstalledMod>, name: string): string[] {
  const changed: string[] = [];
  const visited = new Set<string>();
  const queue = [name];
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    const mod = mods.get(next);
    if (mod === undefined || visited.has(next)) continue;
    visited.add(next);
    if (!mod.enabled) changed.push(next);
    mod.enabled = true;
    queue.push(...mod.requires.map((reference) => reference.name));
  }
  return changed;
}

// Whether the place of a mod is free: a file the user put there is never replaced, and neither is a mod of another item
// with the same name. Windows does not tell the names "Mod" and "mod" apart.
function assertFree(mod: Pick<PlannedMod, 'name' | 'displayName' | 'workshopId'>, { mods, own }: ModStore): void {
  const same = (name: string): boolean => name.toLowerCase() === mod.name.toLowerCase();
  const file = own.find((entry) => entry.info?.name === mod.name || same(entry.file.slice(0, -'.tmod'.length)))?.file;
  if (file !== undefined) throw new AppError(409, 'TMOD_FILE_NOT_OURS', `The folder tmodloader/Mods already has the file "${file}", which WorldFoundry did not install. Remove it first to install "${mod.displayName}" from the Workshop.`, undefined, { file, name: mod.displayName });
  const other = [...mods.values()].find((entry) => same(entry.name) && (entry.name !== mod.name || entry.workshopId !== mod.workshopId));
  if (other !== undefined) throw new AppError(409, 'TMOD_NAME_TAKEN', `"${mod.displayName}" has the same internal name as the installed mod "${other.displayName}". Remove that one first.`, undefined, { name: mod.displayName, other: other.displayName });
}

// tModLoader switches off a mod that lacks another one, or has it in a version that does not fit. That is checked before
// anything is installed: for the new mods, and for the present ones that need a mod which is replaced.
function assertComplete(plan: readonly PlannedMod[], { mods, own }: ModStore, pageError: AppError | null): void {
  const present: TmodInfo[] = [...own.flatMap(({ info }) => (info === null ? [] : [info])), ...[...mods.values()].filter((mod) => mod.incomplete !== true)];
  const result = new Map<string, TmodInfo>([...present, ...plan].map((mod) => [mod.name, mod]));
  const planned = new Set(plan.map((mod) => mod.name));
  for (const mod of result.values()) {
    for (const reference of mod.requires) {
      if (!planned.has(mod.name) && !planned.has(reference.name)) continue;
      const have = result.get(reference.name);
      if (have === undefined) {
        // perhaps it stands on the page that could not be read
        if (pageError !== null) throw pageError;
        throw new AppError(422, 'TMOD_REFERENCE_MISSING', `"${mod.displayName}" needs the mod ${reference.name}, which is not installed and not among its required items on the Workshop. Install that mod first.`, undefined, { name: mod.displayName, missing: reference.name });
      }
      if (!satisfies(have.version, reference)) {
        throw new AppError(422, 'TMOD_REFERENCE_VERSION', `"${mod.displayName}" needs ${have.displayName} ${reference.version}, but the version here would be ${have.version}.`, undefined, { name: mod.displayName, other: have.displayName, needed: reference.version ?? '', version: have.version });
      }
    }
  }
}
