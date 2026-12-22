import path from 'node:path';
import type { Server } from '../db/schema.js';
import { readServerText } from '../lib/server-files.js';
import { exists } from './steam-game.js';
import type { ProgramUpdateSupport } from './types.js';

// The program of every game lies in <server folder>/server. Worlds, settings and mods of the user are in folders of
// their own next to it, or inside it under names that no Steam depot contains, so SteamCMD leaves them alone.

// "key"  "value" of the AppState block; the nested blocks do not repeat these keys
const manifestValue = (text: string, key: string): string | null => new RegExp(String.raw`^\s*"${key}"\s+"([^"]{1,40})"`, 'mi').exec(text)?.[1] ?? null;

export interface SteamManifest {
  buildId: string;
  updatedAt: Date | null;
  // Steam finished its last job: the files are those of one build and not a mix of two
  complete: boolean;
}

// <folder>/steamapps/appmanifest_<app id>.acf, written by SteamCMD
export function parseSteamManifest(text: string): SteamManifest | null {
  const buildId = manifestValue(text, 'buildid');
  if (buildId === null || !/^\d{1,20}$/.test(buildId)) return null;
  const seconds = Number(manifestValue(text, 'LastUpdated'));
  const flags = Number(manifestValue(text, 'StateFlags'));
  return {
    buildId,
    // beyond the limit a Date is invalid
    updatedAt: Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 8.64e12 ? new Date(seconds * 1000) : null,
    // 4: fully installed, 6: fully installed and an update is known but not begun
    complete: flags === 4 || flags === 6,
  };
}

export function steamProgramUpdate(appId: number, programDir: (dir: string) => string, programs: (dir: string) => string[]): ProgramUpdateSupport {
  const manifest = async (dir: string): Promise<SteamManifest | null> =>
    parseSteamManifest(await readServerText(dir, path.join(programDir(dir), 'steamapps', `appmanifest_${appId}.acf`)).catch(() => ''));
  return {
    installed: async (_server: Server, dir: string) => {
      const found = await manifest(dir);
      return { version: found?.buildId ?? null, updatedAt: found?.updatedAt ?? null };
    },
    usable: async (dir: string) => {
      if ((await manifest(dir))?.complete !== true) return false;
      for (const file of programs(dir)) if (await exists(file)) return true;
      return false;
    },
  };
}
