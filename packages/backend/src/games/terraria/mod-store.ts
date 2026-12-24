import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { assertInServer, listServerFolder, openServerFile, readServerText, writeServerFile } from '../../lib/server-files.js';
import { isModName, MOD_VERSION, readTmod, type TmodInfo } from './tmod.js';

// The mods of a server with tModLoader: Mods/<internal name>.tmod, and Mods/enabled.json with the names of those it loads.
// tModLoader takes a mod out of enabled.json when it could not load it, so what WorldFoundry installed and whether it is
// switched on stands in a list of its own, and enabled.json is written from it before every start.

// what tModLoader keeps for itself: Mods, ModConfigs, and its own copies of the worlds in Worlds/Backups
export const tmodloaderDir = (dir: string): string => path.join(dir, 'tmodloader');
export const modsDir = (dir: string): string => path.join(tmodloaderDir(dir), 'Mods');
export const modFile = (dir: string, name: string): string => path.join(modsDir(dir), `${name}.tmod`);
const enabledFile = (dir: string): string => path.join(modsDir(dir), 'enabled.json');
const listFile = (dir: string): string => path.join(tmodloaderDir(dir), '.worldfoundry-mods.json');
// more files than this are not looked into
const MAX_OWN_FILES = 500;

const InstalledModSchema = z.object({
  name: z.string().refine(isModName),
  displayName: z.string().max(200),
  version: z.string().regex(MOD_VERSION),
  side: z.enum(['both', 'client', 'server', 'nosync']),
  requires: z.array(z.object({ name: z.string().refine(isModName), version: z.string().regex(MOD_VERSION).nullable() })).max(200),
  workshopId: z.string().regex(/^\d{1,20}$/),
  enabled: z.boolean(),
  // the time of the last change of the Workshop item when it was downloaded
  updatedAt: z.number().nullable(),
  // YYYY.M of the tModLoader it was chosen for
  tmodloader: z.string().max(20),
  // its file was being changed and that did not end, or the file is gone
  incomplete: z.boolean().optional(),
});
export type InstalledMod = z.infer<typeof InstalledModSchema>;

// a file the user put into the folder
export interface OwnMod {
  file: string;
  // null: it could not be read
  info: TmodInfo | null;
  enabled: boolean;
}

export interface ModStore {
  mods: Map<string, InstalledMod>;
  own: OwnMod[];
}

async function readList(dir: string): Promise<Map<string, InstalledMod>> {
  let entries: unknown;
  try {
    entries = (JSON.parse(await readServerText(dir, listFile(dir), { missing: '{}' })) as { mods?: unknown } | null)?.mods;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const mods = (Array.isArray(entries) ? entries : []).flatMap((entry) => {
    const parsed = InstalledModSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
  return new Map(mods.map((mod) => [mod.name, mod]));
}

export async function saveMods(dir: string, mods: ReadonlyMap<string, InstalledMod>): Promise<void> {
  await writeServerFile(dir, listFile(dir), `${JSON.stringify({ format: 1, mods: [...mods.values()].sort((a, b) => a.name.localeCompare(b.name)) }, null, 2)}\n`);
}

async function readEnabled(dir: string): Promise<string[]> {
  try {
    const names: unknown = JSON.parse(await readServerText(dir, enabledFile(dir), { missing: '[]' }));
    return Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string') : [];
  } catch (error) {
    // tModLoader takes a damaged file for an empty one as well
    if (error instanceof SyntaxError) return [];
    throw error;
  }
}

async function readOwn(dir: string, file: string, enabled: ReadonlySet<string>): Promise<OwnMod> {
  const info = await openServerFile(dir, path.join(modsDir(dir), file))
    .then(async ({ handle }) => {
      try {
        return await readTmod(handle, { checksum: false });
      } finally {
        await handle.close();
      }
    })
    .catch(() => null);
  return { file, info, enabled: enabled.has(info?.name ?? file.slice(0, -'.tmod'.length)) };
}

export async function readMods(dir: string): Promise<ModStore> {
  await assertInServer(dir, modsDir(dir));
  const files = (await readdir(modsDir(dir)).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  })).filter((name) => /\.tmod$/i.test(name));
  const mods = await readList(dir);
  for (const mod of mods.values()) if (!files.includes(`${mod.name}.tmod`)) mod.incomplete = true;
  const enabled = new Set(await readEnabled(dir));
  const own: OwnMod[] = [];
  for (const file of files.filter((name) => !mods.has(name.slice(0, -'.tmod'.length))).slice(0, MAX_OWN_FILES)) own.push(await readOwn(dir, file, enabled));
  return { mods, own };
}

// The internal names of the mods whose files are there, also those that are switched off
export const modNames = async (dir: string): Promise<string[]> => {
  const { entries } = await listServerFolder(dir, modsDir(dir), 5000).catch(() => ({ entries: [] }));
  return entries.flatMap(({ name }) => (/\.tmod$/i.test(name) ? [name.slice(0, -'.tmod'.length)] : []));
};

// Writes the names of the mods of the list that are switched on, with those they need. Names WorldFoundry does not know
// belong to files the user put there, and stay as they are. `removed`: the name of a mod that is no longer in the list
export async function writeEnabled(dir: string, removed?: string): Promise<void> {
  const mods = await readList(dir);
  if (mods.size === 0 && removed === undefined) return;
  const before = await readEnabled(dir);
  const names = new Set(before.filter((name) => !mods.has(name) && name !== removed));
  for (const mod of mods.values()) {
    if (!mod.enabled) continue;
    names.add(mod.name);
    for (const { name } of mod.requires) if (!mods.has(name)) names.add(name);
  }
  if (names.size === before.length && before.every((name) => names.has(name))) return;
  await writeServerFile(dir, enabledFile(dir), `${JSON.stringify([...names], null, 2)}\n`);
}
