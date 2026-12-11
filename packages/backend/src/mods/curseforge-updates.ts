import { RELATION, type CfFile, type CurseForgeApi } from '../curseforge/client.js';
import type { VersionType } from '../modrinth/types.js';
import type { Loader } from '../db/enums.js';
import type { Mod } from '../db/schema.js';
import { cfProjectId, modLoaderTypeOf, pickFile } from './curseforge.js';

// CurseForge access for update checks: the user's key; without one, CurseForge mods cannot be checked.
export interface CfAccess {
  api: CurseForgeApi;
  apiKey: string;
  loader: Loader;
}

// "cf:238222" → 238222; null for anything that is not a CurseForge project id
export function cfModId(projectId: string | null): number | null {
  const match = /^cf:(\d{1,12})$/.exec(projectId ?? '');
  return match === null ? null : Number(match[1]);
}

const RELEASE_TYPES: Record<number, VersionType> = { 1: 'release', 2: 'beta', 3: 'alpha' };
export const cfVersionType = (file: Pick<CfFile, 'releaseType'>): VersionType => RELEASE_TYPES[file.releaseType] ?? 'release';

export type CfLookup = { status: 'ok' } | { status: 'update'; file: CfFile } | { status: 'missing' };

// How an installed CurseForge file fares on a Minecraft version: its own file already supports it, a newer file of
// the project does (and can be downloaded by a third party), or nothing fits.
export async function lookupCfFile(access: CfAccess, mod: Pick<Mod, 'projectId' | 'versionId'>, mcVersion: string): Promise<CfLookup | null> {
  const modId = cfModId(mod.projectId);
  if (modId === null) return null;
  const files = await access.api.files(access.apiKey, modId, mcVersion, modLoaderTypeOf(access.loader));
  const fitting = files.filter((file) => file.gameVersions.includes(mcVersion));
  if (fitting.some((file) => String(file.id) === mod.versionId)) return { status: 'ok' };
  const best = pickFile(fitting.filter((file) => file.downloadUrl !== null), mcVersion);
  return best === null ? { status: 'missing' } : { status: 'update', file: best };
}

// A newer file for the current Minecraft version: CurseForge file ids only grow, so a higher id is a newer upload.
// A file of a less stable kind than the installed one (beta after release) is not offered; an installed file that is
// not in the list counts as a release.
export async function newerCfFile(access: CfAccess, mod: Pick<Mod, 'projectId' | 'versionId'>, mcVersion: string): Promise<CfFile | null> {
  const modId = cfModId(mod.projectId);
  const current = Number(mod.versionId);
  if (modId === null || !Number.isInteger(current)) return null;
  const files = (await access.api.files(access.apiKey, modId, mcVersion, modLoaderTypeOf(access.loader))).filter((file) => file.gameVersions.includes(mcVersion));
  const rank = (type: VersionType): number => (type === 'release' ? 0 : type === 'beta' ? 1 : 2);
  const installed = files.find((file) => file.id === current);
  const minRank = rank(installed === undefined ? 'release' : cfVersionType(installed));
  const newer = files.filter((file) => file.id > current && file.downloadUrl !== null && rank(cfVersionType(file)) <= minRank).sort((a, b) => b.id - a.id);
  return newer[0] ?? null;
}

// the required CurseForge projects of a file that the server does not have
export function missingCfDependencies(file: CfFile, installedProjects: ReadonlySet<string>): number[] {
  return file.dependencies.filter((dep) => dep.relationType === RELATION.required && !installedProjects.has(cfProjectId(dep.modId))).map((dep) => dep.modId);
}
