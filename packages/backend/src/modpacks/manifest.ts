import { lstat, mkdir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { entrySegments, resolveEntry, unsafeEntry } from '../archive/safe-path.js';
import { DEFAULT_LEVEL, readLevelName, worldNames } from '../backups/world.js';
import { AppError } from '../http/errors.js';
import { hashFile, removeQuietly } from '../mods/files.js';
import { OVERRIDE_DIRS, serverFiles, type PackFile, type PackIndex } from './mrpack.js';
import type { ModpackRef } from './types.js';

export const MANIFEST_DIR = '.worldfoundry';
export const MANIFEST_FILE = 'modpack-manifest.json';
export const MANIFEST_REL_PATH = `${MANIFEST_DIR}/${MANIFEST_FILE}`;
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_WALK_DEPTH = 64;

const PROTECTED_ROOT_FILES: ReadonlySet<string> = new Set([
  'server.properties',
  'eula.txt',
  'ops.json',
  'whitelist.json',
]);
const BANNED_JSON = /^banned-[^/]+\.json$/i;
const INTERNAL_DIRS: ReadonlySet<string> = new Set(['.worldfoundry', '.modpack']);

const ManifestFileSchema = z.object({
  path: z.string().min(1).max(1024),
  sha512: z.string().regex(/^[0-9a-f]{128}$/i),
});

export const ModpackManifestSchema = z.object({
  format: z.literal(1),
  projectId: z.string().min(1).max(64),
  versionId: z.string().min(1).max(64),
  versionNumber: z.string().max(200),
  files: z.array(ManifestFileSchema).max(100_000),
});

export type ModpackManifestFile = z.infer<typeof ManifestFileSchema>;
export type ModpackManifest = z.infer<typeof ModpackManifestSchema>;

export type PackInventoryEntry =
  | { path: string; sha512: string; source: 'download'; packFile: PackFile }
  | { path: string; sha512: string; source: 'override'; overrideFile: string };

const isEnoent = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';

// Checks every path component below `root` with lstat so neither reads, writes nor deletions ever cross a symlink.
export async function assertNoSymlinks(root: string, segments: readonly string[], rawName?: string): Promise<void> {
  const label = rawName ?? segments.join('/');
  const realRoot = await realpath(root);
  let deepestExisting = root;
  for (let i = 0; i < segments.length; i++) {
    const cur = path.join(root, ...segments.slice(0, i + 1));
    const info = await lstat(cur).catch((error: unknown) => {
      if (isEnoent(error)) return null;
      throw error;
    });
    if (info === null) break;
    if (info.isSymbolicLink()) throw unsafeEntry(label, 'lies behind a symlink');
    if (i < segments.length - 1 && !info.isDirectory()) throw unsafeEntry(label, 'lies behind a symlink');
    deepestExisting = cur;
  }
  const realDeepest = await realpath(deepestExisting);
  if (realDeepest !== realRoot && !realDeepest.startsWith(realRoot + path.sep)) {
    throw unsafeEntry(label, 'lies outside the target folder');
  }
}

// Validates a relative path from a pack or manifest against traversal, Windows rules, and symlinks on disk.
export async function validateSafeServerPath(
  serverDir: string,
  rawPath: string,
): Promise<{ rel: string; segments: string[]; target: string }> {
  const { segments, target } = resolveEntry(serverDir, rawPath);
  await assertNoSymlinks(serverDir, segments, rawPath);
  return { rel: segments.join('/'), segments, target };
}

// Finds world directories in the server folder: level-name from server.properties, default "world", and any folder with level.dat.
export async function detectWorldDirs(serverDir: string): Promise<Set<string>> {
  const names = new Set<string>(worldNames(DEFAULT_LEVEL).map((n) => n.toLowerCase()));
  const level = await readLevelName(serverDir).catch(() => DEFAULT_LEVEL);
  for (const name of worldNames(level)) names.add(name.toLowerCase());
  const entries = await readdir(serverDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const dat = await lstat(path.join(serverDir, entry.name, 'level.dat')).catch(() => null);
    if (dat !== null && !dat.isSymbolicLink() && dat.isFile()) {
      for (const name of worldNames(entry.name)) names.add(name.toLowerCase());
    }
  }
  return names;
}

// Worlds, server.properties, eula.txt, player lists and WorldFoundry's own folders are never overwritten or removed by a pack update.
export function isProtectedPath(relPath: string, worldDirs: ReadonlySet<string>): boolean {
  const segments = relPath.split('/');
  const first = (segments[0] ?? '').toLowerCase();
  if (INTERNAL_DIRS.has(first) || worldDirs.has(first)) return true;
  if (segments.length === 1) {
    if (PROTECTED_ROOT_FILES.has(first) || BANNED_JSON.test(first)) return true;
  }
  return false;
}

export function isModJarPath(relPath: string): boolean {
  const segments = relPath.split('/');
  return segments.length === 2 && segments[0] === 'mods' && /\.jar$/i.test(segments[1] ?? '');
}

export async function readManifest(serverDir: string): Promise<{ manifest: ModpackManifest; raw: Buffer } | null> {
  const { target } = await validateSafeServerPath(serverDir, MANIFEST_REL_PATH);
  const info = await lstat(target).catch((error: unknown) => {
    if (isEnoent(error)) return null;
    throw error;
  });
  if (info === null) return null;
  if (info.isSymbolicLink() || !info.isFile()) throw unsafeEntry(MANIFEST_REL_PATH, 'lies behind a symlink');
  if (info.size > MAX_MANIFEST_BYTES) throw new AppError(422, 'MODPACK_INVALID', 'The stored modpack manifest is larger than allowed.', undefined, { detail: 'manifest too large' });
  const raw = await readFile(target);
  let json: unknown;
  try {
    json = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new AppError(422, 'MODPACK_INVALID', 'The stored modpack manifest is not valid JSON.', undefined, { detail: 'manifest invalid JSON' });
  }
  const parsed = ModpackManifestSchema.safeParse(json);
  if (!parsed.success) {
    throw new AppError(422, 'MODPACK_INVALID', 'The stored modpack manifest has an unexpected format.', undefined, { detail: 'manifest unexpected format' });
  }
  // Re-validate every path: the manifest sits in the server folder where a mod or user could edit it.
  const files: ModpackManifestFile[] = [];
  for (const file of parsed.data.files) {
    const segments = entrySegments(file.path);
    files.push({ path: segments.join('/'), sha512: file.sha512.toLowerCase() });
  }
  return { manifest: { ...parsed.data, files }, raw };
}

export async function writeManifest(serverDir: string, manifest: ModpackManifest): Promise<void> {
  const { target } = await validateSafeServerPath(serverDir, MANIFEST_REL_PATH);
  const dir = path.dirname(target);
  await mkdir(dir, { recursive: true });
  await assertNoSymlinks(serverDir, [MANIFEST_DIR, MANIFEST_FILE], MANIFEST_REL_PATH);
  const sorted: ModpackManifest = {
    ...manifest,
    files: [...manifest.files]
      .map((entry) => ({ path: entrySegments(entry.path).join('/'), sha512: entry.sha512.toLowerCase() }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  };
  const tmp = `${target}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(sorted, null, 2)}\n`, 'utf8');
    await rename(tmp, target);
  } catch (error) {
    await removeQuietly(tmp);
    throw error;
  }
}

async function walkOverrideFiles(
  root: string,
  cur: string,
  relPrefix: string,
  depth: number,
  out: Array<{ rel: string; abs: string }>,
): Promise<void> {
  if (depth > MAX_WALK_DEPTH) throw unsafeEntry(relPrefix || root, 'invalid length');
  const entries = (await readdir(cur, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const rel = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`;
    const abs = path.join(cur, entry.name);
    if (entry.isSymbolicLink()) throw unsafeEntry(rel, 'symlinks are not allowed');
    if (entry.isDirectory()) {
      await walkOverrideFiles(root, abs, rel, depth + 1, out);
    } else if (entry.isFile()) {
      out.push({ rel, abs });
    }
  }
}

// Collects every file a .mrpack places: server downloads from modrinth.index.json, then overrides/, then server-overrides/.
export async function collectPackInventory(
  index: PackIndex,
  unpackedDir: string,
  serverDir: string,
): Promise<Map<string, PackInventoryEntry>> {
  const entries = new Map<string, PackInventoryEntry>();
  for (const file of serverFiles(index)) {
    const { segments } = resolveEntry(serverDir, file.path);
    const first = (segments[0] ?? '').toLowerCase();
    if (INTERNAL_DIRS.has(first)) continue;
    const rel = segments.join('/');
    entries.set(rel, { path: rel, sha512: file.hashes.sha512.toLowerCase(), source: 'download', packFile: file });
  }
  for (const dirName of OVERRIDE_DIRS) {
    const source = path.join(unpackedDir, dirName);
    const info = await lstat(source).catch(() => null);
    if (info === null || info.isSymbolicLink() || !info.isDirectory()) continue;
    const found: Array<{ rel: string; abs: string }> = [];
    await walkOverrideFiles(source, source, '', 0, found);
    for (const item of found) {
      const { segments } = resolveEntry(serverDir, item.rel);
      const first = (segments[0] ?? '').toLowerCase();
      if (INTERNAL_DIRS.has(first)) continue;
      const rel = segments.join('/');
      const { sha512 } = await hashFile(item.abs);
      entries.set(rel, { path: rel, sha512: sha512.toLowerCase(), source: 'override', overrideFile: item.abs });
    }
  }
  return entries;
}

export function manifestFromInventory(
  ref: Pick<ModpackRef, 'projectId' | 'versionId' | 'versionNumber'>,
  inventory: ReadonlyMap<string, PackInventoryEntry>,
): ModpackManifest {
  const files: ModpackManifestFile[] = [];
  for (const entry of inventory.values()) {
    files.push({ path: entry.path, sha512: entry.sha512 });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return {
    format: 1,
    projectId: ref.projectId,
    versionId: ref.versionId,
    versionNumber: ref.versionNumber,
    files,
  };
}
