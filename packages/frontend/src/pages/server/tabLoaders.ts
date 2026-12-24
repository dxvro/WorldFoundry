// The server tabs load on demand in a few grouped bundles, so the server page opens quickly without dozens of tiny
// requests. Which tab of which game comes from which bundle is in games/ui.tsx.
export const loadOverviewTabs = (): Promise<typeof import('./tabs/overview')> => import('./tabs/overview');
export const loadPlayersTabs = (): Promise<typeof import('./tabs/players')> => import('./tabs/players');
export const loadMinecraftModsTabs = (): Promise<typeof import('./tabs/minecraftMods')> => import('./tabs/minecraftMods');
export const loadGameModsTabs = (): Promise<typeof import('./tabs/gameMods')> => import('./tabs/gameMods');
// brings the parsers of the file formats along
export const loadModSettingsTab = (): Promise<typeof import('./tabs/modSettings')> => import('./tabs/modSettings');
export const loadBackupsTabs = (): Promise<typeof import('./tabs/backups')> => import('./tabs/backups');
export const loadMinecraftSettingsTabs = (): Promise<typeof import('./tabs/minecraftSettings')> => import('./tabs/minecraftSettings');
export const loadGameSettingsTabs = (): Promise<typeof import('./tabs/gameSettings')> => import('./tabs/gameSettings');
