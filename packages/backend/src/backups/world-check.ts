import { lstat, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { Server } from '../db/schema.js';
import { AppError } from '../http/errors.js';
import { readLimited } from '../lib/read-limited.js';
import { levelInfoFromNbt } from '../worldio/level-dat.js';
import { MAX_NBT_BYTES, parseNbtFile } from '../worldio/nbt.js';
import type { Manifest } from './manifest.js';

// A cheap look at the main files of an unpacked world. It only knows what is certain about a format:
// - Minecraft: level.dat is gzipped NBT with a "Data" section. The game falls back to level.dat_old, so one good file of
//   the two is enough.
// - ARK: Survival Ascended (SavedArks/<Map>/<Map>.ark) and Project Zomboid (players.db, vehicles.db) save into SQLite
//   databases, which begin with a fixed text. An empty file is a valid empty database.
// Something else than a file in one of these places is a fault.
// Files that are missing in the other games, and all other formats, say nothing here.

const SQLITE_HEADER = 'SQLite format 3\0';

const unreadable = (file: string): AppError =>
  new AppError(422, 'BACKUP_CHECK_WORLD_FILE', `The world file "${file}" in the backup is missing or damaged.`, undefined, { file });

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

class TooLarge extends Error {}
// what our reader gives up on; the game may still read such a file
const READER_LIMITS: ReadonlySet<unknown> = new Set(['too large', 'too large when unpacked', 'too many values', 'nested too deeply']);

// What the archive has at `name`: a file, nothing, or something that cannot be the file. Every folder on the way is looked
// at, because Windows reports a file in place of a folder as "missing".
async function kindOf(root: string, name: string): Promise<'file' | 'missing' | 'wrong'> {
  const segments = name.split('/');
  for (let length = 1; length <= segments.length; length++) {
    try {
      const info = await lstat(path.join(root, ...segments.slice(0, length)));
      if (length === segments.length ? !info.isFile() : !info.isDirectory()) return 'wrong';
    } catch (error) {
      if (isMissing(error)) return 'missing';
      throw error;
    }
  }
  return 'file';
}

async function goodLevelDat(root: string, name: string): Promise<boolean> {
  const kind = await kindOf(root, name);
  if (kind === 'wrong') throw unreadable(name);
  if (kind === 'missing') return false;
  try {
    const file = path.join(root, name);
    levelInfoFromNbt(parseNbtFile(await readLimited(file, MAX_NBT_BYTES, () => new TooLarge())).root);
    return true;
  } catch (error) {
    if (error instanceof TooLarge || (error instanceof AppError && error.code === 'NBT_INVALID' && READER_LIMITS.has(error.params?.['detail']))) return true;
    if (error instanceof AppError) return false;
    throw error;
  }
}

async function assertSqlite(root: string, name: string): Promise<void> {
  const kind = await kindOf(root, name);
  if (kind === 'missing') return;
  if (kind === 'wrong') throw unreadable(name);
  const handle = await open(path.join(root, name), 'r');
  try {
    const head = Buffer.alloc(SQLITE_HEADER.length);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    if (bytesRead > 0 && head.toString('latin1', 0, bytesRead) !== SQLITE_HEADER) throw unreadable(name);
  } finally {
    await handle.close();
  }
}

// Throws BACKUP_CHECK_WORLD_FILE when a main file of the world unpacked in `root` cannot be right
export async function checkWorldFiles(game: Server['game'], root: string, manifest: Manifest): Promise<void> {
  const level = manifest.levelName;
  if (game === 'minecraft') {
    if (!manifest.worlds.includes(level)) return;
    if (!(await goodLevelDat(root, `${level}/level.dat`)) && !(await goodLevelDat(root, `${level}/level.dat_old`))) throw unreadable(`${level}/level.dat`);
  } else if (game === 'asa') {
    // a backup of the settings alone
    if (!manifest.worlds.includes(level)) return;
    for (const entry of await readdir(path.join(root, level), { withFileTypes: true })) {
      if (entry.isDirectory()) await assertSqlite(root, `${level}/${entry.name}/${entry.name}.ark`);
    }
  } else if (game === 'zomboid') {
    for (const name of ['players.db', 'vehicles.db']) await assertSqlite(root, `Saves/Multiplayer/${level}/${name}`);
  }
}
