import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, rename, rm, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';

// Deletes a folder a game server can change at the same moment. rm of Node walks by path: a subfolder that becomes a
// link while it is emptied makes it delete the files of the same names in the place the link leads to. Here every
// folder is opened without following links and emptied through its handle (/proc/self/fd), so what is deleted is always
// the folder that was opened, whatever stands under its name by then. A link is removed itself.
//
// Moving the folder out of the reach of the server first and deleting it there would do as well, but only for an
// isolated server, and a crash would leave it behind in a place of its own.
//
// Only Linux has such handles. Elsewhere rm does the work, and the gap described above remains.

const FOLDER = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);
const PINNED = '/proc/self/fd/';
// files that are deleted at the same time
const BATCH = 32;
// One folder is open per level. What lies deeper is moved up and deleted from there, so the number of open files stays
// small however deep a mod nests its folders.
const MAX_DEPTH = 32;
// A running server can add files and folders faster than they are deleted. Two limits for the whole tree make sure that
// this ends, as rm does, with ENOTEMPTY: how often a folder is tried again, and the time left once there is a sign
// that somebody else is at work. A quiet tree may take as long as it needs.
//
// The sign, apart from a folder that has to be tried again, is the ctime of a folder when it is opened: every file system
// keeps it, it changes with every entry added to the folder, and a game cannot set it back. Nothing done here changes it
// before the folder is opened, except for the folders that are moved up.
const MAX_RETRIES = 20;
const DISTURBED_MS = 10_000;

interface Tree {
  // the handle of the folder that is deleted
  top: string;
  // something was moved up in this round
  again: boolean;
  // The names of what was moved up; its ctime comes from that. A game that fills or exchanges such a folder is still
  // noticed: whatever it adds is new itself.
  moved: Set<string>;
  // folders changed after this are a sign, in the time of the file system
  startedAt: number;
  retries: number;
  // when to give up; null: undisturbed so far
  until: number | null;
  signal: AbortSignal | undefined;
}

function disturbed(tree: Tree): void {
  tree.until ??= Date.now() + DISTURBED_MS;
}

const isOver = (tree: Tree): boolean => tree.until !== null && Date.now() > tree.until;

// The clock of the file system can differ from ours (a network drive), so it is asked: setting the mode a folder already has
// changes its ctime to now.
async function timeOf(handle: FileHandle): Promise<number> {
  const before = await handle.stat();
  await handle.chmod(before.mode & 0o7777).catch(() => undefined);
  const { ctimeMs } = await handle.stat();
  // Not our folder, or a coarse clock: ours then, or the last change of the folder where the other clock is ahead. One
  // more, because Date.now() leaves out the fractions.
  return ctimeMs > before.ctimeMs ? ctimeMs : Math.max(ctimeMs, Date.now() + 1);
}

const notEmpty = (): NodeJS.ErrnoException => Object.assign(new Error('ENOTEMPTY: directory not empty, new files keep appearing in it'), { code: 'ENOTEMPTY' });

const codeOf = (error: unknown): string => String((error as NodeJS.ErrnoException | null)?.code);

// names are bytes on Linux, not always text
const join = (folder: string, name: Buffer): Buffer => Buffer.concat([Buffer.from(`${folder}/`), name]);

// Removes a file or a link; true when it is a folder
async function unlinkFile(place: Buffer): Promise<boolean> {
  try {
    await unlink(place);
  } catch (error) {
    if (codeOf(error) === 'EISDIR') return true;
    if (codeOf(error) !== 'ENOENT') throw error;
  }
  return false;
}

async function removeEntry(parent: string, name: Buffer, depth: number, tree: Tree): Promise<void> {
  const place = join(parent, name);
  for (;;) {
    tree.signal?.throwIfAborted();
    if (!(await unlinkFile(place))) return;
    if (isOver(tree)) throw notEmpty();
    if (depth >= MAX_DEPTH) {
      const above = `.${randomUUID()}`;
      try {
        await rename(place, path.join(tree.top, above));
      } catch (error) {
        if (codeOf(error) === 'ENOENT') return;
        throw error;
      }
      tree.moved.add(above);
      tree.again = true;
      return;
    }
    try {
      const handle = await open(place, FOLDER);
      try {
        if (depth === 0) tree.startedAt = await timeOf(handle);
        else if (!(depth === 1 && tree.moved.delete(name.toString())) && (await handle.stat()).ctimeMs > tree.startedAt) disturbed(tree);
        await empty(`${PINNED}${handle.fd}`, depth, tree);
      } finally {
        await handle.close();
      }
      await rmdir(place);
      return;
    } catch (error) {
      if (codeOf(error) === 'ENOENT') return;
      // ELOOP, ENOTDIR: it is a link or a file by now. ENOTEMPTY: something was added meanwhile.
      if (!['ELOOP', 'ENOTDIR', 'ENOTEMPTY', 'EEXIST'].includes(codeOf(error)) || ++tree.retries > MAX_RETRIES || isOver(tree)) throw error;
      disturbed(tree);
    }
  }
}

async function empty(folder: string, depth: number, tree: Tree): Promise<void> {
  // only the uppermost folder gets what lay too deep
  const uppermost = depth === 0;
  if (uppermost) tree.top = folder;
  for (;;) {
    if (uppermost) tree.again = false;
    const names = await readdir(folder, { encoding: 'buffer' });
    const folders: Buffer[] = [];
    for (let start = 0; start < names.length; start += BATCH) {
      tree.signal?.throwIfAborted();
      const batch = names.slice(start, start + BATCH);
      const isFolder = await Promise.all(batch.map((name) => unlinkFile(join(folder, name))));
      folders.push(...batch.filter((_, index) => isFolder[index]));
    }
    // one after the other, or the open folders would add up
    for (const name of folders) await removeEntry(folder, name, depth + 1, tree);
    if (!uppermost || !tree.again) return;
  }
}

// `folder`: a path through the handle of an open folder where there are such handles, see server-files.ts. `signal` ends the
// deletion in the middle, with its reason as the error; rm does not know it and is only not begun.
export async function removeTree(folder: string, name: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (folder.startsWith(PINNED)) await removeEntry(folder, Buffer.from(name), 0, { top: '', again: false, moved: new Set(), startedAt: 0, retries: 0, until: null, signal });
  else await rm(path.join(folder, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
