import type { GameId } from '@worldfoundry/backend/contract';
import { createElement, lazy, type ComponentType, type LazyExoticComponent } from 'react';
import { LOADER_LABEL } from '../components/status';
import type { Dictionary } from '../i18n';
import type { ServerTab } from '../lib/router';
import type { RuntimeStatus, ServerView } from '../lib/types';
import { loadBackupsTabs, loadGameModsTabs, loadGameSettingsTabs, loadMinecraftModsTabs, loadMinecraftSettingsTabs, loadModSettingsTab, loadOverviewTabs, loadPlayersTabs } from '../pages/server/tabLoaders';
import { ARK_MAPS, arkSettings } from './ark';
import { hostedSettings, type HostedGame } from './hosted';
import { satisfactorySettings } from './satisfactory';
import { zomboidSettings } from './zomboid';

// Everything the interface does differently per game. This file is part of the start bundle: it only names the bundles
// with the tabs and wizards (lazy), so that no code of a game is loaded before one of its pages is opened.

export interface ServerTabProps {
  server: ServerView;
  status: RuntimeStatus;
  // where this game keeps its mods, for links from the overview
  modsTab: ServerTab;
}

export interface GameTab {
  Component: LazyExoticComponent<ComponentType<ServerTabProps>>;
  // fetches the bundle without showing anything
  load: () => Promise<unknown>;
}

export interface GameUi {
  // the parts of the server page, in their order
  tabs: Partial<Record<ServerTab, GameTab>>;
  // the page behind /new/<game>
  Wizard: LazyExoticComponent<ComponentType>;
  // below the server name: what tells two servers of this game apart (version, map, world, branch)
  facts: (server: ServerView, t: Dictionary) => string[];
  // all ports a player or a router needs to know
  ports: (server: ServerView, t: Dictionary) => string;
  // the first fact stands in for the name of the game (Minecraft: loader and version)
  ownTitle?: boolean;
  // the line under the name on the overview; absent: the name of the game
  cardTitle?: (server: ServerView, t: Dictionary) => string;
  // the mods of this game do not come from the Steam Workshop: its part is called "Mods"
  plainMods?: true;
  // file endings the world import takes
  worldFiles?: string;
}

function tab<M>(load: () => Promise<M>, pick: (module: M) => ComponentType<ServerTabProps>): GameTab {
  return { load, Component: lazy(async () => ({ default: pick(await load()) })) };
}

function page<M>(load: () => Promise<M>, pick: (module: M) => ComponentType): GameUi['Wizard'] {
  return lazy(async () => ({ default: pick(await load()) }));
}

const overview = tab(loadOverviewTabs, (module) => module.OverviewTab);
const console = tab(loadOverviewTabs, (module) => module.ConsoleTab);
const players = tab(loadPlayersTabs, (module) => module.GamePlayersTab);
const backups = tab(loadBackupsTabs, (module) => module.BackupsTab);
const files = tab(loadGameSettingsTabs, (module) => module.FilesTab);
const customMods = tab(loadGameModsTabs, (module) => module.CustomModsSection);
const modSettings = tab(loadModSettingsTab, (module) => module.ModConfigTab);

const portOf = (server: ServerView, t: Dictionary): string => t.server.header.port(server.port);
const setting = (server: ServerView, key: string): string | null => {
  const value = hostedSettings(server)[key];
  return typeof value === 'string' && value !== '' ? value : null;
};
const queryPortOf = (server: ServerView, t: Dictionary): string => {
  const query = hostedSettings(server)['queryPort'];
  return typeof query === 'number' ? t.hosted.header.portsQuery(server.port, query) : portOf(server, t);
};
const worldFact =
  (key: string): GameUi['facts'] =>
  (server, t) => {
    const world = setting(server, key);
    return world === null ? [] : [t.hosted.header.world(world)];
  };

// The newer games share one wizard and one settings page, which are told which game they are for
const hostedConfig = (game: HostedGame): GameTab =>
  tab(loadGameSettingsTabs, (module) => ({ server, status }) => createElement(module.HostedSettingsTab, { server, status, game }));
const hostedWizard = (game: HostedGame): GameUi['Wizard'] =>
  page(
    () => import('../pages/HostedWizard'),
    (module) => () => createElement(module.HostedWizard, { game }),
  );

export const GAME_UI: Record<GameId, GameUi> = {
  minecraft: {
    tabs: {
      overview,
      console,
      players: tab(loadPlayersTabs, (module) => module.PlayersTab),
      mods: tab(loadMinecraftModsTabs, (module) => module.ModsTab),
      store: tab(loadMinecraftModsTabs, (module) => module.StoreTab),
      'mod-settings': modSettings,
      backups,
      config: tab(loadMinecraftSettingsTabs, (module) => module.ConfigTab),
      world: tab(loadMinecraftSettingsTabs, (module) => module.WorldTab),
    },
    Wizard: page(
      () => import('../pages/CreateWizard'),
      (module) => module.CreateWizard,
    ),
    ownTitle: true,
    facts: (server, t) => [`${LOADER_LABEL[server.loader]}${server.loaderVersion === null ? '' : ` ${server.loaderVersion}`} · ${t.server.header.minecraft(server.mcVersion)}`],
    ports: portOf,
    cardTitle: (server, t) => `${LOADER_LABEL[server.loader]} · ${t.overview.minecraftVersion(server.mcVersion)}`,
  },
  zomboid: {
    tabs: { overview, console, players, workshop: tab(loadGameModsTabs, (module) => module.WorkshopTab), 'mod-settings': modSettings, backups, config: tab(loadGameSettingsTabs, (module) => module.ZomboidSettingsTab), files },
    Wizard: page(
      () => import('../pages/ZomboidWizard'),
      (module) => module.ZomboidWizard,
    ),
    facts: (server, t) => {
      const settings = zomboidSettings(server);
      return settings === null ? [] : [t.zomboid.header.branch(settings.branch)];
    },
    ports: (server, t) => {
      const settings = zomboidSettings(server);
      return settings === null ? portOf(server, t) : t.zomboid.header.ports(server.port, settings.udpPort);
    },
  },
  satisfactory: {
    tabs: { overview, console, players, ficsit: tab(loadGameModsTabs, (module) => module.FicsitTab), 'mod-settings': modSettings, backups, config: tab(loadGameSettingsTabs, (module) => module.SatisfactorySettingsTab), files },
    Wizard: page(
      () => import('../pages/SatisfactoryWizard'),
      (module) => module.SatisfactoryWizard,
    ),
    facts: (server, t) => {
      const settings = satisfactorySettings(server);
      return settings === null ? [] : [t.satisfactory.header.branch(settings.branch)];
    },
    ports: (server, t) => {
      const settings = satisfactorySettings(server);
      return settings === null ? portOf(server, t) : t.satisfactory.header.ports(server.port, settings.reliablePort);
    },
    worldFiles: '.sav,.zip,.tar.gz,.tgz',
  },
  ark: {
    tabs: { overview, console, players, workshop: tab(loadGameModsTabs, (module) => module.ArkModsTab), 'mod-settings': modSettings, backups, config: tab(loadGameSettingsTabs, (module) => module.ArkSettingsTab), files },
    Wizard: page(
      () => import('../pages/ArkWizard'),
      (module) => module.ArkWizard,
    ),
    facts: (server, t) => {
      const settings = arkSettings(server);
      return settings === null ? [] : [t.ark.header.map(ARK_MAPS[settings.map] ?? settings.map)];
    },
    ports: (server, t) => {
      const settings = arkSettings(server);
      return settings === null ? portOf(server, t) : t.ark.header.ports(server.port, settings.queryPort);
    },
  },
  asa: {
    tabs: { overview, console, players, workshop: tab(loadGameModsTabs, (module) => module.AsaModsTab), 'mod-settings': modSettings, crossplay: tab(loadGameSettingsTabs, (module) => module.AsaCrossplayTab), backups, config: hostedConfig('asa'), files },
    Wizard: hostedWizard('asa'),
    plainMods: true,
    facts: (server, t) => {
      const map = setting(server, 'map');
      return map === null ? [] : [t.ark.header.map(t.hosted.options.asaMap[map] ?? map)];
    },
    ports: portOf,
  },
  valheim: {
    tabs: { overview, console, players, thunderstore: tab(loadGameModsTabs, (module) => module.ThunderstoreTab), 'mod-settings': modSettings, backups, config: hostedConfig('valheim'), files },
    Wizard: hostedWizard('valheim'),
    facts: worldFact('world'),
    ports: queryPortOf,
  },
  sevendays: {
    tabs: { overview, console, players, workshop: customMods, 'mod-settings': modSettings, backups, config: hostedConfig('sevendays'), files },
    Wizard: hostedWizard('sevendays'),
    plainMods: true,
    facts: worldFact('world'),
    // the game port and the two after it
    ports: (server, t) => t.hosted.header.portRange(server.port, server.port + 2),
  },
  palworld: {
    tabs: { overview, console, players, workshop: customMods, 'mod-settings': modSettings, backups, config: hostedConfig('palworld'), files },
    Wizard: hostedWizard('palworld'),
    plainMods: true,
    facts: () => [],
    ports: queryPortOf,
  },
  terraria: {
    tabs: { overview, console, players, workshop: tab(loadGameModsTabs, (module) => module.TerrariaModsTab), 'mod-settings': modSettings, backups, config: hostedConfig('terraria'), files },
    Wizard: hostedWizard('terraria'),
    facts: (server, t) => [...worldFact('world')(server, t), ...(setting(server, 'program') === 'tmodloader' ? [t.hosted.options.terrariaProgram['tmodloader'] ?? 'tModLoader'] : [])],
    ports: portOf,
    worldFiles: '.wld,.zip,.tar.gz,.tgz',
  },
  vrising: {
    tabs: { overview, console, players, thunderstore: tab(loadGameModsTabs, (module) => module.ThunderstoreTab), 'mod-settings': modSettings, backups, config: hostedConfig('vrising'), files },
    Wizard: hostedWizard('vrising'),
    facts: worldFact('saveName'),
    ports: queryPortOf,
  },
  astroneer: {
    tabs: { overview, console, players, backups, config: hostedConfig('astroneer'), files },
    Wizard: hostedWizard('astroneer'),
    facts: () => [],
    ports: portOf,
    worldFiles: '.savegame,.zip,.tar.gz,.tgz',
  },
};

export const tabsOf = (game: GameId): ServerTab[] => Object.keys(GAME_UI[game].tabs) as ServerTab[];

// not every game has mods in WorldFoundry
const MOD_TABS: readonly ServerTab[] = ['mods', 'workshop', 'ficsit', 'thunderstore'];
export const hasMods = (game: GameId): boolean => MOD_TABS.some((part) => GAME_UI[game].tabs[part] !== undefined);

// Whether this server can load mods at all: the programs of Mojang and of Terraria itself cannot
export const loadsMods = (server: ServerView): boolean =>
  hasMods(server.game) && !(server.game === 'minecraft' && server.loader === 'vanilla') && !(server.game === 'terraria' && setting(server, 'program') !== 'tmodloader');

export function preloadServerTab(part: ServerTab, game: GameId): void {
  // Hover/focus preloads are ignored on failure; only a tab the user opens reaches LazyBoundary.
  void GAME_UI[game].tabs[part]?.load().catch(() => {});
}
