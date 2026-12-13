import { eq } from 'drizzle-orm';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from '../db/client.js';
import { mods as modsTable } from '../db/schema.js';
import { AppError } from '../http/errors.js';
import { baseName, DISABLED_SUFFIX, hashFile, listModFiles } from '../mods/files.js';
import type { ModrinthApi } from '../modrinth/types.js';
import {
  detectWorldDirs,
  isModJarPath,
  isProtectedPath,
  validateSafeServerPath,
  type ModpackManifest,
  type ModpackManifestFile,
  type PackInventoryEntry,
} from './manifest.js';
import type { ModpackKeptFilePreview, ModpackModChange } from './types.js';

const MODRINTH_CDN_PROJECT = /^https:\/\/cdn\.modrinth\.com\/data\/([A-Za-z0-9_-]+)\/versions\/[A-Za-z0-9_-]+\//i;

export interface FileRemovalOp {
  relPath: string;
  isMod: boolean;
}

export interface FileWriteOp {
  // target relative path on disk (may end in .disabled for disabled mods, or .new for config conflicts)
  targetRelPath: string;
  // source entry in newInventory
  entry: PackInventoryEntry;
  isMod: boolean;
  isNewConflict: boolean;
}

export interface ModpackUpdatePlan {
  removals: FileRemovalOp[];
  writes: FileWriteOp[];
  modsAdded: ModpackModChange[];
  modsUpdated: ModpackModChange[];
  modsRemoved: ModpackModChange[];
  modsSkippedRemovedByUser: ModpackModChange[];
  filesToReplace: number;
  filesToAdd: number;
  filesToRemove: number;
  keptUserFiles: ModpackKeptFilePreview[];
  newFiles: string[];
}

interface DiskModInfo {
  // canonical jar name without .disabled
  fileName: string;
  diskName: string;
  relDiskPath: string;
  enabled: boolean;
  sha512: string;
  projectId: string | null;
  name: string;
}

interface ModIdentity {
  projectId: string | null;
  name: string;
}

function projectIdFromEntry(entry: PackInventoryEntry): string | null {
  if (entry.source !== 'download') return null;
  for (const url of entry.packFile.downloads) {
    const match = MODRINTH_CDN_PROJECT.exec(url);
    if (match?.[1] !== undefined && match[1].toLowerCase() !== 'files') return match[1];
  }
  return null;
}

async function resolveModIdentities(
  db: Db,
  modrinth: ModrinthApi,
  serverId: string,
  hashes: readonly string[],
  fallbackNames: ReadonlyMap<string, string>,
  urlProjects: ReadonlyMap<string, string>,
): Promise<Map<string, ModIdentity>> {
  const result = new Map<string, ModIdentity>();
  const rows = await db.select().from(modsTable).where(eq(modsTable.serverId, serverId));
  for (const row of rows) {
    if (row.projectId !== null) {
      result.set(row.sha512.toLowerCase(), { projectId: row.projectId, name: row.name });
    }
  }
  const missing = [...new Set(hashes.map((h) => h.toLowerCase()).filter((h) => !result.has(h)))];
  if (missing.length > 0) {
    try {
      const found = await modrinth.versionFilesByHash(missing);
      const projectIds = [...new Set(Object.values(found).map((v) => v.project_id))];
      const projects = projectIds.length === 0 ? [] : await modrinth.getProjects(projectIds);
      const titles = new Map(projects.map((project) => [project.id, project.title]));
      for (const [hash, version] of Object.entries(found)) {
        result.set(hash.toLowerCase(), {
          projectId: version.project_id,
          name: titles.get(version.project_id) ?? fallbackNames.get(hash.toLowerCase()) ?? version.project_id,
        });
      }
    } catch (error) {
      // Modrinth lookup is best-effort for matching project ids across renames; network/API errors fall back to path matching.
      if (!(error instanceof AppError)) throw error;
    }
  }
  for (const hash of hashes) {
    const low = hash.toLowerCase();
    if (!result.has(low)) {
      result.set(low, {
        projectId: urlProjects.get(low) ?? null,
        name: fallbackNames.get(low) ?? 'mod',
      });
    }
  }
  return result;
}

async function readDiskFileHash(serverDir: string, relPath: string): Promise<{ exists: boolean; sha512: string | null }> {
  const { target } = await validateSafeServerPath(serverDir, relPath);
  const info = await lstat(target).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
    throw error;
  });
  if (info === null) return { exists: false, sha512: null };
  if (info.isSymbolicLink() || !info.isFile()) return { exists: true, sha512: null };
  const { sha512 } = await hashFile(target);
  return { exists: true, sha512: sha512.toLowerCase() };
}

// Three-way merge between the old pack manifest, the current server folder on disk, and the new pack inventory.
export async function planModpackUpdate(options: {
  db: Db;
  modrinth: ModrinthApi;
  serverId: string;
  serverDir: string;
  oldManifest: ModpackManifest;
  newInventory: ReadonlyMap<string, PackInventoryEntry>;
}): Promise<ModpackUpdatePlan> {
  const { db, modrinth, serverId, serverDir, oldManifest, newInventory } = options;
  const worldDirs = await detectWorldDirs(serverDir);

  const oldMods: ModpackManifestFile[] = [];
  const oldOther = new Map<string, ModpackManifestFile>();
  for (const entry of oldManifest.files) {
    if (isProtectedPath(entry.path, worldDirs)) continue;
    if (isModJarPath(entry.path)) oldMods.push(entry);
    else oldOther.set(entry.path, entry);
  }

  const newMods: PackInventoryEntry[] = [];
  const newOther = new Map<string, PackInventoryEntry>();
  for (const entry of newInventory.values()) {
    if (isProtectedPath(entry.path, worldDirs)) continue;
    if (isModJarPath(entry.path)) newMods.push(entry);
    else newOther.set(entry.path, entry);
  }

  // Inspect current mods/ directory on disk (without following symlinks)
  const modsDir = path.join(serverDir, 'mods');
  const modsDirInfo = await lstat(modsDir).catch(() => null);
  const rawDiskMods = modsDirInfo !== null && !modsDirInfo.isSymbolicLink() && modsDirInfo.isDirectory() ? await listModFiles(modsDir) : [];

  const diskHashes = new Map<string, string>();
  const allHashes: string[] = [];
  const fallbackNames = new Map<string, string>();
  const urlProjects = new Map<string, string>();

  for (const entry of oldMods) {
    allHashes.push(entry.sha512);
    fallbackNames.set(entry.sha512, baseName(path.posix.basename(entry.path)));
  }
  for (const entry of newMods) {
    allHashes.push(entry.sha512);
    fallbackNames.set(entry.sha512, baseName(path.posix.basename(entry.path)));
    const fromUrl = projectIdFromEntry(entry);
    if (fromUrl !== null) urlProjects.set(entry.sha512, fromUrl);
  }
  for (const file of rawDiskMods) {
    const abs = path.join(modsDir, file.diskName);
    const info = await lstat(abs).catch(() => null);
    if (info === null || info.isSymbolicLink() || !info.isFile()) continue;
    const { sha512 } = await hashFile(abs);
    const low = sha512.toLowerCase();
    diskHashes.set(file.diskName, low);
    allHashes.push(low);
    fallbackNames.set(low, baseName(file.fileName));
  }

  const identities = await resolveModIdentities(db, modrinth, serverId, allHashes, fallbackNames, urlProjects);
  const idOf = (sha512: string, fileName: string): ModIdentity =>
    identities.get(sha512.toLowerCase()) ?? { projectId: null, name: baseName(fileName) };

  const diskMods: DiskModInfo[] = [];
  for (const file of rawDiskMods) {
    const sha512 = diskHashes.get(file.diskName);
    if (sha512 === undefined) continue;
    const id = idOf(sha512, file.fileName);
    diskMods.push({
      fileName: file.fileName,
      diskName: file.diskName,
      relDiskPath: `mods/${file.diskName}`,
      enabled: file.enabled,
      sha512,
      projectId: id.projectId,
      name: id.name,
    });
  }

  // Match each old pack mod to its current representation on disk (enabled, disabled, manually updated, or removed by user)
  const claimedDisk = new Set<string>();
  const oldModState = new Map<
    string,
    { old: ModpackManifestFile; fileName: string; id: ModIdentity; disk: DiskModInfo | null }
  >();
  const oldByProject = new Map<string, string>();
  const oldByFileName = new Map<string, string>();

  for (const old of oldMods) {
    await validateSafeServerPath(serverDir, old.path);
    await validateSafeServerPath(serverDir, `${old.path}${DISABLED_SUFFIX}`);
    const fileName = path.posix.basename(old.path);
    const id = idOf(old.sha512, fileName);
    const match =
      diskMods.find((d) => !claimedDisk.has(d.diskName) && d.fileName === fileName) ??
      diskMods.find((d) => !claimedDisk.has(d.diskName) && d.sha512 === old.sha512) ??
      (id.projectId === null ? undefined : diskMods.find((d) => !claimedDisk.has(d.diskName) && d.projectId === id.projectId)) ??
      null;
    if (match !== null) claimedDisk.add(match.diskName);
    oldModState.set(old.path, { old, fileName, id, disk: match });
    if (id.projectId !== null && !oldByProject.has(id.projectId)) oldByProject.set(id.projectId, old.path);
    oldByFileName.set(fileName, old.path);
  }

  const removals: FileRemovalOp[] = [];
  const writes: FileWriteOp[] = [];
  const modsAdded: ModpackModChange[] = [];
  const modsUpdated: ModpackModChange[] = [];
  const modsRemoved: ModpackModChange[] = [];
  const modsSkippedRemovedByUser: ModpackModChange[] = [];
  const keptUserFiles: ModpackKeptFilePreview[] = [];
  const newFiles: string[] = [];

  const matchedOldPaths = new Set<string>();

  for (const next of newMods) {
    const fileName = path.posix.basename(next.path);
    const nextId = idOf(next.sha512, fileName);
    const oldKey =
      (nextId.projectId === null ? undefined : oldByProject.get(nextId.projectId)) ??
      oldByFileName.get(fileName);
    const oldInfo = oldKey === undefined ? undefined : oldModState.get(oldKey);

    if (oldInfo !== undefined && !matchedOldPaths.has(oldInfo.old.path)) {
      matchedOldPaths.add(oldInfo.old.path);
      if (oldInfo.disk === null) {
        // User removed this mod from the server on purpose: keep it removed.
        modsSkippedRemovedByUser.push({
          name: nextId.name,
          fileName,
          oldFileName: oldInfo.fileName,
          disabled: false,
        });
        continue;
      }
      const keepDisabled = !oldInfo.disk.enabled;
      const targetDiskName = keepDisabled ? `${fileName}${DISABLED_SUFFIX}` : fileName;
      const targetRelPath = `mods/${targetDiskName}`;
      const unchangedOnDisk = oldInfo.disk.diskName === targetDiskName && oldInfo.disk.sha512 === next.sha512;
      if (!unchangedOnDisk) {
        if (oldInfo.disk.diskName !== targetDiskName) {
          removals.push({ relPath: oldInfo.disk.relDiskPath, isMod: true });
        }
        writes.push({ targetRelPath, entry: next, isMod: true, isNewConflict: false });
      }
      if (oldInfo.old.sha512 !== next.sha512 || oldInfo.fileName !== fileName || !unchangedOnDisk) {
        modsUpdated.push({
          name: nextId.name,
          fileName,
          oldFileName: oldInfo.fileName,
          disabled: keepDisabled,
        });
      }
      continue;
    }

    // New mod not in the old pack: check if user already placed a file at the exact same path.
    const existing = await readDiskFileHash(serverDir, next.path);
    if (existing.exists) {
      if (existing.sha512 === next.sha512) {
        // Identical content already on disk.
        continue;
      }
      const conflictPath = `${next.path}.new`;
      writes.push({ targetRelPath: conflictPath, entry: next, isMod: true, isNewConflict: true });
      keptUserFiles.push({ path: next.path, writesNew: true });
      newFiles.push(conflictPath);
      continue;
    }
    writes.push({ targetRelPath: next.path, entry: next, isMod: true, isNewConflict: false });
    modsAdded.push({ name: nextId.name, fileName, oldFileName: null, disabled: false });
  }

  // Old pack mods no longer in the new pack: remove them if still present on disk.
  for (const [oldPath, info] of oldModState) {
    if (matchedOldPaths.has(oldPath)) continue;
    if (info.disk === null) continue;
    removals.push({ relPath: info.disk.relDiskPath, isMod: true });
    modsRemoved.push({
      name: info.id.name,
      fileName: info.disk.fileName,
      oldFileName: null,
      disabled: !info.disk.enabled,
    });
  }

  // ---- Non-mod files (three-way merge) ----------------------------------------------------
  let filesToReplace = 0;
  let filesToAdd = 0;
  let filesToRemove = 0;

  const allOtherPaths = [...new Set([...oldOther.keys(), ...newOther.keys()])].sort((a, b) => a.localeCompare(b));
  for (const relPath of allOtherPaths) {
    const oldEntry = oldOther.get(relPath);
    const newEntry = newOther.get(relPath);
    const disk = await readDiskFileHash(serverDir, relPath);

    if (oldEntry !== undefined && newEntry !== undefined) {
      if (oldEntry.sha512 === newEntry.sha512) {
        // Pack did not change this file: keep whatever the user has on disk.
        continue;
      }
      if (disk.exists && disk.sha512 === oldEntry.sha512) {
        // Unchanged old pack file -> replace with new pack file.
        writes.push({ targetRelPath: relPath, entry: newEntry, isMod: false, isNewConflict: false });
        filesToReplace++;
      } else if (disk.exists && disk.sha512 === newEntry.sha512) {
        // User already has the exact new version.
        continue;
      } else {
        // User modified (or deleted) the file, and the new pack ships a different version -> keep user's and write .new.
        const conflictPath = `${relPath}.new`;
        writes.push({ targetRelPath: conflictPath, entry: newEntry, isMod: false, isNewConflict: true });
        keptUserFiles.push({ path: relPath, writesNew: true });
        newFiles.push(conflictPath);
      }
    } else if (oldEntry !== undefined && newEntry === undefined) {
      // Dropped from the new pack.
      if (!disk.exists) continue;
      if (disk.sha512 === oldEntry.sha512) {
        removals.push({ relPath, isMod: false });
        filesToRemove++;
      } else {
        // User changed the file: keep it.
        keptUserFiles.push({ path: relPath, writesNew: false });
      }
    } else if (oldEntry === undefined && newEntry !== undefined) {
      // Newly added by the new pack.
      if (!disk.exists) {
        writes.push({ targetRelPath: relPath, entry: newEntry, isMod: false, isNewConflict: false });
        filesToAdd++;
      } else if (disk.sha512 === newEntry.sha512) {
        continue;
      } else {
        // User has their own file at this path -> keep user's and write .new.
        const conflictPath = `${relPath}.new`;
        writes.push({ targetRelPath: conflictPath, entry: newEntry, isMod: false, isNewConflict: true });
        keptUserFiles.push({ path: relPath, writesNew: true });
        newFiles.push(conflictPath);
      }
    }
  }

  modsAdded.sort((a, b) => a.name.localeCompare(b.name) || a.fileName.localeCompare(b.fileName));
  modsUpdated.sort((a, b) => a.name.localeCompare(b.name) || a.fileName.localeCompare(b.fileName));
  modsRemoved.sort((a, b) => a.name.localeCompare(b.name) || a.fileName.localeCompare(b.fileName));
  modsSkippedRemovedByUser.sort((a, b) => a.name.localeCompare(b.name) || a.fileName.localeCompare(b.fileName));
  keptUserFiles.sort((a, b) => a.path.localeCompare(b.path));
  newFiles.sort((a, b) => a.localeCompare(b));

  return {
    removals,
    writes,
    modsAdded,
    modsUpdated,
    modsRemoved,
    modsSkippedRemovedByUser,
    filesToReplace,
    filesToAdd,
    filesToRemove,
    keptUserFiles,
    newFiles,
  };
}
