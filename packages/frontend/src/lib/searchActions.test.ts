import { describe, expect, it } from 'vitest';
import {
  canRunGeneralAction,
  canRunServerAction,
  matchSearch,
  playerCountOf,
  type SearchLabels,
  type SearchPage,
  type SearchServer,
  type ServerActionKind,
} from './searchActions';
import type { InstallState, ServerState } from './types';

const labels: SearchLabels = {
  groups: { servers: 'Servers', actions: 'Actions', pages: 'Pages' },
  serverActions: {
    start: 'Start',
    stop: 'Stop',
    restart: 'Restart',
    backup: 'Back up now',
    console: 'Open console',
  },
  forServer: (action, server) => `${action}: ${server}`,
  generalActions: {
    newServer: 'New server',
    importWorld: 'Import a world',
    themeToLight: 'Switch to the light theme',
    themeToDark: 'Switch to the dark theme',
  },
};

const pages: SearchPage[] = [
  { key: 'overview', label: 'Overview', detail: '', to: '/' },
  { key: 'games', label: 'Games', detail: '', to: '/games' },
  { key: 'usage', label: 'Usage', detail: '', to: '/usage' },
  { key: 'system', label: 'System', detail: '', to: '/system' },
  { key: 'system-backups', label: 'Backups and notifications', detail: 'System', to: '/system/backups' },
];

const srv = (overrides: Partial<SearchServer> = {}): SearchServer => ({
  id: 'srv-1',
  name: 'Survival',
  game: 'minecraft',
  gameName: 'Minecraft: Java Edition',
  installState: 'installed',
  state: 'offline',
  ...overrides,
});

const search = (
  query: string,
  overrides: Partial<Parameters<typeof matchSearch>[0]> = {},
) =>
  matchSearch({
    query,
    servers: [
      srv({ id: 'srv-1', name: 'Survival', state: 'offline' }),
      srv({ id: 'srv-2', name: 'Creative', state: 'online' }),
      srv({ id: 'srv-3', name: 'Skyblock', state: 'crashed' }),
    ],
    pages,
    role: 'owner',
    allowedServers: null,
    theme: 'dark',
    labels,
    ...overrides,
  });

describe('matchSearch: matching and order', () => {
  it('returns nothing for an empty or whitespace query', () => {
    expect(search('')).toEqual({ groups: [], flat: [] });
    expect(search('   \t ')).toEqual({ groups: [], flat: [] });
  });

  it('lists the matching server first and its possible actions right below it', () => {
    const online = search('crea');
    expect(online.groups.map((group) => group.id)).toEqual(['servers', 'actions']);
    expect(online.groups[0]?.items.map((item) => item.label)).toEqual(['Creative']);
    expect(online.groups[1]?.items.map((item) => item.label)).toEqual([
      'Stop: Creative',
      'Restart: Creative',
      'Back up now: Creative',
      'Open console: Creative',
      'New server',
    ]);
    expect(online.flat[0]?.label).toBe('Creative');

    const offline = search('sur');
    expect(offline.groups.map((group) => group.id)).toEqual(['servers', 'actions']);
    expect(offline.groups[0]?.items.map((item) => item.label)).toEqual(['Survival']);
    expect(offline.groups[1]?.items.map((item) => item.label)).toEqual([
      'Start: Survival',
      'Back up now: Survival',
      'Open console: Survival',
    ]);
  });

  it('lists fitting servers for action queries and never confuses start with restart', () => {
    expect(search('start').flat.map((item) => item.label)).toEqual(['Start: Survival', 'Start: Skyblock']);
    expect(search('stop').flat.map((item) => item.label)).toEqual(['Stop: Creative']);
    expect(search('restart').flat.map((item) => item.label)).toEqual(['Restart: Creative']);
    expect(search('console').flat.map((item) => item.label)).toEqual([
      'Open console: Survival',
      'Open console: Creative',
      'Open console: Skyblock',
    ]);
  });

  it('matches both "backup" and "back up" and places Actions above Pages', () => {
    const byBackup = search('backup');
    expect(byBackup.groups.map((group) => group.id)).toEqual(['actions', 'pages']);
    expect(byBackup.groups[0]?.items.map((item) => item.label)).toEqual([
      'Back up now: Survival',
      'Back up now: Creative',
      'Back up now: Skyblock',
    ]);
    expect(byBackup.groups[1]?.items.map((item) => item.label)).toEqual(['Backups and notifications']);

    expect(search('back up').groups[0]?.items.map((item) => item.label)).toEqual([
      'Back up now: Survival',
      'Back up now: Creative',
      'Back up now: Skyblock',
    ]);
  });

  it('matches combined action and server queries in either word order', () => {
    expect(search('start sur').flat.map((item) => item.label)).toEqual(['Start: Survival']);
    expect(search('sur start').flat.map((item) => item.label)).toEqual(['Start: Survival']);
    expect(search('stop crea').flat.map((item) => item.label)).toEqual(['Stop: Creative']);
    expect(search('backup sky').flat.map((item) => item.label)).toEqual(['Back up now: Skyblock']);
    // Creative is online, so "start crea" must not offer Start
    expect(search('start crea').flat).toEqual([]);
  });

  it('ranks exact server matches above prefix matches', () => {
    const result = search('sur', {
      servers: [
        srv({ id: 'srv-1', name: 'Survival', state: 'offline' }),
        srv({ id: 'srv-2', name: 'Sur', state: 'offline' }),
      ],
    });
    expect(result.groups[0]?.items.map((item) => item.label)).toEqual(['Sur', 'Survival']);
    expect(result.groups[1]?.items[0]?.label).toBe('Start: Sur');
  });

  it('finds general actions and adapts the theme label to the active theme', () => {
    expect(search('new').flat.map((item) => item.label)).toEqual(['New server']);
    expect(search('import').flat.map((item) => item.label)).toEqual(['Import a world']);
    expect(search('theme', { theme: 'dark' }).flat.map((item) => item.label)).toEqual(['Switch to the light theme']);
    expect(search('dark', { theme: 'dark' }).flat.map((item) => item.label)).toEqual(['Switch to the light theme']);
    expect(search('theme', { theme: 'light' }).flat.map((item) => item.label)).toEqual(['Switch to the dark theme']);
    expect(search('light', { theme: 'light' }).flat.map((item) => item.label)).toEqual(['Switch to the dark theme']);
  });

  it('never offers destructive actions (delete, restore, kill)', () => {
    for (const word of ['delete', 'restore', 'kill', 'force stop', 'remove']) {
      expect(search(word).flat, word).toEqual([]);
    }
  });

  it('sets explicitTarget on server actions only when the query names both action and server', () => {
    const serverActions = (result: ReturnType<typeof search>) =>
      result.flat.filter((item): item is Extract<typeof item, { kind: 'server-action' }> => item.kind === 'server-action');

    // Action alone (even with a single matching server or shared prefix) is never explicitTarget
    expect(serverActions(search('stop')).map((item) => [item.label, item.explicitTarget])).toEqual([['Stop: Creative', false]]);
    expect(serverActions(search('start')).map((item) => [item.label, item.explicitTarget])).toEqual([
      ['Start: Survival', false],
      ['Start: Skyblock', false],
    ]);
    expect(
      serverActions(
        search('sto', {
          servers: [srv({ id: 'srv-1', name: 'Stoneblock', state: 'online' })],
          pages: [...pages, { key: 'storage', label: 'Storage', detail: '', to: '/storage' }],
        }),
      ).map((item) => [item.label, item.explicitTarget]),
    ).toEqual([
      ['Stop: Stoneblock', false],
      ['Restart: Stoneblock', false],
      ['Back up now: Stoneblock', false],
      ['Open console: Stoneblock', false],
    ]);
    expect(
      serverActions(
        search('back up', {
          servers: [srv({ id: 'srv-1', name: 'Backyard', state: 'offline' })],
        }),
      ).map((item) => [item.label, item.explicitTarget]),
    ).toEqual([['Back up now: Backyard', false]]);

    // Server name alone is never explicitTarget
    expect(serverActions(search('crea')).every((item) => !item.explicitTarget)).toBe(true);
    expect(
      serverActions(search('my sur', { servers: [srv({ id: 'srv-1', name: 'My Survival', state: 'online' })] })).every(
        (item) => !item.explicitTarget,
      ),
    ).toBe(true);

    // Action + server (in either order) marks explicitTarget
    expect(serverActions(search('stop crea')).map((item) => [item.label, item.explicitTarget])).toEqual([['Stop: Creative', true]]);
    expect(serverActions(search('crea stop')).map((item) => [item.label, item.explicitTarget])).toEqual([['Stop: Creative', true]]);
    expect(serverActions(search('sto crea')).map((item) => [item.label, item.explicitTarget])).toEqual([['Stop: Creative', true]]);
    expect(serverActions(search('back up sur')).map((item) => [item.label, item.explicitTarget])).toEqual([
      ['Back up now: Survival', true],
    ]);
    expect(
      serverActions(
        search('stop sto', {
          servers: [srv({ id: 'srv-1', name: 'Stoneblock', state: 'online' })],
        }),
      ).map((item) => [item.label, item.explicitTarget]),
    ).toEqual([['Stop: Stoneblock', true]]);
  });
});

describe('canRunServerAction: states', () => {
  const actions: readonly ServerActionKind[] = ['start', 'stop', 'restart', 'backup', 'console'];
  const allowedFor = (state: ServerState, installState: InstallState = 'installed', role: 'owner' | 'operator' | 'guest' = 'owner'): ServerActionKind[] =>
    actions.filter((action) => canRunServerAction(action, { installState, state }, role));

  it('matches every runtime state for owner and operator', () => {
    expect(allowedFor('offline')).toEqual(['start', 'backup', 'console']);
    expect(allowedFor('crashed')).toEqual(['start', 'backup', 'console']);
    expect(allowedFor('online')).toEqual(['stop', 'restart', 'backup', 'console']);
    expect(allowedFor('starting')).toEqual(['stop', 'restart', 'console']);
    expect(allowedFor('preparing')).toEqual(['stop', 'console']);
    expect(allowedFor('stopping')).toEqual(['console']);
  });

  it('offers no server actions while a server is not installed', () => {
    for (const installState of ['pending', 'installing', 'failed'] as const) {
      expect(allowedFor('offline', installState), installState).toEqual([]);
      expect(allowedFor('online', installState), installState).toEqual([]);
    }
  });

  it('limits guests to start, stop and restart (restart only when online)', () => {
    expect(allowedFor('offline', 'installed', 'guest')).toEqual(['start']);
    expect(allowedFor('crashed', 'installed', 'guest')).toEqual(['start']);
    expect(allowedFor('preparing', 'installed', 'guest')).toEqual(['stop']);
    expect(allowedFor('starting', 'installed', 'guest')).toEqual(['stop']);
    expect(allowedFor('online', 'installed', 'guest')).toEqual(['stop', 'restart']);
    expect(allowedFor('stopping', 'installed', 'guest')).toEqual([]);
  });
});

describe('matchSearch: rights', () => {
  it('hides owner-only general actions from operators and filters servers by scope', () => {
    expect(canRunGeneralAction('new-server', 'owner')).toBe(true);
    expect(canRunGeneralAction('import-world', 'owner')).toBe(true);
    expect(canRunGeneralAction('new-server', 'operator')).toBe(false);
    expect(canRunGeneralAction('import-world', 'operator')).toBe(false);
    expect(canRunGeneralAction('toggle-theme', 'operator')).toBe(true);

    expect(search('new', { role: 'operator' }).flat).toEqual([]);
    expect(search('import', { role: 'operator' }).flat).toEqual([]);
    expect(search('theme', { role: 'operator' }).flat.map((item) => item.label)).toEqual(['Switch to the light theme']);

    const scoped = search('start', { role: 'operator', allowedServers: ['srv-1'] });
    expect(scoped.flat.map((item) => item.label)).toEqual(['Start: Survival']);
    expect(search('sky', { role: 'operator', allowedServers: ['srv-1'] }).flat).toEqual([]);
  });

  it('shows guests only start, stop, restart on allowed servers and theme toggle', () => {
    expect(search('new', { role: 'guest' }).flat).toEqual([]);
    expect(search('import', { role: 'guest' }).flat).toEqual([]);
    expect(search('backup', { role: 'guest' }).flat).toEqual([]);
    expect(search('console', { role: 'guest' }).flat).toEqual([]);
    expect(search('system', { role: 'guest' }).flat).toEqual([]);

    const byName = search('crea', { role: 'guest' });
    expect(byName.groups.map((group) => group.id)).toEqual(['actions']);
    expect(byName.flat.map((item) => item.label)).toEqual(['Stop: Creative', 'Restart: Creative']);

    const scopedGuest = search('start', { role: 'guest', allowedServers: ['srv-3'] });
    expect(scopedGuest.flat.map((item) => item.label)).toEqual(['Start: Skyblock']);
    expect(search('theme', { role: 'guest' }).flat.map((item) => item.label)).toEqual(['Switch to the light theme']);
  });
});

describe('playerCountOf', () => {
  it('prefers named players and falls back to playerCount', () => {
    expect(playerCountOf({ players: ['Alex', 'Steve'], playerCount: 0 })).toBe(2);
    expect(playerCountOf({ players: [], playerCount: 3 })).toBe(3);
    expect(playerCountOf({ players: [], playerCount: null })).toBe(0);
    expect(playerCountOf({ players: [] })).toBe(0);
  });
});
