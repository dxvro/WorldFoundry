import path from 'node:path';
import { statServerFile } from '../lib/server-files.js';
import type { GameId, ModConfigSource } from './types.js';

// What differs between the games whose mods come from Thunderstore (thunderstore.ts holds what they share). A file of
// its own, as the adapters ask here whether BepInEx is installed.
export interface ThunderstoreProfile {
  // the part of thunderstore.io/c/<community>/
  community: string;
  // Namespace-Name of the BepInEx pack, and the folder in its zip whose content belongs into the program folder
  loader: string;
  loaderFolder: string;
  // relative to the program folder: BepInEx is in place once this file is
  loaderFile: string;
  // the folder of the program in the server folder
  programFolder: string;
  // Thunderstore's own labels for the side a mod runs on
  categories: { server: string; client: string };
}

export const VALHEIM_THUNDERSTORE: ThunderstoreProfile = {
  community: 'valheim',
  loader: 'denikson-BepInExPack_Valheim',
  loaderFolder: 'BepInExPack_Valheim',
  loaderFile: path.join('BepInEx', 'core', 'BepInEx.Preloader.dll'),
  programFolder: 'server',
  categories: { server: 'server-side', client: 'client-side' },
};

// V Rising is an IL2CPP game: its BepInEx has another core and brings its own .NET runtime
export const VRISING_THUNDERSTORE: ThunderstoreProfile = {
  community: 'v-rising',
  loader: 'BepInEx-BepInExPack_V_Rising',
  loaderFolder: 'BepInExPack_V_Rising',
  loaderFile: path.join('BepInEx', 'core', 'BepInEx.Unity.IL2CPP.dll'),
  programFolder: 'server',
  categories: { server: 'server', client: 'client' },
};

const PROFILES: Partial<Record<GameId, ThunderstoreProfile>> = { valheim: VALHEIM_THUNDERSTORE, vrising: VRISING_THUNDERSTORE };

export const thunderstoreProfile = (game: GameId): ThunderstoreProfile | null => PROFILES[game] ?? null;

// The BepInEx packs of all communities are named BepInExPack or BepInExPack_<game>. The pack of another game does not
// load here and would only lie among the plugins.
export const isForeignLoader = (profile: ThunderstoreProfile, fullName: string): boolean => fullName !== profile.loader && /^[^-]+-BepInExPack(?:_|$)/i.test(fullName);

// The adapter then starts the server with BepInEx. A link that leads out of the server folder is refused.
export const bepinexInstalled = async (profile: ThunderstoreProfile, serverDir: string): Promise<boolean> =>
  (await statServerFile(serverDir, path.join(serverDir, profile.programFolder, profile.loaderFile)))?.isFile() === true;

// BepInEx writes a .cfg per plugin at the first start and names the plugin in its first line
const PLUGIN_HEADER = /^#+ *Settings file was created by plugin (.{1,200}) v\S+\s*$/m;

export const bepinexConfigs = (profile: ThunderstoreProfile): ModConfigSource => ({
  folder: `${profile.programFolder}/BepInEx/config`,
  maxDepth: 3,
  formats: { cfg: 'ini' },
  modOf: async (parts, { head }) => {
    if (parts.length === 1 && parts[0]?.toLowerCase() === 'bepinex.cfg') return 'BepInEx';
    return PLUGIN_HEADER.exec(await head())?.[1]?.trim() || null;
  },
});
