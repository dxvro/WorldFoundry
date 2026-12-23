import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { openSource, type TarSource } from '../archive/tar.js';
import { AppError } from '../http/errors.js';
import { readHandleLimited } from '../lib/read-limited.js';
import { assertInServer, ServerFileReader } from '../lib/server-files.js';
import { loadProperties } from '../properties/store.js';

export const MANIFEST_NAME = 'worldfoundry-backup.json';
export const DEFAULT_LEVEL = 'world';
// Held open and locked by a running server (Windows refuses to read it); the server recreates it at start
const EXCLUDED_NAMES: ReadonlySet<string> = new Set(['session.lock']);
// Caches that mods keep inside the world and rebuild on their own when missing. They can be far larger than the world
// itself (a warmed LOD store reaches the size of the region files) and are written while saving is paused, so a copy
// would be both huge and possibly torn. A restore replaces the whole world folder, so the mod starts from an empty cache.
const REBUILDABLE_DIRS: ReadonlySet<string> = new Set([
  // LOD Server Support (lod-server-support): store of prepared LOD columns (older versions used vss-lod)
  'lss-lod',
  'vss-lod',
]);
const REBUILDABLE_FILES = /^DistantHorizons\.sqlite(-wal|-shm|-journal)?$/;

// session.lock and the rebuildable caches: what neither a backup nor a copy of a world carries
export const leftOut = (name: string, isDir: boolean): boolean =>
  EXCLUDED_NAMES.has(name) || (isDir ? REBUILDABLE_DIRS.has(name) : REBUILDABLE_FILES.test(name));
const MAX_DEPTH = 64;

// What "configuration" means for a backup: the files an admin edits, not the (large) data of plugins
export const CONFIG_FILES: readonly string[] = [
  'server.properties',
  'ops.json',
  'whitelist.json',
  'banned-players.json',
  'banned-ips.json',
  'bukkit.yml',
  'spigot.yml',
  'paper.yml',
  'commands.yml',
  'permissions.yml',
  'help.yml',
];
export const CONFIG_DIRS: readonly string[] = ['config', 'defaultconfigs'];

// Vanilla keeps the dimensions of a world below its folder (DIM-1, DIM1); Bukkit-based servers (Paper) put
// the Nether and the End next to it as <level>_nether and <level>_the_end
export const worldNames = (level: string): string[] => [level, `${level}_nether`, `${level}_the_end`];

// Folders the server, the loader or the mods own: a world with one of these names would clash with them
// (and a backup or import would treat their content as a world)
const SERVER_OWNED_NAMES: ReadonlySet<string> = new Set([
  'mods',
  'plugins',
  'config',
  'libraries',
  'logs',
  'crash-reports',
  'versions',
  'cache',
  'defaultconfigs',
  '.fabric',
  '.mixin.out',
]);
// reserved device names on Windows, with or without an extension ("nul", "CON.txt", "com1 .x")
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9]) *(\..*)?$/i;

// a single folder name next to server.jar: no separators, no drive letters, no "." or ".." and no trailing dot or blank;
// not hidden (leading dot), not a folder the server owns and not a Windows device name
export function isValidLevelName(raw: string): boolean {
  const name = raw.trim();
  if (name === '' || name.length > 100 || name.startsWith('.') || /[\\/:*?"<>|\u0000-\u001f]/.test(name) || /[ .]$/.test(name)) return false;
  return !SERVER_OWNED_NAMES.has(name.toLowerCase()) && !WINDOWS_DEVICE.test(name);
}

export function validateLevelName(raw: string): string {
  if (!isValidLevelName(raw)) {
    throw new AppError(422, 'BACKUP_LEVEL_INVALID', `The world name "${raw.slice(0, 60)}" in server.properties (level-name) is invalid and cannot be backed up.`, undefined, { levelName: raw.slice(0, 60) });
  }
  return raw.trim();
}

export async function readLevelName(serverDir: string): Promise<string> {
  const { doc } = await loadProperties(serverDir);
  const raw = doc.get('level-name');
  return validateLevelName(raw === undefined || raw.trim() === '' ? DEFAULT_LEVEL : raw);
}

export interface Collected {
  sources: TarSource[];
  fileCount: number;
  rawBytes: number;
  worlds: string[];
  configItems: string[];
  skipped: string[];
}

async function walk(root: string, abs: string, rel: string, out: Collected, depth: number): Promise<void> {
  if (depth > MAX_DEPTH) throw new AppError(422, 'BACKUP_TOO_DEEP', `The folder structure under "${rel}" is nested too deeply.`, undefined, { path: rel });
  const info = await lstat(abs);
  out.sources.push({ kind: 'dir', name: rel, mtimeMs: info.mtimeMs, mode: 0o755 });
  const entries = (await readdir(abs, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (leftOut(entry.name, entry.isDirectory())) continue;
    const childRel = `${rel}/${entry.name}`;
    const childAbs = path.join(abs, entry.name);
    if (entry.isSymbolicLink()) {
      out.skipped.push(childRel);
    } else if (entry.isDirectory()) {
      await walk(root, childAbs, childRel, out, depth + 1);
    } else if (entry.isFile()) {
      const stats = await lstat(childAbs);
      out.sources.push({ kind: 'file', name: childRel, file: childAbs, root, size: stats.size, mtimeMs: stats.mtimeMs, mode: 0o644 });
      out.fileCount++;
      out.rawBytes += stats.size;
    }
  }
}

const exists = (file: string): Promise<'file' | 'dir' | null> =>
  lstat(file).then(
    (info) => (info.isDirectory() ? 'dir' : info.isFile() ? 'file' : null),
    () => null,
  );

// The same for a configDir, which can lie deeper: a link on the way to it counts like one in its place
async function isConfigDir(root: string, name: string): Promise<boolean> {
  let at = root;
  for (const part of name.split('/')) {
    at = path.join(at, part);
    if ((await exists(at)) !== 'dir') return false;
  }
  return true;
}

// What a backup of one server contains, relative to `root`: the world folders (always) and the configuration
// (when asked). Minecraft reads its world name from server.properties; other games name fixed folders.
export interface BackupLayout {
  root: string;
  // no link on the way from this folder to `root` may lead out of it; default: the server folder
  linkRoot?: string;
  levelName: string;
  worlds: (level: string) => string[];
  configFiles: readonly string[];
  // folders; one can lie deeper than directly in `root` ("a/b", with this slash on every system)
  configDirs: readonly string[];
  // Items this server does not back up with its settings of now, though a backup of it can hold them. assertUsable
  // decides about such a backup.
  otherConfigItems?: readonly string[];
  // Whether a file is a configFile of the same game with other settings (its name contains the port, for example)
  otherConfigFile?: (name: string) => boolean;
  // true: the game can pause saving (Minecraft: save-off / save-all flush / save-on), so the archive is written while it runs
  live: boolean;
  // A console command that saves the world while the server runs (ARK: SaveWorld). Without `live`, a running server is
  // backed up by sending it and waiting until the save files stop changing. Absent: a running server has to stop for
  // the backup (the core stops it, backs up and starts it again).
  saveCommand?: string;
  validateLevel: (level: string) => string;
  // Throws when the server cannot use worlds of this (valid) level with its settings of now. Asked before a restore and an
  // import; a check of the backup does not care.
  assertUsable?: (level: string) => void;
}

// The game can turn a folder on the way to its worlds into a link to another server. A backup would read that server, and
// a restore would replace its files. Links to single worlds inside `root` are not followed anyway (see walk).
export const assertLayoutInside = (layout: Pick<BackupLayout, 'root' | 'linkRoot'>, serverDir: string): Promise<void> => assertInServer(layout.linkRoot ?? serverDir, layout.root);

export async function minecraftLayout(serverDir: string): Promise<BackupLayout> {
  return { root: serverDir, levelName: await readLevelName(serverDir), worlds: worldNames, configFiles: CONFIG_FILES, configDirs: CONFIG_DIRS, live: true, validateLevel: validateLevelName };
}

export async function collectSources(serverDir: string, level: string, includeConfig: boolean): Promise<Collected> {
  return collectLayout({ root: serverDir, worlds: worldNames, configFiles: CONFIG_FILES, configDirs: CONFIG_DIRS }, level, includeConfig);
}

export async function collectLayout(
  layout: Pick<BackupLayout, 'root' | 'linkRoot' | 'worlds' | 'configFiles' | 'configDirs'>,
  level: string,
  includeConfig: boolean,
): Promise<Collected> {
  const serverDir = layout.root;
  // the files are opened later, when a running server may have exchanged them or the folders above
  const root = layout.linkRoot ?? layout.root;
  const CONFIG_FILES = layout.configFiles;
  const CONFIG_DIRS = layout.configDirs;
  const out: Collected = { sources: [], fileCount: 0, rawBytes: 0, worlds: [], configItems: [], skipped: [] };
  for (const name of layout.worlds(level)) {
    if ((await exists(path.join(serverDir, name))) !== 'dir') continue;
    out.worlds.push(name);
    await walk(root, path.join(serverDir, name), name, out, 0);
  }
  if (includeConfig) {
    for (const name of CONFIG_FILES) {
      const abs = path.join(serverDir, name);
      if ((await exists(abs)) !== 'file') continue;
      const stats = await lstat(abs);
      out.sources.push({ kind: 'file', name, file: abs, root, size: stats.size, mtimeMs: stats.mtimeMs, mode: 0o644 });
      out.configItems.push(name);
      out.fileCount++;
      out.rawBytes += stats.size;
    }
    for (const name of CONFIG_DIRS) {
      if (!(await isConfigDir(serverDir, name))) continue;
      out.configItems.push(name);
      await walk(root, path.join(serverDir, name), name, out, 0);
    }
  }
  return out;
}

// cheap check before a backup is queued: is there anything the backup would contain
export async function hasAnyData(serverDir: string, level: string, includeConfig: boolean): Promise<boolean> {
  return hasLayoutData({ root: serverDir, worlds: worldNames, configFiles: CONFIG_FILES, configDirs: CONFIG_DIRS }, level, includeConfig);
}

export async function hasLayoutData(layout: Pick<BackupLayout, 'root' | 'worlds' | 'configFiles' | 'configDirs'>, level: string, includeConfig: boolean): Promise<boolean> {
  const serverDir = layout.root;
  const CONFIG_FILES = layout.configFiles;
  const CONFIG_DIRS = layout.configDirs;
  for (const name of layout.worlds(level)) if ((await exists(path.join(serverDir, name))) === 'dir') return true;
  if (!includeConfig) return false;
  for (const name of CONFIG_FILES) if ((await exists(path.join(serverDir, name))) === 'file') return true;
  for (const name of CONFIG_DIRS) if (await isConfigDir(serverDir, name)) return true;
  return false;
}

// newest modification time below the world folders, for skipping a scheduled backup of an unchanged, stopped server
export async function newestChange(serverDir: string, level: string, worlds: (level: string) => string[] = worldNames): Promise<number> {
  let newest = 0;
  const visit = async (abs: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH) return;
    const info = await lstat(abs).catch(() => null);
    if (info === null) return;
    newest = Math.max(newest, info.mtimeMs);
    if (!info.isDirectory()) return;
    for (const entry of await readdir(abs, { withFileTypes: true }).catch(() => [])) {
      if (!leftOut(entry.name, entry.isDirectory())) await visit(path.join(abs, entry.name), depth + 1);
    }
  };
  for (const name of worlds(level)) await visit(path.join(serverDir, name), 0);
  return newest;
}

// Minecraft keeps writing some files while saving is paused: its autosave rewrites level.dat and level.dat_old, player
// data (playerdata/*.dat and *.dat_old) is written when a player joins or leaves, and mods keep their own data files.
// Only the region files (.mca, .mcc) stay still under save-off. Every other file is read into memory right after the
// flush, so the archive holds the flushed state and a later rewrite cannot break a long copy of a large world.
export const SNAPSHOT_FILE_MAX = 32 * 1024 * 1024;
export const SNAPSHOT_TOTAL_MAX = 256 * 1024 * 1024;
class GrownError extends Error {}
const REGION_FILE = /\.(mca|mcc)$/i;

// what openServerFile throws for a file that is a link to outside or no file at all by now
const REFUSED: ReadonlySet<string> = new Set(['SERVER_FILE_OUTSIDE', 'SERVER_FILE_IRREGULAR']);

export async function snapshotSmallFiles(collected: Collected, fileMax = SNAPSHOT_FILE_MAX, totalMax = SNAPSHOT_TOTAL_MAX, onRefused: (name: string) => void = () => undefined): Promise<Collected> {
  const reader = new ServerFileReader();
  try {
    return await readSmallFiles(collected, fileMax, totalMax, onRefused, reader);
  } finally {
    await reader.close();
  }
}

async function readSmallFiles(collected: Collected, fileMax: number, totalMax: number, onRefused: (name: string) => void, reader: ServerFileReader): Promise<Collected> {
  let total = 0;
  const sources: TarSource[] = [];
  const skipped = [...collected.skipped];
  let fileCount = collected.fileCount;
  let rawBytes = collected.rawBytes;
  for (const source of collected.sources) {
    if (source.kind !== 'file' || REGION_FILE.test(source.name) || source.size > fileMax || total + source.size > totalMax) {
      sources.push(source);
      continue;
    }
    let data: Buffer;
    try {
      const handle = await openSource(source, reader);
      try {
        data = await readHandleLimited(handle, Math.min(fileMax, totalMax - total), () => new GrownError());
      } finally {
        await handle.close();
      }
    } catch (error) {
      // grown since the list was made: too large to be held in memory, like any other large file
      if (error instanceof GrownError) {
        sources.push(source);
        continue;
      }
      const refused = error instanceof AppError && REFUSED.has(error.code);
      if (refused) {
        // like the links that were there from the beginning
        skipped.push(source.name);
        onRefused(source.name);
      } else if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // else gone since the list was made: the flushed world no longer has it
      fileCount--;
      rawBytes -= source.size;
      continue;
    }
    total += data.length;
    rawBytes += data.length - source.size;
    sources.push({ kind: 'bytes', name: source.name, data, mtimeMs: source.mtimeMs, mode: source.mode });
  }
  return { ...collected, sources, skipped, fileCount, rawBytes };
}
