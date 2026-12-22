import path from 'node:path';
import { copyServerFile } from '../lib/server-files.js';
import { loadProperties, saveProperties } from './store.js';

// A copied Minecraft server gets its own port: server-port follows it, and query.port and rcon.port keep their distance
// to the game port. `sourceDir` is read when the file did not make it into the copy.
export async function moveProperties(sourceDir: string, targetDir: string, fallbackPort: number, newPort: number): Promise<void> {
  let { doc, exists } = await loadProperties(targetDir);
  if (!exists) {
    if (!(await loadProperties(sourceDir)).exists) return;
    await copyServerFile(targetDir, path.join(sourceDir, 'server.properties'), path.join(targetDir, 'server.properties'), sourceDir);
    ({ doc, exists } = await loadProperties(targetDir));
  }
  const port = (key: string): number | null => {
    const value = Number((doc.get(key) ?? '').trim());
    return Number.isInteger(value) && value >= 1 && value <= 65535 ? value : null;
  };
  const oldPort = port('server-port') ?? fallbackPort;
  for (const key of ['query.port', 'rcon.port']) {
    const value = port(key);
    if (value === null) continue;
    const moved = value + (newPort - oldPort);
    if (moved >= 1 && moved <= 65535) doc.set(key, String(moved));
  }
  doc.set('server-port', String(newPort));
  await saveProperties(targetDir, doc);
}
