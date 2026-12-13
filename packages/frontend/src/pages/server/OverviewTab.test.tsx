import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { FakeSocket } from '../../test/fakes';
import { baseRoutes, gamesFixture, json, mockApi, offline, serverFixture, systemFixture, type MockApi } from '../../test/mockApi';

const online = { ...offline, state: 'online', pid: 1, startedAt: Date.now() - 65 * 60_000, port: 25565, players: ['Alex', 'Steve'], rssBytes: 1024 * 1024 * 1024 };
const backups = {
  backups: [
    { id: 'b1', status: 'ok', kind: 'manual', createdAt: '2026-11-10T08:00:00.000Z', fileName: 'a.tar.gz', sizeBytes: 1, rawBytes: 1, includesConfig: false, levelName: 'world', worlds: ['world'], note: null, noteRef: null, error: null, errorRef: null, finishedAt: null, serverId: 'srv-1' },
  ],
  schedule: { mode: 'off', intervalHours: null, times: [], everyDays: 1, timeZone: 'UTC', keepLast: 7, includeConfig: false, nextRunAt: null },
  totalBytes: 1,
  freeBytes: null,
  running: false,
};

let api: MockApi;
beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
  window.history.replaceState(null, '', '/servers/srv-1');
});
afterEach(() => vi.unstubAllGlobals());

describe('the overview of a server', () => {
  it('opens first, with players, run time, memory, the last backup and the last console lines', async () => {
    api = mockApi({
      ...baseRoutes(serverFixture({ status: online })),
      'GET /api/servers/srv-1/console/history': () => ({ body: { lines: [{ seq: 1, time: 1, stream: 'stdout', text: '[Server] Alex joined the game' }] } }),
      'GET /api/servers/srv-1/backups': () => ({ body: backups }),
    });
    render(<App />);
    const region = await screen.findByRole('region', { name: 'Overview' });
    expect(within(screen.getByRole('navigation', { name: 'Server sections' })).getByRole('link', { name: 'Overview' })).toHaveAttribute('aria-current', 'page');
    expect(await within(region).findByText('[Server] Alex joined the game')).toBeInTheDocument();
    expect(within(region).getByText('Players').nextElementSibling).toHaveTextContent('2');
    expect(within(region).getByText('Running for').nextElementSibling).toHaveTextContent(/1 h/);
    expect(within(region).getByText('Memory').nextElementSibling).toHaveTextContent(/1(\.0)? GB of 2 GB heap/);
    expect(within(region).getByText('Memory').nextElementSibling).toHaveAttribute('title', expect.stringContaining('outside the heap'));
    expect(within(region).getByText('Last backup').nextElementSibling).not.toHaveTextContent('None yet');
    expect(within(region).getByRole('link', { name: 'Open console' })).toHaveAttribute('href', '/servers/srv-1/console');
    expect(within(region).getByRole('link', { name: /Add a mod/ })).toHaveAttribute('href', '/servers/srv-1/mods');
  });

  it('warns when the newest backup failed, until a later one succeeds', async () => {
    const failed = { ...backups.backups[0], id: 'b2', status: 'failed', kind: 'auto', createdAt: '2026-11-11T08:00:00.000Z', error: 'The world kept changing.', errorRef: { key: 'BACKUP_WORLD_BUSY', params: {} } };
    mockApi({ ...baseRoutes(serverFixture()), 'GET /api/servers/srv-1/backups': () => ({ body: { ...backups, backups: [backups.backups[0], failed] } }) });
    render(<App />);
    const alert = (await screen.findByText(/The last backup failed/)).closest('[role="alert"]') as HTMLElement;
    expect(alert).toHaveTextContent(/The game kept writing its save files/);
    expect(within(alert).getByRole('link', { name: 'Open backups' })).toHaveAttribute('href', '/servers/srv-1/backups');
  });

  it('shows no warning when an older backup failed and a newer one is fine', async () => {
    const failed = { ...backups.backups[0], id: 'b0', status: 'failed', createdAt: '2026-11-01T08:00:00.000Z', error: 'x', errorRef: null };
    mockApi({ ...baseRoutes(serverFixture()), 'GET /api/servers/srv-1/backups': () => ({ body: { ...backups, backups: [failed, backups.backups[0]] } }) });
    render(<App />);
    const region = await screen.findByRole('region', { name: 'Overview' });
    await waitFor(() => expect(within(region).getByText('Last backup').nextElementSibling).not.toHaveTextContent('None yet'));
    expect(screen.queryByText(/The last backup failed/)).not.toBeInTheDocument();
  });

  it('keeps one main button and puts restart and force stop into the "…" menu', async () => {
    api = mockApi({ ...baseRoutes(serverFixture({ status: online })), 'POST /api/servers/srv-1/restart': () => ({ body: { status: online, warnings: [] } }) });
    const user = userEvent.setup();
    render(<App />);
    const header = (await screen.findByRole('heading', { name: 'Survival', level: 1 })).closest('header') as HTMLElement;
    expect(within(header).getByRole('button', { name: 'Stop' })).toBeInTheDocument();
    expect(within(header).queryByRole('button', { name: 'Restart' })).not.toBeInTheDocument();
    await user.click(within(header).getByRole('button', { name: 'More actions' }));
    // the list is rendered at the end of the document, not inside the header
    const menu = screen.getByRole('menu', { name: 'More actions' });
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Restart', 'Clone server', 'Force stop']);
    await user.click(within(menu).getByRole('menuitem', { name: 'Restart' }));
    await waitFor(() => expect(api.callsTo('POST /api/servers/srv-1/restart')).toHaveLength(1));
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('shows just the used memory (or a dash when stopped) for non-Java games without a cgroup limit, and uses cgroup limits when available', async () => {
    const valheimRunning = serverFixture({ id: 'srv-1', name: 'Midgard', game: 'valheim', maxRamMb: 4096, memoryLimitMb: null, status: { ...online, rssBytes: 1.5 * 1024 ** 3 } });
    mockApi({
      ...baseRoutes(valheimRunning, systemFixture({ resourceLimits: { available: true, reason: null } })),
      'GET /api/servers/srv-1/console/history': () => ({ body: { lines: [] } }),
      'GET /api/servers/srv-1/backups': () => ({ body: backups }),
    });
    const { unmount } = render(<App />);
    const region = await screen.findByRole('region', { name: 'Overview' });
    expect(within(region).getByText('Memory').nextElementSibling).toHaveTextContent('1.5 GB');
    expect(within(region).getByText('Memory').nextElementSibling).not.toHaveTextContent('of');
    unmount();

    const valheimStopped = serverFixture({ id: 'srv-1', name: 'Midgard', game: 'valheim', maxRamMb: 4096, memoryLimitMb: 3072, status: offline });
    mockApi({
      ...baseRoutes(valheimStopped, systemFixture({ resourceLimits: { available: false, reason: 'platform' } })),
      'GET /api/servers/srv-1/console/history': () => ({ body: { lines: [] } }),
      'GET /api/servers/srv-1/backups': () => ({ body: backups }),
    });
    const second = render(<App />);
    const region2 = await screen.findByRole('region', { name: 'Overview' });
    expect(within(region2).getByText('Memory').nextElementSibling).toHaveTextContent('–');
    second.unmount();

    // with cgroup limits available, memoryLimitMb becomes the denominator
    mockApi({
      ...baseRoutes(
        serverFixture({ id: 'srv-1', name: 'Midgard', game: 'valheim', maxRamMb: 4096, memoryLimitMb: 3072, status: { ...online, rssBytes: 1.5 * 1024 ** 3 } }),
        systemFixture({ resourceLimits: { available: true, reason: null } }),
      ),
      'GET /api/servers/srv-1/console/history': () => ({ body: { lines: [] } }),
      'GET /api/servers/srv-1/backups': () => ({ body: backups }),
    });
    render(<App />);
    const region3 = await screen.findByRole('region', { name: 'Overview' });
    expect(await within(region3).findByText('1.5 GB of 3 GB limit')).toBeInTheDocument();
  });

  it('shows the preferred joinHost with a copy button in the server header', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const prev = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    try {
      mockApi({
        ...baseRoutes(serverFixture({ status: online })),
        'GET /api/health': () => ({ body: { status: 'ok', database: 'ok', lanUrls: ['http://192.168.1.5:3000'], joinHost: 'play.example.com' } }),
        'GET /api/servers/srv-1/console/history': () => ({ body: { lines: [] } }),
        'GET /api/servers/srv-1/backups': () => ({ body: backups }),
      });
      const user = userEvent.setup();
      // userEvent.setup() puts its own clipboard in place
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
      render(<App />);
      const header = (await screen.findByRole('heading', { name: 'Survival', level: 1 })).closest('header') as HTMLElement;
      expect(await within(header).findByText('Join play.example.com:25565')).toBeInTheDocument();
      await user.click(within(header).getByRole('button', { name: 'Copy address play.example.com:25565' }));
      expect(writeText).toHaveBeenCalledWith('play.example.com:25565');
    } finally {
      if (prev === undefined) delete (navigator as { clipboard?: unknown }).clipboard;
      else Object.defineProperty(navigator, 'clipboard', prev);
    }
  });

  it('shows just the used memory while the game list has not loaded yet', async () => {
    mockApi({
      ...baseRoutes(serverFixture({ status: online })),
      'GET /api/servers/srv-1/console/history': () => ({ body: { lines: [] } }),
      'GET /api/servers/srv-1/backups': () => ({ body: backups }),
    });
    const baseFetch = globalThis.fetch;
    let resolveGames: ((response: Response) => void) | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET' && String(input).split('?')[0] === '/api/games') {
          return new Promise<Response>((resolve) => {
            resolveGames = resolve;
          });
        }
        return baseFetch(input, init);
      }),
    );
    render(<App />);
    const region = await screen.findByRole('region', { name: 'Overview' });
    expect(within(region).getByText('Memory').nextElementSibling).toHaveTextContent(/^1 GB$/);
    expect(resolveGames).toBeDefined();
    await act(async () => {
      resolveGames?.(json(200, gamesFixture()));
    });
    expect(await within(region).findByText(/1(\.0)? GB of 2 GB heap/)).toBeInTheDocument();
  });
});
