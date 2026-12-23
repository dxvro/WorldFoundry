import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { BackupKind } from '../db/enums.js';
import type { Backup, Server } from '../db/schema.js';
import { AppError } from '../http/errors.js';
import { readLimited } from '../lib/read-limited.js';
import { MIB } from './space.js';
import { MANIFEST_NAME, type BackupLayout, type Collected } from './world.js';

const ManifestSchema = z.object({
  format: z.literal(1),
  levelName: z.string().min(1),
  worlds: z.array(z.string().min(1)).max(10),
  configItems: z.array(z.string().min(1)).max(100),
  // the game the backup belongs to; missing in backups made before 0.8
  game: z.string().max(40).optional(),
});
export type Manifest = z.infer<typeof ManifestSchema>;

export const MAX_MANIFEST_BYTES = MIB;
// the most entries a backup may have to be unpacked or taken over
export const MAX_ENTRIES = 5_000_000;

export function describeBackup(row: Backup, collected: Collected, game: Server['game']): Manifest & { createdAt: string; kind: BackupKind; serverId: string } {
  return {
    format: 1,
    levelName: row.levelName,
    worlds: collected.worlds,
    configItems: collected.configItems,
    createdAt: row.createdAt.toISOString(),
    kind: row.kind,
    serverId: row.serverId,
    game,
  };
}

function parseManifest(raw: Buffer | null): Manifest {
  try {
    return ManifestSchema.parse(JSON.parse(raw?.toString('utf8') ?? ''));
  } catch {
    throw new AppError(422, 'BACKUP_INVALID', 'The backup does not contain a valid description (worldfoundry-backup.json) and cannot be restored.');
  }
}

// What a backup says it contains, checked against what it really contains and what this server may take
export function checkManifest(raw: Buffer | null, entries: readonly string[], layout: BackupLayout): Manifest {
  const manifest = parseManifest(raw);
  const level = layout.validateLevel(manifest.levelName);
  const allowedWorlds = new Set(layout.worlds(level));
  const allowedConfig = new Set([...layout.configFiles, ...layout.configDirs, ...(layout.otherConfigItems ?? [])]);
  // of an item that lies deeper only the first folder is seen here; nothing but the item itself is taken out of it
  const declared = new Set([...manifest.worlds, ...manifest.configItems.map((name) => name.split('/')[0] as string)]);
  const valid =
    manifest.worlds.every((name) => allowedWorlds.has(name)) &&
    manifest.configItems.every((name) => allowedConfig.has(name)) &&
    entries.every((name) => declared.has(name));
  if (!valid) throw new AppError(422, 'BACKUP_INVALID', 'The backup contains unexpected files and is not restored for security reasons.');
  return manifest;
}

// the same for a backup that is already unpacked into `staging`
export async function readManifest(staging: string, layout: BackupLayout): Promise<Manifest> {
  const { raw, entries } = await readDescription(staging);
  return checkManifest(raw, entries, layout);
}

async function readDescription(staging: string): Promise<{ raw: Buffer | null; entries: string[] }> {
  const entries = (await readdir(staging)).filter((name) => name !== MANIFEST_NAME);
  const raw = await readLimited(path.join(staging, MANIFEST_NAME), MAX_MANIFEST_BYTES, () => new Error('too large')).catch(() => null);
  return { raw, entries };
}

// The description of a backup that readManifest refuses only because the server has other settings now than when the
// backup was made (the name of the Satisfactory settings contains the port). null: that is not the reason.
export async function readManifestOfOtherSettings(staging: string, layout: BackupLayout): Promise<Manifest | null> {
  const { raw, entries } = await readDescription(staging);
  try {
    const others = parseManifest(raw).configItems.filter((name) => layout.otherConfigFile?.(name) === true);
    if (others.length === 0) return null;
    return checkManifest(raw, entries, { ...layout, configFiles: [...layout.configFiles, ...others] });
  } catch {
    return null;
  }
}
