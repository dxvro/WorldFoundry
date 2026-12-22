import type { GameId } from '@worldfoundry/backend/contract';
import type { AuthRole, InstallState, RuntimeStatus, ServerState } from './types';
import type { Theme } from './theme';
import { serverPath } from './router';

export type ServerActionKind = 'start' | 'stop' | 'restart' | 'backup' | 'console';
export type GeneralActionKind = 'new-server' | 'import-world' | 'toggle-theme';
export type SearchGroupId = 'servers' | 'actions' | 'pages';

export const SERVER_ACTION_ORDER: readonly ServerActionKind[] = ['start', 'stop', 'restart', 'backup', 'console'];

const MAX_SERVERS = 5;
const MAX_ACTIONS = 8;
const MAX_PAGES = 6;

export interface SearchServer {
  id: string;
  name: string;
  game: GameId;
  gameName: string;
  installState: InstallState;
  state: ServerState;
}

export interface SearchPage {
  key: string;
  label: string;
  detail: string;
  to: string;
}

export interface SearchLabels {
  groups: Record<SearchGroupId, string>;
  serverActions: Record<ServerActionKind, string>;
  forServer: (action: string, server: string) => string;
  generalActions: {
    newServer: string;
    importWorld: string;
    themeToLight: string;
    themeToDark: string;
  };
}

export type SearchItem =
  | {
      kind: 'server';
      group: 'servers';
      key: string;
      serverId: string;
      label: string;
      detail: string;
      to: string;
    }
  | {
      kind: 'server-action';
      group: 'actions';
      key: string;
      action: ServerActionKind;
      serverId: string;
      serverName: string;
      label: string;
      detail: string;
      // True only when the query names both the action and this server, so it may be highlighted automatically.
      explicitTarget: boolean;
    }
  | {
      kind: 'general-action';
      group: 'actions';
      key: string;
      action: GeneralActionKind;
      label: string;
      detail: string;
    }
  | {
      kind: 'page';
      group: 'pages';
      key: string;
      label: string;
      detail: string;
      to: string;
    };

export interface SearchGroup {
  id: SearchGroupId;
  label: string;
  items: SearchItem[];
}

export interface MatchSearchInput {
  query: string;
  servers: readonly SearchServer[];
  pages: readonly SearchPage[];
  role: AuthRole;
  // server ids this account may access; null means every server
  allowedServers: readonly string[] | null;
  theme: Theme;
  labels: SearchLabels;
}

export interface MatchSearchResult {
  groups: SearchGroup[];
  flat: SearchItem[];
}

const toWords = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[\s:/\\\-_,()[\]]+/)
    .filter(Boolean);

const hasWordPrefix = (words: readonly string[], token: string): boolean => words.some((word) => word.startsWith(token));

// Players a status knows: names when listed, else the bare count of games that only report a number.
export const playerCountOf = (status: Pick<RuntimeStatus, 'players' | 'playerCount'>): number =>
  status.players.length > 0 ? status.players.length : (status.playerCount ?? 0);

// Checks whether a server action is allowed right now by the server's state and the user's role.
// Destructive actions (delete, restore, kill) are deliberately excluded from global search.
export function canRunServerAction(
  action: ServerActionKind,
  server: Pick<SearchServer, 'installState' | 'state'>,
  role: AuthRole,
): boolean {
  if (server.installState !== 'installed') return false;
  switch (action) {
    case 'start':
      return server.state === 'offline' || server.state === 'crashed';
    case 'stop':
      return server.state === 'online' || server.state === 'starting' || server.state === 'preparing';
    case 'restart':
      return role === 'guest' ? server.state === 'online' : server.state === 'online' || server.state === 'starting';
    case 'backup':
      return role !== 'guest' && (server.state === 'online' || server.state === 'offline' || server.state === 'crashed');
    case 'console':
      return role !== 'guest';
  }
}

export function canRunGeneralAction(action: GeneralActionKind, role: AuthRole): boolean {
  switch (action) {
    case 'new-server':
    case 'import-world':
      return role === 'owner';
    case 'toggle-theme':
      return true;
  }
}

const SERVER_ACTION_KEYWORDS: Record<ServerActionKind, readonly string[]> = {
  start: ['start'],
  stop: ['stop'],
  restart: ['restart'],
  backup: ['backup', 'back', 'up'],
  console: ['console', 'open'],
};

const GENERAL_ACTION_KEYWORDS: Record<GeneralActionKind, readonly string[]> = {
  'new-server': ['new', 'server', 'create'],
  'import-world': ['import', 'world'],
  'toggle-theme': ['theme', 'light', 'dark', 'mode', 'switch', 'change'],
};

interface Scored<T> {
  item: T;
  score: number;
  order: number;
}

const sortScored = <T>(entries: Scored<T>[], limit: number): T[] =>
  entries
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, limit)
    .map((entry) => entry.item);

function scoreServer(server: SearchServer, joined: string, tokens: readonly string[]): number | null {
  const nameLower = server.name.toLowerCase();
  const nameWords = toWords(server.name);
  const gameLower = server.gameName.toLowerCase();
  const gameWords = toWords(server.gameName);

  let allInName = true;
  let allNamePrefix = true;
  for (const token of tokens) {
    const prefix = hasWordPrefix(nameWords, token);
    const inName = prefix || nameLower.includes(token);
    if (!inName) {
      allInName = false;
      allNamePrefix = false;
      if (!hasWordPrefix(gameWords, token) && !gameLower.includes(token)) return null;
    } else if (!prefix) {
      allNamePrefix = false;
    }
  }
  if (nameLower === joined) return 100;
  if (nameLower.startsWith(joined)) return 85;
  if (allNamePrefix) return 70;
  if (allInName) return 50;
  return 25;
}

function scoreServerAction(
  action: ServerActionKind,
  actionLabel: string,
  server: SearchServer,
  joined: string,
  tokens: readonly string[],
): { score: number; explicitTarget: boolean } | null {
  // Action keywords match strictly by word prefix so "start" never matches "restart".
  const actionWords = [...toWords(actionLabel), ...SERVER_ACTION_KEYWORDS[action]];
  const serverLower = server.name.toLowerCase();
  const serverWords = toWords(server.name);

  let matchedAction = false;
  let matchedServer = false;
  let matchedServerOnly = false;
  let exactAction = false;
  let serverPrefixOnly = true;
  const matchedActionWords = new Set<string>();

  for (const token of tokens) {
    const inAction = hasWordPrefix(actionWords, token);
    const inServerPrefix = hasWordPrefix(serverWords, token);
    const inServer = inServerPrefix || serverLower.includes(token);
    if (!inAction && !inServer) return null;
    if (inAction) {
      matchedAction = true;
      if (actionWords.includes(token)) exactAction = true;
      for (const word of actionWords) {
        if (word.startsWith(token)) matchedActionWords.add(word);
      }
    }
    if (inServer) {
      matchedServer = true;
      if (!inAction) matchedServerOnly = true;
      if (!inServerPrefix) serverPrefixOnly = false;
    }
  }

  // Only true when separate tokens name both the action and this server, so an action query alone
  // (even when a server shares a prefix, like "sto" / "Stoneblock" or "back up" / "Backyard") is never auto-highlighted.
  const explicitTarget =
    tokens.length >= 2 &&
    matchedAction &&
    matchedServer &&
    (matchedServerOnly || matchedActionWords.size < tokens.length || new Set(tokens).size < tokens.length);

  const serverBonus = serverLower === joined ? 15 : serverLower.startsWith(joined) ? 10 : serverPrefixOnly ? 5 : 0;
  const score =
    matchedAction && matchedServer
      ? 90 + (exactAction ? 5 : 0) + serverBonus
      : matchedAction
        ? 75 + (exactAction ? 10 : 0)
        : 50 + serverBonus;
  return { score, explicitTarget };
}

function scoreGeneralAction(
  action: GeneralActionKind,
  label: string,
  joined: string,
  tokens: readonly string[],
): number | null {
  const labelLower = label.toLowerCase();
  const labelWords = toWords(label);
  const allWords = [...labelWords, ...GENERAL_ACTION_KEYWORDS[action]];

  let allInLabel = true;
  for (const token of tokens) {
    if (!hasWordPrefix(allWords, token)) return null;
    if (!hasWordPrefix(labelWords, token)) allInLabel = false;
  }
  if (labelLower === joined) return 100;
  if (labelLower.startsWith(joined)) return 85;
  return allInLabel ? 72 : 58;
}

function scorePage(page: SearchPage, joined: string, tokens: readonly string[]): number | null {
  const labelLower = page.label.toLowerCase();
  const labelWords = toWords(page.label);
  const detailLower = page.detail.toLowerCase();
  const detailWords = toWords(page.detail);

  let allInLabel = true;
  let allLabelPrefix = true;
  for (const token of tokens) {
    const prefix = hasWordPrefix(labelWords, token);
    const inLabel = prefix || labelLower.includes(token);
    if (!inLabel) {
      allInLabel = false;
      allLabelPrefix = false;
      if (!hasWordPrefix(detailWords, token) && !detailLower.includes(token)) return null;
    } else if (!prefix) {
      allLabelPrefix = false;
    }
  }
  if (labelLower === joined) return 100;
  if (labelLower.startsWith(joined)) return 80;
  if (allLabelPrefix) return 65;
  if (allInLabel) return 45;
  return 25;
}

export function matchSearch(input: MatchSearchInput): MatchSearchResult {
  const trimmed = input.query.trim().toLowerCase();
  if (trimmed === '') return { groups: [], flat: [] };
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return { groups: [], flat: [] };
  const joined = tokens.join(' ');

  const { role, allowedServers, theme, labels } = input;
  const visibleServers = allowedServers === null ? input.servers : input.servers.filter((server) => allowedServers.includes(server.id));

  // Guests cannot open server detail pages or navigation pages; they only get allowed actions.
  const serverHits: Scored<SearchItem>[] = [];
  if (role !== 'guest') {
    for (let index = 0; index < visibleServers.length; index += 1) {
      const server = visibleServers[index];
      if (server === undefined) continue;
      const score = scoreServer(server, joined, tokens);
      if (score === null) continue;
      serverHits.push({
        score,
        order: index,
        item: {
          kind: 'server',
          group: 'servers',
          key: `server:${server.id}`,
          serverId: server.id,
          label: server.name,
          detail: server.gameName,
          to: serverPath(server.id),
        },
      });
    }
  }

  const actionHits: Scored<SearchItem>[] = [];
  let actionOrder = 0;
  for (const server of visibleServers) {
    for (const action of SERVER_ACTION_ORDER) {
      if (!canRunServerAction(action, server, role)) continue;
      const actionLabel = labels.serverActions[action];
      const match = scoreServerAction(action, actionLabel, server, joined, tokens);
      if (match === null) continue;
      actionHits.push({
        score: match.score,
        order: actionOrder++,
        item: {
          kind: 'server-action',
          group: 'actions',
          key: `action:${action}:${server.id}`,
          action,
          serverId: server.id,
          serverName: server.name,
          label: labels.forServer(actionLabel, server.name),
          detail: '',
          explicitTarget: match.explicitTarget,
        },
      });
    }
  }

  const generalActions: ReadonlyArray<{ action: GeneralActionKind; label: string }> = [
    { action: 'new-server', label: labels.generalActions.newServer },
    { action: 'import-world', label: labels.generalActions.importWorld },
    { action: 'toggle-theme', label: theme === 'dark' ? labels.generalActions.themeToLight : labels.generalActions.themeToDark },
  ];
  for (const entry of generalActions) {
    if (!canRunGeneralAction(entry.action, role)) continue;
    const score = scoreGeneralAction(entry.action, entry.label, joined, tokens);
    if (score === null) continue;
    actionHits.push({
      score,
      order: actionOrder++,
      item: {
        kind: 'general-action',
        group: 'actions',
        key: `general:${entry.action}`,
        action: entry.action,
        label: entry.label,
        detail: '',
      },
    });
  }

  const pageHits: Scored<SearchItem>[] = [];
  if (role !== 'guest') {
    for (let index = 0; index < input.pages.length; index += 1) {
      const page = input.pages[index];
      if (page === undefined) continue;
      const score = scorePage(page, joined, tokens);
      if (score === null) continue;
      pageHits.push({
        score,
        order: index,
        item: {
          kind: 'page',
          group: 'pages',
          key: `page:${page.key}`,
          label: page.label,
          detail: page.detail,
          to: page.to,
        },
      });
    }
  }

  const groups: SearchGroup[] = [];
  const servers = sortScored(serverHits, MAX_SERVERS);
  if (servers.length > 0) groups.push({ id: 'servers', label: labels.groups.servers, items: servers });
  const actions = sortScored(actionHits, MAX_ACTIONS);
  if (actions.length > 0) groups.push({ id: 'actions', label: labels.groups.actions, items: actions });
  const pages = sortScored(pageHits, MAX_PAGES);
  if (pages.length > 0) groups.push({ id: 'pages', label: labels.groups.pages, items: pages });

  return { groups, flat: groups.flatMap((group) => group.items) };
}
