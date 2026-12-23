import { lstat, mkdir, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry } from '../lib/fs-retry.js';
import { assertInServer, makeServerFolder } from '../lib/server-files.js';
import { rethrowFsError } from '../mods/fs-errors.js';
import type { Manifest } from './manifest.js';
import type { BackupLayout } from './world.js';

// Moves what exists aside, moves the restored data in, and puts everything back if any step fails
export async function swapIn(serverDir: string, staging: string, trash: string, manifest: Manifest, currentLevel: string, layout: BackupLayout): Promise<void> {
  const incoming = [...manifest.worlds, ...manifest.configItems];
  const replaced = new Set([...incoming, ...layout.worlds(manifest.levelName), ...layout.worlds(currentLevel)]);
  const aside: Array<{ from: string; to: string }> = [];
  const placed: Array<{ from: string; to: string }> = [];
  const exists = (file: string): Promise<boolean> => lstat(file).then(() => true, () => false);
  try {
    await mkdir(trash, { recursive: true });
    for (const name of replaced) {
      const source = path.join(serverDir, name);
      // config items are only replaced when the backup brings them, worlds always (a stale Nether must not stay)
      const isConfig = layout.configFiles.includes(name) || layout.configDirs.includes(name);
      if (isConfig && !incoming.includes(name)) continue;
      // no link on the way to an item that lies deeper may lead elsewhere
      await assertInServer(serverDir, path.dirname(source));
      if (!(await exists(source))) continue;
      const target = path.join(trash, name);
      await mkdir(path.dirname(target), { recursive: true });
      await renameWithRetry(source, target);
      aside.push({ from: source, to: target });
    }
    for (const name of incoming) {
      const from = path.join(staging, name);
      const to = path.join(serverDir, name);
      await makeServerFolder(serverDir, path.dirname(to));
      await renameWithRetry(from, to);
      placed.push({ from, to });
    }
  } catch (error) {
    for (const move of [...placed].reverse()) await renameWithRetry(move.to, move.from).catch(() => undefined);
    for (const move of [...aside].reverse()) await renameWithRetry(move.to, move.from).catch(() => undefined);
    // the folders made for items that lie deeper; the trash is only removed when it is empty
    for (const { to } of aside) if (path.dirname(to) !== trash) await rmdir(path.dirname(to)).catch(() => undefined);
    rethrowFsError(error, path.basename(serverDir));
  }
}
