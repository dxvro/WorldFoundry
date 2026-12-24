import { randomUUID } from 'node:crypto';
import { constants, type Dirent, type Stats } from 'node:fs';
import { copyFile, lstat, mkdir, open, opendir, readdir, readlink, realpath, rm, stat, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../http/errors.js';
import { renameWithRetry } from './fs-retry.js';
import { readHandleLimited } from './read-limited.js';
import { removeTree } from './remove-tree.js';

// Settings, lists, manifests and logs that WorldFoundry itself reads or writes in a server folder. The game and its
// mods can write there as well and leave links to anywhere, while WorldFoundry runs outside of their sandbox: a link
// it follows would show or overwrite its own database and key, or files of another server.
//
// - The server folder itself may be or lie behind a link: the administrator set that up, a server cannot.
// - Links that stay inside the server folder are followed, for reading and for writing.
// - A link that leads out of it, or to nothing, is refused with SERVER_FILE_OUTSIDE, in any part of the path.
// - A file can have a second name outside of the folder (a hard link), which looks like any other file. Nothing here
//   writes into such a file or changes its rights: writing puts a new file in its place, appending and making it
//   executable are refused. Reading is not: a game that is allowed to make such a link belongs to the same user and
//   could read or copy the file itself, and an isolated game cannot link files from outside of its folder.
// - A world folder that is a link itself is left alone: without isolation it may lie on another disk. It is not part of a
//   backup; the files of all other worlds are opened through this module.
//
// What remains: a server that is running can exchange a folder of the path between the check and the access. On Linux
// the folder is therefore opened and checked once more, and everything happens through that handle (/proc/self/fd), so
// it stays the checked folder whatever becomes of its name. Node has no such handles for folders on other systems: a
// gap of a few system calls remains on Windows, where creating links needs special rights (junctions do not), and a
// longer one while a folder is deleted (remove-tree.ts).

export interface ReadOptions {
  maxBytes?: number;
}

// Settings, lists and manifests are small; without a limit a server could fill the memory of WorldFoundry
const MAX_READ_BYTES = 64 * 1024 * 1024;

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
// a pipe in place of a file must not hang the request
const NO_WAIT = constants.O_NONBLOCK ?? 0;

const isErrno = (error: unknown, ...codes: string[]): boolean => codes.includes(String((error as NodeJS.ErrnoException | null)?.code));

const outside = (file: string): AppError =>
  new AppError(409, 'SERVER_FILE_OUTSIDE', `"${file}" leads out of the server folder through a link, or to nothing. WorldFoundry neither reads nor changes it. Please replace the link with a real file or folder.`, undefined, { file });

const outsideInstall = (file: string): AppError =>
  new AppError(
    409,
    'SERVER_FILE_OUTSIDE',
    `"${file}" leads out of the server folder through a link. A program is neither installed nor updated there, because it would overwrite files elsewhere. Please put a real folder or file in its place. To keep servers on another disk, move the whole folder of all servers there instead.`,
    undefined,
    { file, use: 'install' },
  );

const irregular = (file: string): AppError => new AppError(409, 'SERVER_FILE_IRREGULAR', `"${file}" in the server folder is not a regular file. Please remove it.`, undefined, { file });

const severalNames = (file: string): AppError =>
  new AppError(409, 'SERVER_FILE_IRREGULAR', `"${file}" in the server folder is the same file as another one (a hard link). WorldFoundry does not change it. Please replace it with a copy of its own.`, undefined, { file, use: 'hardlink' });

// Also true for the folder itself. `system`: the rules for paths, those of this system by default
export const contains = (root: string, target: string, system: Pick<typeof path, 'relative' | 'sep' | 'isAbsolute'> = path): boolean => {
  const relative = system.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${system.sep}`) && !system.isAbsolute(relative);
};

// how a path is named in messages: relative to the server folder
export const labelOf = (root: string, target: string): string => path.relative(root, target).split(path.sep).join('/') || '.';

export type DeleteRefusedReason = 'permission' | 'in-use' | 'read-only' | 'io';

const KEEPS_FILLING_CODES: ReadonlySet<string> = new Set(['ENOTEMPTY', 'EEXIST', 'ELOOP', 'ENOTDIR']);
export const REFUSED_REASONS: Readonly<Record<string, { reason: DeleteRefusedReason; text: string }>> = {
  EACCES: { reason: 'permission', text: 'missing permission' },
  EPERM: { reason: 'permission', text: 'missing permission' },
  EBUSY: { reason: 'in-use', text: 'file in use' },
  EROFS: { reason: 'read-only', text: 'read-only drive' },
  EIO: { reason: 'io', text: 'drive error' },
};

// Turns a deletion failure from the file system into a user-facing 409 error without exposing an absolute path.
// Existing AppErrors, AbortSignal reasons and unrelated errors pass through as null.
export function deleteError(error: unknown, name: string): AppError | null {
  if (error instanceof AppError || typeof error !== 'object' || error === null) return null;
  const { code } = error as { code?: unknown };
  if (typeof code !== 'string') return null;
  if (KEEPS_FILLING_CODES.has(code)) {
    return new AppError(
      409,
      'DELETE_KEEPS_FILLING',
      `"${name}" could not be deleted completely, because a program keeps creating files in it. Stop the server and try again. Files deleted so far are gone.`,
      undefined,
      { name },
      undefined,
      { cause: error },
    );
  }
  const refused = REFUSED_REASONS[code];
  if (refused !== undefined) {
    return new AppError(
      409,
      'DELETE_REFUSED',
      `"${name}" could not be deleted (${refused.text}).`,
      undefined,
      { name, reason: refused.reason },
      undefined,
      { cause: error },
    );
  }
  return null;
}

export function rethrowDeleteError(error: unknown, name: string): never {
  const mapped = deleteError(error, name);
  if (mapped !== null) throw mapped;
  throw error;
}

interface Place {
  // the server folder without any link
  root: string;
  // the deepest part that exists, without any link in it
  real: string;
  // the names below it that do not exist
  missing: string[];
}

async function locate(root: string, target: string): Promise<Place> {
  const label = labelOf(root, target);
  if (!contains(root, target)) throw outside(label);
  const realRoot = await realpath(root);
  const names = path.relative(root, target).split(path.sep).filter((name) => name !== '');
  let real = realRoot;
  for (const [index, name] of names.entries()) {
    const next = path.join(real, name);
    const info = await lstat(next).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return null;
      throw error;
    });
    if (info === null) return { root: realRoot, real, missing: names.slice(index) };
    if (!info.isSymbolicLink()) {
      real = next;
      continue;
    }
    real = await realpath(next).catch((error: unknown) => {
      throw isErrno(error, 'ENOENT', 'ENOTDIR', 'ELOOP') ? outside(label) : error;
    });
    if (!contains(realRoot, real)) throw outside(label);
  }
  return { root: realRoot, real, missing: [] };
}

// Runs `task` with a path that keeps meaning the folder `real`, also when a server exchanges it meanwhile
async function pinned<T>(real: string, label: string, task: (folder: string) => Promise<T>): Promise<T> {
  const pin = await pinFolder(real, label);
  if (pin === null) return task(real);
  try {
    return await task(pin.folder);
  } catch (error) {
    throw withRealPath(error, pin.folder, real);
  } finally {
    await pin.handle.close();
  }
}

interface Pin {
  handle: FileHandle;
  // the path through the handle
  folder: string;
}

// null: this system has no such paths
async function pinFolder(real: string, label: string): Promise<Pin | null> {
  if (process.platform !== 'linux') return null;
  const handle = await open(real, constants.O_RDONLY | constants.O_DIRECTORY | NO_FOLLOW).catch((error: unknown) => {
    throw isErrno(error, 'ELOOP') ? outside(label) : error;
  });
  const folder = `/proc/self/fd/${handle.fd}`;
  const now = await readlink(folder).catch(() => null);
  if (now === real) return { handle, folder };
  await handle.close();
  // no /proc
  if (now === null) return null;
  throw outside(label);
}

// errors of the file system name the folder itself and not the handle
function withRealPath(error: unknown, folder: string, real: string): unknown {
  if (!(error instanceof Error) || error instanceof AppError) return error;
  const fields = error as Error & { path?: unknown; dest?: unknown };
  fields.message = fields.message.replaceAll(folder, real);
  if (typeof fields.path === 'string') fields.path = fields.path.replaceAll(folder, real);
  if (typeof fields.dest === 'string') fields.dest = fields.dest.replaceAll(folder, real);
  return error;
}

const missingError = (file: string): NodeJS.ErrnoException => Object.assign(new Error(`ENOENT: no such file or directory, open '${file}'`), { code: 'ENOENT', path: file });

async function regular(handle: FileHandle, label: string): Promise<Stats> {
  const stats = await handle.stat();
  if (!stats.isFile()) throw irregular(label);
  return stats;
}

// Before an existing file itself is changed, not replaced: whatever else it is called would change with it
export function assertOwnFile(root: string, file: string, stats: Stats): void {
  if (stats.nlink > 1) throw severalNames(labelOf(root, file));
}

export async function assertInServer(root: string, target: string): Promise<void> {
  await locate(root, target).catch((error: unknown) => {
    // a server folder that does not exist yet holds no links
    if (!isErrno(error, 'ENOENT')) throw error;
  });
}

// Where a link to nothing would make a file; null when that cannot be told for sure
async function missingTarget(link: string): Promise<string | null> {
  let current = link;
  for (let hops = 0; hops < 40; hops++) {
    const text = await readlink(current);
    const names = text.split(path.sep === '/' ? '/' : /[\\/]/).filter((name) => name !== '' && name !== '.');
    // "a/.." is not the folder of a when a is a link itself
    if (names.some((name, index) => name === '..' && index > 0 && names[index - 1] !== '..')) return null;
    let above = path.resolve(path.dirname(current), text);
    const below: string[] = [];
    let real: string | null = null;
    while (real === null) {
      below.unshift(path.basename(above));
      above = path.dirname(above);
      real = await realpath(above).catch((error: unknown) => {
        if (isErrno(error, 'ENOENT') && path.dirname(above) !== above) return null;
        throw error;
      });
    }
    const next = path.join(real, ...below);
    const info = await lstat(path.join(real, below[0] ?? '')).catch(() => null);
    if (info === null) return next;
    // the end of the path is one more link; a link in the middle that leads to nothing is not worth following
    if (!info.isSymbolicLink() || below.length > 1) return null;
    current = next;
  }
  return null;
}

// The real path a link leads to when that is in the server folder, or would be, else null
async function insideTarget(realRoot: string, link: string): Promise<{ real: string; exists: boolean } | null> {
  const found = await realpath(link).catch((error: unknown) => {
    if (isErrno(error, 'ENOENT', 'ENOTDIR', 'ELOOP')) return null;
    throw error;
  });
  const real = found ?? (await missingTarget(link).catch(() => null));
  return real !== null && contains(realRoot, real) ? { real, exists: found !== null } : null;
}

// Before a program that is not part of WorldFoundry (SteamCMD, the installer of a mod loader) writes into `folder`: it
// follows every link it meets, so none in there may lead out of the server folder. `worlds` are folders no such program
// writes to; they may lie on another disk and are not searched. Links to nothing are fine while they stay inside: some
// games ship them.
//
// Only the names of the entries are read, so this stays cheap: one to two seconds for 100,000 files in 5,000 folders.
//
// What remains: the program runs for minutes and opens its files itself. A link made after this check is followed.
// The server is stopped meanwhile and its processes have ended, so that takes something else running as the same user.
export async function assertInstallFolder(root: string, folder: string, worlds: readonly string[] = []): Promise<void> {
  const refusal = (error: unknown): unknown => (error instanceof AppError && error.code === 'SERVER_FILE_OUTSIDE' ? outsideInstall(labelOf(root, folder)) : error);
  let place: Place;
  let realRoot: string;
  try {
    realRoot = await realpath(root);
    place = await locate(root, folder);
  } catch (error) {
    // no server folder yet
    if (isErrno(error, 'ENOENT')) return;
    throw refusal(error);
  }
  if (place.missing.length > 0) return;
  const skipped = new Set(worlds);
  const seen = new Set<string>([place.real]);
  // `shown`: the way to the folder as the user sees it, which can go through links
  const open = [{ real: place.real, shown: folder }];
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    const { real, shown } = next;
    const entries = await readdir(real, { withFileTypes: true }).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT', 'ENOTDIR')) return [];
      throw error;
    });
    for (const entry of entries) {
      const name = path.join(shown, entry.name);
      if (skipped.has(name)) continue;
      let target = path.join(real, entry.name);
      if (entry.isSymbolicLink()) {
        const inside = await insideTarget(realRoot, target);
        if (inside === null) throw outsideInstall(labelOf(root, name));
        if (!inside.exists || (await lstat(inside.real).catch(() => null))?.isDirectory() !== true) continue;
        target = inside.real;
      } else if (!entry.isDirectory()) continue;
      if (seen.has(target)) continue;
      seen.add(target);
      open.push({ real: target, shown: name });
    }
  }
}

// The same for the files that lie directly in the server folder. Folders there may be links (a world on another disk).
export async function assertInstallFiles(root: string): Promise<void> {
  const realRoot = await realpath(root);
  for (const entry of await readdir(realRoot, { withFileTypes: true })) {
    if (!entry.isSymbolicLink()) continue;
    const link = path.join(realRoot, entry.name);
    if ((await stat(link).catch(() => null))?.isDirectory() === true) continue;
    if ((await insideTarget(realRoot, link)) === null) throw outsideInstall(entry.name);
  }
}

// Opens a regular file for reading; the caller closes the handle
export async function openServerFile(root: string, file: string): Promise<{ handle: FileHandle; stats: Stats }> {
  const label = labelOf(root, file);
  const { root: realRoot, real, missing } = await locate(root, file);
  if (missing.length > 0) throw missingError(file);
  if (real === realRoot) throw irregular(label);
  return pinned(path.dirname(real), label, async (folder) => {
    const handle = await open(path.join(folder, path.basename(real)), constants.O_RDONLY | NO_FOLLOW | NO_WAIT).catch((error: unknown) => {
      if (isErrno(error, 'ELOOP')) throw outside(label);
      // a socket, or a folder on Windows
      throw isErrno(error, 'ENXIO', 'EISDIR') ? irregular(label) : error;
    });
    try {
      return { handle, stats: await regular(handle, label) };
    } catch (error) {
      await handle.close();
      throw error;
    }
  });
}

// Opens many files, folder by folder, as an archive does. The folder of the last file stays open: checking the whole path
// for each of the 100,000 small files of a Project Zomboid world takes longer than reading them.
export class ServerFileReader {
  private last: (Pin & { root: string; path: string }) | null = null;

  async open(root: string, file: string): Promise<FileHandle> {
    const parent = path.dirname(file);
    if (this.last?.path !== parent || this.last.root !== root) await this.enter(root, parent);
    if (this.last !== null) {
      const handle = await open(path.join(this.last.folder, path.basename(file)), constants.O_RDONLY | NO_FOLLOW | NO_WAIT).catch(() => null);
      if (handle !== null) {
        const usable = await handle.stat().then(
          (stats) => stats.isFile(),
          () => false,
        );
        if (usable) return handle;
        await handle.close();
      }
    }
    // a link that stays inside, or whatever is wrong with the file
    return (await openServerFile(root, file)).handle;
  }

  private async enter(root: string, parent: string): Promise<void> {
    await this.close();
    const label = labelOf(root, parent);
    const { real, missing } = await locate(root, parent);
    if (missing.length > 0) throw missingError(parent);
    const pin = await pinFolder(real, label);
    if (pin !== null) this.last = { ...pin, root, path: parent };
  }

  async close(): Promise<void> {
    const { last } = this;
    this.last = null;
    await last?.handle.close();
  }
}

export async function readServerFile(root: string, file: string, options: ReadOptions = {}): Promise<Buffer> {
  const { handle } = await openServerFile(root, file);
  const label = labelOf(root, file);
  const tooLarge = (): AppError => new AppError(413, 'SERVER_FILE_TOO_LARGE', `The file "${label}" in the server folder is too large to be read.`, undefined, { file: label });
  try {
    return await readHandleLimited(handle, options.maxBytes ?? MAX_READ_BYTES, tooLarge);
  } finally {
    await handle.close();
  }
}

// Runs `task` with a path that opens exactly this file, for code that takes a path and may open it more than once
export async function withServerFile<T>(root: string, file: string, task: (readable: string, stats: Stats) => Promise<T>): Promise<T> {
  const { handle, stats } = await openServerFile(root, file);
  try {
    const readable = `/proc/self/fd/${handle.fd}`;
    // no such paths on other systems: the gap described above
    return await task(process.platform === 'linux' && (await readlink(readable).catch(() => null)) !== null ? readable : file, stats);
  } finally {
    await handle.close();
  }
}

// Copies a file out of the server folder to `target`, which must not exist and lies where no server can write. Shares the
// blocks with the original on file systems that can (btrfs, XFS). Returns its size; null: it is larger than `maxBytes`, and
// nothing was copied.
export async function takeServerFile(root: string, file: string, target: string, maxBytes: number): Promise<number | null> {
  const taken = await withServerFile(root, file, async (readable, stats) => {
    if (stats.size > maxBytes) return false;
    await copyFile(readable, target, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
    return true;
  });
  return taken ? (await lstat(target)).size : null;
}

// `missing`: the text to take when there is no such file; every other failure is thrown
export async function readServerText(root: string, file: string, options: ReadOptions & { missing?: string } = {}): Promise<string> {
  try {
    return (await readServerFile(root, file, options)).toString('utf8');
  } catch (error) {
    if (options.missing !== undefined && isErrno(error, 'ENOENT', 'ENOTDIR')) return options.missing;
    throw error;
  }
}

export async function statServerFile(root: string, file: string): Promise<Stats | null> {
  try {
    const { real, missing } = await locate(root, file);
    return missing.length > 0 ? null : await lstat(real);
  } catch (error) {
    if (isErrno(error, 'ENOENT', 'ENOTDIR')) return null;
    throw error;
  }
}

// Where a path in the server folder really leads, without links: relative to that folder, with "/", and "." for itself
export async function realServerPath(root: string, target: string): Promise<string> {
  const { root: realRoot, real, missing } = await locate(root, target);
  return labelOf(realRoot, path.join(real, ...missing));
}

// The entries of a folder, at most `max` of them: a server could put any number there. `real` is its path without links,
// relative to the server folder (realServerPath).
export async function listServerFolder(root: string, folder: string, max: number): Promise<{ real: string; entries: Dirent[]; more: boolean }> {
  const { root: realRoot, real: target, missing } = await locate(root, folder);
  if (missing.length > 0) throw missingError(folder);
  const real = labelOf(realRoot, target);
  return pinned(target, labelOf(root, folder), async (place) => {
    const entries: Dirent[] = [];
    for await (const entry of await opendir(place)) {
      if (entries.length >= max) return { real, entries, more: true };
      entries.push(entry);
    }
    return { real, entries, more: false };
  });
}

// Makes the folder with those above it. Returns its real path.
export async function makeServerFolder(root: string, folder: string): Promise<string> {
  const label = labelOf(root, folder);
  if (!contains(root, folder)) throw outside(label);
  await mkdir(root, { recursive: true });
  let place = await locate(root, folder);
  // one level at a time, each in a folder that was checked
  for (let left = place.missing.length; place.missing.length > 0 && left > 0; left--) {
    const name = place.missing[0] as string;
    await pinned(place.real, label, (parent) =>
      mkdir(path.join(parent, name)).catch((error: unknown) => {
        if (!isErrno(error, 'EEXIST')) throw error;
      }),
    );
    place = await locate(root, folder);
  }
  if (place.missing.length > 0) throw missingError(folder);
  if (!(await lstat(place.real)).isDirectory()) throw irregular(label);
  return place.real;
}

// For folders that hold worlds: an existing one stays as it is, also behind a link to another disk
export async function keepOrMakeServerFolder(root: string, folder: string): Promise<void> {
  if ((await stat(folder).catch(() => null))?.isDirectory() !== true) await makeServerFolder(root, folder);
}

// Makes the folder and runs `task` in it. The path given to `task` is only valid until it ends. Names in the folder may
// still be links: rename and rm take the link itself, anything else has to look first.
export async function inServerFolder<T>(root: string, folder: string, task: (folder: string) => Promise<T>): Promise<T> {
  return pinned(await makeServerFolder(root, folder), labelOf(root, folder), task);
}

// The real path of a file that is written, which may not exist yet; its folder does
async function locateFile(root: string, file: string): Promise<string> {
  const { root: realRoot, real, missing } = await locate(root, file);
  if (missing.length > 1) throw missingError(file);
  // a link to the server folder itself: the folder above is not ours
  if (missing.length === 0 && real === realRoot) throw irregular(labelOf(root, file));
  return path.join(real, ...missing);
}

// Fills a new file under a name nobody can prepare and puts it in the place of `file` in one step
async function replaceFile(root: string, file: string, fill: (handle: FileHandle) => Promise<void>, mode?: number): Promise<void> {
  const label = labelOf(root, file);
  await makeServerFolder(root, path.dirname(file));
  const target = await locateFile(root, file);
  await pinned(path.dirname(target), label, async (folder) => {
    const place = path.join(folder, path.basename(target));
    const current = await lstat(place).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return null;
      throw error;
    });
    if (current !== null && !current.isFile()) throw current.isSymbolicLink() ? outside(label) : irregular(label);
    const keep = current === null ? mode : current.mode & 0o777;
    const temp = path.join(folder, `.${randomUUID()}.tmp`);
    try {
      const handle = await open(temp, 'wx', keep ?? 0o666);
      try {
        await fill(handle);
        // the mode given to open is cut by the umask
        if (current !== null && process.platform !== 'win32') await handle.chmod(current.mode & 0o777);
      } finally {
        await handle.close();
      }
      await renameWithRetry(temp, place);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  });
}

// Replaces the file in one step, so nobody reads half of it; an existing file keeps its mode
export async function writeServerFile(root: string, file: string, data: string | Uint8Array): Promise<void> {
  await replaceFile(root, file, (handle) => handle.writeFile(data));
}

async function copyContent(from: FileHandle, to: FileHandle): Promise<void> {
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  for (;;) {
    const { bytesRead } = await from.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) return;
    // writeFile on a handle continues at its position and writes everything
    await to.writeFile(buffer.subarray(0, bytesRead));
  }
}

// Copies `source` into the server folder. `sourceRoot`: the server folder `source` lies in, when it is not one of
// WorldFoundry's own files.
export async function copyServerFile(root: string, source: string, file: string, sourceRoot?: string): Promise<void> {
  const from = sourceRoot === undefined ? await open(source, 'r') : (await openServerFile(sourceRoot, source)).handle;
  try {
    const { mode } = await from.stat();
    await replaceFile(root, file, (to) => copyContent(from, to), mode & 0o777);
  } finally {
    await from.close();
  }
}

export async function appendServerFile(root: string, file: string, text: string): Promise<void> {
  const label = labelOf(root, file);
  const target = await locateFile(root, file);
  await pinned(path.dirname(target), label, async (folder) => {
    const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | NO_FOLLOW | NO_WAIT;
    const handle = await open(path.join(folder, path.basename(target)), flags, 0o666).catch((error: unknown) => {
      if (isErrno(error, 'ELOOP')) throw outside(label);
      // a pipe nobody reads, or a folder
      throw isErrno(error, 'ENXIO', 'EISDIR') ? irregular(label) : error;
    });
    try {
      assertOwnFile(root, file, await regular(handle, label));
      await handle.writeFile(text);
    } finally {
      await handle.close();
    }
  });
}

// Removes a file or a folder with everything in it, leaving file system errors unconverted for callers that inspect
// errno codes themselves (such as mods/fs-errors.ts). A link is removed itself and never what it leads to.
export async function removeFromServerRaw(root: string, target: string, signal?: AbortSignal): Promise<void> {
  target = path.resolve(target);
  const label = labelOf(root, target);
  if (!contains(root, target) || path.relative(root, target) === '') throw outside(label);
  let place: Place;
  try {
    place = await locate(root, path.dirname(target));
  } catch (error) {
    if (isErrno(error, 'ENOENT', 'ENOTDIR')) return;
    throw error;
  }
  if (place.missing.length > 0) return;
  await pinned(place.real, label, (folder) => removeTree(folder, path.basename(target), signal));
}

// Removes a file or a folder with everything in it. A link is removed itself and never what it leads to.
export async function removeFromServer(root: string, target: string, signal?: AbortSignal): Promise<void> {
  const resolved = path.resolve(target);
  try {
    await removeFromServerRaw(root, resolved, signal);
  } catch (error) {
    if (signal?.aborted === true) throw error;
    rethrowDeleteError(error, labelOf(root, resolved));
  }
}
