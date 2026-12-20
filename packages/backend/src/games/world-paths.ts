import path from 'node:path';
import type { Server } from '../db/schema.js';
import type { GameAdapter } from './types.js';

export const inside = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

// What the world of a server is, as absolute paths: `leaveOut` without `keep` (files or whole folders inside it that are
// settings). A copy without the world leaves it out, a reset removes it.
export async function worldPaths(adapter: GameAdapter, server: Server, dir: string): Promise<{ leaveOut: string[]; keep: string[] }> {
  if (adapter.withoutWorld !== undefined) return adapter.withoutWorld(server, dir);
  const layout = await adapter.backupLayout(server, dir);
  return { leaveOut: layout.worlds(layout.levelName).map((name) => path.join(layout.root, name)), keep: [] };
}
