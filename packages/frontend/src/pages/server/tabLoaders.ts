import type { GameId } from '@worldfoundry/backend/contract';
import type { ServerTab } from '../../lib/router';

export const loadOverviewTabs = (): Promise<typeof import('./tabs/overview')> => import('./tabs/overview');
export const loadPlayersTabs = (): Promise<typeof import('./tabs/players')> => import('./tabs/players');
export const loadMinecraftModsTabs = (): Promise<typeof import('./tabs/minecraftMods')> => import('./tabs/minecraftMods');
export const loadGameModsTabs = (): Promise<typeof import('./tabs/gameMods')> => import('./tabs/gameMods');
export const loadBackupsTabs = (): Promise<typeof import('./tabs/backups')> => import('./tabs/backups');
export const loadMinecraftSettingsTabs = (): Promise<typeof import('./tabs/minecraftSettings')> => import('./tabs/minecraftSettings');
export const loadGameSettingsTabs = (): Promise<typeof import('./tabs/gameSettings')> => import('./tabs/gameSettings');

// Map from a tab route to its grouped chunk import; non-Minecraft games use their own settings bundle under "config".
export const TAB_LOADERS: Record<ServerTab, () => Promise<unknown>> = {
  overview: loadOverviewTabs,
  console: loadOverviewTabs,
  players: loadPlayersTabs,
  mods: loadMinecraftModsTabs,
  store: loadMinecraftModsTabs,
  workshop: loadGameModsTabs,
  ficsit: loadGameModsTabs,
  thunderstore: loadGameModsTabs,
  backups: loadBackupsTabs,
  config: loadMinecraftSettingsTabs,
  world: loadMinecraftSettingsTabs,
  files: loadGameSettingsTabs,
};

export function preloadServerTab(tab: ServerTab, game?: GameId): void {
  const load = tab === 'config' && game !== undefined && game !== 'minecraft' ? loadGameSettingsTabs : TAB_LOADERS[tab];
  // Hover/focus preloads are ignored on failure; only a tab the user opens reaches LazyBoundary.
  void load().catch(() => {});
}
