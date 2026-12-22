import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { FakeSocket } from '../test/fakes';
import { baseRoutes, gamesFixture, json, mockApi, serverFixture, systemFixture } from '../test/mockApi';

const GB = 1024 ** 3;
const at = (i: number): number => Date.UTC(2026, 10, 27, 10, 0, i * 5);
const usage = {
  intervalMs: 5000,
  host: { cpuCount: 8, cpuModel: 'Test CPU 9000', loadAverage: [1.5, 1.2, 0.9], uptimeSeconds: 90_000, totalMemoryBytes: 16 * GB, disk: { totalBytes: 100 * GB, freeBytes: 10 * GB }, appMemoryBytes: 0.1 * GB },
  samples: [0, 1, 2].map((i) => ({ at: at(i), cpuPercent: i === 0 ? null : 20 + i, memoryUsedBytes: 8 * GB })),
  servers: [{ serverId: 'srv-1', samples: [0, 1, 2].map((i) => ({ at: at(i), cpuPercent: 10, rssBytes: 1.9 * GB })) }],
};
const running = { state: 'online', pid: 4, startedAt: at(0), exitCode: null, message: null, messageRef: null, players: [], port: 25565, cpuPercent: 10, rssBytes: 1.9 * GB };

beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
  window.history.replaceState(null, '', '/usage');
});
afterEach(() => vi.unstubAllGlobals());

describe('usage page', () => {
  it('shows the machine, the share of the game servers and every server with its history', async () => {
    mockApi({
      ...baseRoutes(serverFixture({ name: 'Survival', maxRamMb: 2048, status: running })),
      'GET /api/system/usage': () => ({ body: usage }),
    });
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Hardware usage' })).toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: /main/i });
    expect(within(nav).getByRole('link', { name: 'Usage' })).toHaveAttribute('aria-current', 'page');

    const cpu = screen.getByRole('region', { name: 'CPU' });
    expect(within(cpu).getByText('22 %')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Memory' })).getByText('8 GB of 16 GB in use')).toBeInTheDocument();
    // 90 % of the disk is full
    const disk = screen.getByRole('region', { name: 'Disk (data folder)' });
    expect(within(disk).getByText('High')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'System' })).getByText('1.5 / 1.2 / 0.9')).toBeInTheDocument();

    expect(screen.getByRole('img', { name: /Game servers: 1.9 GB, Everything else: 6.1 GB, Free: 8 GB/ })).toBeInTheDocument();
    const servers = screen.getByRole('list', { name: 'Servers' });
    expect(within(servers).getByRole('link', { name: 'Survival' })).toBeInTheDocument();
    // 1.9 of 2 GB: close to the heap setting; label does not claim a hard process ceiling
    expect(within(servers).getByText('High')).toBeInTheDocument();
    const heapLabel = within(servers).getByText('of 2 GB heap');
    expect(heapLabel).toHaveAttribute('title', expect.stringContaining('outside the heap'));
    expect(within(servers).queryByText(/max\./)).not.toBeInTheDocument();
    const chart = within(servers).getByRole('img', { name: /Memory of Survival, last minutes: 1.9 GB/ });

    // hovering shows the value and the time of the reading
    const box = chart.parentElement as HTMLElement;
    vi.spyOn(box, 'getBoundingClientRect').mockReturnValue({ left: 0, width: 200, top: 0, height: 64, right: 200, bottom: 64, x: 0, y: 0, toJSON: () => ({}) });
    fireEvent.pointerMove(box, { clientX: 0 });
    expect(within(box).getByRole('status')).toHaveTextContent('1.9 GB');
  });

  it('measures a game without a memory setting against the machine, not against a limit', async () => {
    const valheim = serverFixture({ id: 'srv-2', name: 'Midgard', game: 'valheim', loader: 'vanilla', mcVersion: '', maxRamMb: 4096, gameSettings: '{}', status: { ...running, rssBytes: 3.9 * GB } });
    mockApi({
      ...baseRoutes(valheim),
      'GET /api/system/usage': () => ({ body: { ...usage, servers: [{ serverId: 'srv-2', samples: [0, 1].map((i) => ({ at: at(i), cpuPercent: 5, rssBytes: 3.9 * GB })) }] } }),
    });
    render(<App />);
    const servers = await screen.findByRole('list', { name: 'Servers' });
    // 3.9 GB is close to the 4 GB stored for Valheim, but that is no limit: no "High", no "max."
    expect(within(servers).getByText('24.4 % of the machine')).toBeInTheDocument();
    expect(within(servers).queryByText('High')).not.toBeInTheDocument();
    expect(within(servers).queryByText(/max\./)).not.toBeInTheDocument();
    expect(within(servers).getByText(/takes what it needs/)).toBeInTheDocument();
  });

  it('uses cgroup memory and CPU limits when available, and picks the smaller denominator for Java servers', async () => {
    const valheim = serverFixture({
      id: 'srv-v',
      name: 'Midgard',
      game: 'valheim',
      loader: 'vanilla',
      mcVersion: '',
      maxRamMb: 4096,
      memoryLimitMb: 3072,
      cpuLimitPercent: 200,
      gameSettings: '{}',
      status: { ...running, cpuPercent: 12, rssBytes: 2.8 * GB },
    });
    const mc = serverFixture({
      id: 'srv-m',
      name: 'Survival',
      game: 'minecraft',
      maxRamMb: 4096,
      memoryLimitMb: 2048,
      cpuLimitPercent: 150,
      status: { ...running, cpuPercent: 8, rssBytes: 1 * GB },
    });
    mockApi({
      ...baseRoutes(valheim, systemFixture({ resourceLimits: { available: true, reason: null } })),
      'GET /api/servers': () => ({ body: { servers: [valheim, mc] } }),
      'GET /api/system/usage': () => ({
        body: {
          ...usage,
          servers: [
            { serverId: 'srv-v', samples: [0, 1].map((i) => ({ at: at(i), cpuPercent: 12, rssBytes: 2.8 * GB })) },
            { serverId: 'srv-m', samples: [0, 1].map((i) => ({ at: at(i), cpuPercent: 8, rssBytes: 1 * GB })) },
          ],
        },
      }),
    });
    render(<App />);
    const servers = await screen.findByRole('list', { name: 'Servers' });
    const valheimRow = (await within(servers).findByText('of 3 GB limit')).closest('li') as HTMLElement;
    expect(within(valheimRow).getByText('High')).toBeInTheDocument();
    expect(within(valheimRow).getByText('limit 200 %')).toHaveAttribute('title', expect.stringContaining('100 % = 1 core'));
    expect(within(valheimRow).queryByText(/takes what it needs/)).not.toBeInTheDocument();

    const mcRow = within(servers).getByRole('link', { name: 'Survival' }).closest('li') as HTMLElement;
    expect(within(mcRow).getByText('of 2 GB limit')).toBeInTheDocument();
    expect(within(mcRow).getByText('limit 150 %')).toBeInTheDocument();
  });

  it('ignores cgroup limits when the host does not support them', async () => {
    const valheim = serverFixture({
      id: 'srv-v',
      name: 'Midgard',
      game: 'valheim',
      loader: 'vanilla',
      mcVersion: '',
      maxRamMb: 4096,
      memoryLimitMb: 3072,
      cpuLimitPercent: 200,
      gameSettings: '{}',
      status: { ...running, cpuPercent: 12, rssBytes: 2.8 * GB },
    });
    mockApi({
      ...baseRoutes(valheim, systemFixture({ resourceLimits: { available: false, reason: 'platform' } })),
      'GET /api/system/usage': () => ({ body: { ...usage, servers: [{ serverId: 'srv-v', samples: [0, 1].map((i) => ({ at: at(i), cpuPercent: 12, rssBytes: 2.8 * GB })) }] } }),
    });
    render(<App />);
    const servers = await screen.findByRole('list', { name: 'Servers' });
    expect(within(servers).getByText('17.5 % of the machine')).toBeInTheDocument();
    expect(within(servers).queryByText(/limit 200/)).not.toBeInTheDocument();
    expect(within(servers).queryByText(/of 3 GB limit/)).not.toBeInTheDocument();
  });

  it('shows just the used memory while the game list has not loaded yet', async () => {
    mockApi({
      ...baseRoutes(serverFixture({ name: 'Survival', maxRamMb: 2048, status: running })),
      'GET /api/system/usage': () => ({ body: usage }),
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
    const servers = await screen.findByRole('list', { name: 'Servers' });
    expect(within(servers).getByText('1.9 GB')).toBeInTheDocument();
    expect(within(servers).queryByText(/of 2 GB heap/)).not.toBeInTheDocument();
    expect(within(servers).queryByText(/of the machine/)).not.toBeInTheDocument();
    expect(within(servers).queryByText(/takes what it needs/)).not.toBeInTheDocument();
    expect(resolveGames).toBeDefined();
    await act(async () => {
      resolveGames?.(json(200, gamesFixture()));
    });
    expect(await within(servers).findByText('of 2 GB heap')).toBeInTheDocument();
  });
});

describe('usage history', () => {
  const MINUTE = 60_000;
  const point = (at: number, values: Partial<{ cpuAvg: number; cpuMax: number; memoryBytes: number; players: number }> = {}) => ({ at, cpuAvg: null, cpuMax: null, memoryBytes: null, players: null, ...values });
  const history = (range: string) => {
    const bucketMs = range === 'day' ? 5 * MINUTE : range === 'week' ? 60 * MINUTE : 360 * MINUTE;
    const to = Date.UTC(2026, 10, 27, 10, 0);
    const points = [0, 1, 2].map((i) => to - (2 - i) * bucketMs);
    return {
      range,
      bucketMs,
      from: points[0],
      to,
      // the disk is measured from the second point on
      host: points.map((at, i) => ({ ...point(at, { cpuAvg: 10 + i, cpuMax: range === 'day' ? 70 : 95, memoryBytes: 8 * GB }), diskFreeBytes: i === 0 ? null : (50 - 10 * i) * GB, diskTotalBytes: i === 0 ? null : 100 * GB })),
      diskFullInDays: null as number | null,
      servers: [{ serverId: 'srv-1', points: points.map((at, i) => point(at, { cpuAvg: 5, cpuMax: 9, memoryBytes: 1.5 * GB, players: i })) }],
    };
  };

  it('shows the stored days with peaks and players, and switches the period', async () => {
    const api = mockApi({
      ...baseRoutes(serverFixture({ name: 'Survival', maxRamMb: 2048, status: running })),
      'GET /api/system/usage': () => ({ body: usage }),
      'GET /api/system/usage/history': (call) => ({ body: history(new URL(call.url, 'http://x').searchParams.get('range') ?? 'day') }),
    });
    render(<App />);
    const section = (await screen.findByRole('heading', { name: 'History' })).closest('section') as HTMLElement;
    expect(await within(section).findByText('peak 70 %')).toBeInTheDocument();
    expect(within(section).getByText('at most 2 players at once')).toBeInTheDocument();
    expect(within(section).getByRole('img', { name: /Players of Survival, 24 hours/ })).toBeInTheDocument();
    expect(within(section).getByRole('button', { name: '24 hours' })).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(within(section).getByRole('button', { name: '7 days' }));
    expect(await within(section).findByText('peak 95 %')).toBeInTheDocument();
    expect(api.callsTo('GET /api/system/usage/history').map((call) => new URL(call.url, 'http://x').searchParams.get('range'))).toEqual(['day', 'week']);
  });

  it('shows the used space of the disk, and no estimate when there is none', async () => {
    mockApi({
      ...baseRoutes(serverFixture({ name: 'Survival', status: running })),
      'GET /api/system/usage': () => ({ body: usage }),
      'GET /api/system/usage/history': () => ({ body: history('day') }),
    });
    render(<App />);
    const section = (await screen.findByRole('heading', { name: 'History' })).closest('section') as HTMLElement;
    // 100 GB with 30 GB free at the end
    expect(await within(section).findByRole('img', { name: 'Disk (data folder) of This machine, 24 hours: 70 GB' })).toBeInTheDocument();
    expect(within(section).getByText('30 GB free of 100 GB')).toBeInTheDocument();
    expect(within(section).queryByText(/At this rate/)).not.toBeInTheDocument();
  });

  it.each([
    [12, 'At this rate the disk is full in about 12 days.'],
    [1, 'At this rate the disk is full in about 1 day.'],
  ])('says when the disk is full in %i days', async (days, text) => {
    mockApi({
      ...baseRoutes(serverFixture({ name: 'Survival', status: running })),
      'GET /api/system/usage': () => ({ body: usage }),
      'GET /api/system/usage/history': () => ({ body: { ...history('day'), diskFullInDays: days } }),
    });
    render(<App />);
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it('leaves the disk out where it was never measured', async () => {
    const day = history('day');
    mockApi({
      ...baseRoutes(serverFixture({ name: 'Survival', status: running })),
      'GET /api/system/usage': () => ({ body: usage }),
      'GET /api/system/usage/history': () => ({ body: { ...day, host: day.host.map((entry) => ({ ...entry, diskFreeBytes: null, diskTotalBytes: null })) } }),
    });
    render(<App />);
    const section = (await screen.findByRole('heading', { name: 'History' })).closest('section') as HTMLElement;
    expect(await within(section).findByRole('img', { name: /CPU of This machine/ })).toBeInTheDocument();
    expect(within(section).queryByRole('img', { name: /Disk/ })).not.toBeInTheDocument();
  });

  it('shows the disk also when nothing else was measured', async () => {
    mockApi({
      ...baseRoutes(serverFixture({ name: 'Survival', status: running })),
      'GET /api/system/usage': () => ({ body: usage }),
      // more free than there is: never drawn below zero
      'GET /api/system/usage/history': () => ({ body: { ...history('day'), host: [{ ...point(0), diskFreeBytes: 101 * GB, diskTotalBytes: 100 * GB }], servers: [] } }),
    });
    render(<App />);
    expect(await screen.findByRole('img', { name: 'Disk (data folder) of This machine, 24 hours: 0 B' })).toBeInTheDocument();
  });

  it('says when nothing was recorded yet', async () => {
    mockApi({
      ...baseRoutes(serverFixture({ name: 'Survival', status: running })),
      'GET /api/system/usage': () => ({ body: usage }),
      'GET /api/system/usage/history': () => ({ body: { ...history('day'), host: [{ ...point(0), diskFreeBytes: null, diskTotalBytes: null }], servers: [] } }),
    });
    render(<App />);
    expect(await screen.findByText('Nothing recorded in this period yet.')).toBeInTheDocument();
  });
});

describe('usage storage', () => {
  it('orders servers largest first then by name, shows sizes, disk share, High badge and bar label', async () => {
    const alpha = serverFixture({ id: 'srv-a', name: 'Alpha', game: 'minecraft' });
    const zeta = serverFixture({ id: 'srv-z', name: 'Zeta', game: 'zomboid', loader: 'vanilla', mcVersion: '' });
    const beta = serverFixture({ id: 'srv-b', name: 'Beta', game: 'minecraft' });
    const gamma = serverFixture({ id: 'srv-g', name: 'Gamma', game: 'minecraft' });
    mockApi({
      ...baseRoutes(alpha),
      'GET /api/servers': () => ({ body: { servers: [alpha, zeta, beta, gamma] } }),
      'GET /api/system/usage': () => ({ body: { ...usage, servers: [] } }),
      'GET /api/system/storage': () => ({
        body: {
          measuredAt: at(0),
          disk: { totalBytes: 100 * GB, freeBytes: 10 * GB },
          backupsOnSameDisk: true,
          servers: [
            { serverId: 'srv-a', filesBytes: 2 * GB, backupsBytes: 1 * GB },
            { serverId: 'srv-z', filesBytes: 10 * GB, backupsBytes: 5 * GB },
            { serverId: 'srv-b', filesBytes: 3 * GB, backupsBytes: 0 },
          ],
        },
      }),
    });
    render(<App />);
    const section = (await screen.findByRole('heading', { name: 'Storage' })).closest('section') as HTMLElement;
    expect(await within(section).findByText('90 GB of 100 GB in use')).toBeInTheDocument();
    expect(within(section).getByText('90 %')).toBeInTheDocument();
    expect(within(section).getByText('High')).toBeInTheDocument();
    expect(within(section).getByRole('img', { name: 'Server files: 15 GB, Backups: 6 GB, Everything else: 69 GB, Free: 10 GB' })).toBeInTheDocument();

    const list = within(section).getByRole('list', { name: 'Storage per server' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((item) => within(item).getByRole('link').textContent)).toEqual(['Zeta', 'Alpha', 'Beta', 'Gamma']);

    const zetaRow = items[0] as HTMLElement;
    expect(await within(zetaRow).findByText('Project Zomboid')).toBeInTheDocument();
    expect(within(zetaRow).getByText('15 GB')).toBeInTheDocument();
    expect(within(zetaRow).getByText('files 10 GB · backups 5 GB')).toBeInTheDocument();
    expect(within(zetaRow).getByText('15 % of the disk')).toBeInTheDocument();
    expect(within(zetaRow).getByRole('meter', { name: 'Storage of Zeta' })).toHaveAttribute('aria-valuenow', String(15 * GB));

    const gammaRow = items[3] as HTMLElement;
    expect(within(gammaRow).getByText('–')).toBeInTheDocument();
    expect(within(gammaRow).queryByRole('meter')).not.toBeInTheDocument();
  });

  it('marks an unreadable server folder without hiding backup size', async () => {
    mockApi({
      ...baseRoutes(serverFixture({ id: 'srv-1', name: 'Survival' })),
      'GET /api/system/usage': () => ({ body: usage }),
      'GET /api/system/storage': () => ({
        body: {
          measuredAt: at(0),
          disk: { totalBytes: 100 * GB, freeBytes: 50 * GB },
          backupsOnSameDisk: true,
          servers: [{ serverId: 'srv-1', filesBytes: null, backupsBytes: 2 * GB }],
        },
      }),
    });
    render(<App />);
    const list = await screen.findByRole('list', { name: 'Storage per server' });
    expect(within(list).getByText('files – · backups 2 GB')).toBeInTheDocument();
    expect(within(list).getByText('The server folder could not be read.')).toBeInTheDocument();
    expect(within(list).queryByRole('meter')).not.toBeInTheDocument();
  });

  it('omits backups from the disk bar and shows a hint when backups are on another disk', async () => {
    mockApi({
      ...baseRoutes(serverFixture({ id: 'srv-1', name: 'Survival' })),
      'GET /api/system/usage': () => ({ body: usage }),
      'GET /api/system/storage': () => ({
        body: {
          measuredAt: at(0),
          disk: { totalBytes: 100 * GB, freeBytes: 50 * GB },
          backupsOnSameDisk: false,
          servers: [{ serverId: 'srv-1', filesBytes: 10 * GB, backupsBytes: 5 * GB }],
        },
      }),
    });
    render(<App />);
    const section = (await screen.findByRole('heading', { name: 'Storage' })).closest('section') as HTMLElement;
    expect(await within(section).findByRole('img', { name: 'Server files: 10 GB, Everything else: 40 GB, Free: 50 GB' })).toBeInTheDocument();
    expect(within(section).getByText(/another disk/i)).toBeInTheDocument();
    const list = within(section).getByRole('list', { name: 'Storage per server' });
    expect(within(list).getByText('15 GB')).toBeInTheDocument();
    expect(within(list).getByText('10 % of the disk')).toBeInTheDocument();
  });

  it('still shows the server list when the disk size is unknown', async () => {
    mockApi({
      ...baseRoutes(serverFixture({ id: 'srv-1', name: 'Survival' })),
      'GET /api/system/usage': () => ({ body: usage }),
      'GET /api/system/storage': () => ({
        body: {
          measuredAt: at(0),
          disk: null,
          backupsOnSameDisk: true,
          servers: [{ serverId: 'srv-1', filesBytes: 4 * GB, backupsBytes: 1 * GB }],
        },
      }),
    });
    render(<App />);
    const section = (await screen.findByRole('heading', { name: 'Storage' })).closest('section') as HTMLElement;
    expect(await within(section).findByText('The size of the disk is unknown on this system.')).toBeInTheDocument();
    const list = within(section).getByRole('list', { name: 'Storage per server' });
    expect(within(list).getByText('5 GB')).toBeInTheDocument();
    expect(within(list).getByText('files 4 GB · backups 1 GB')).toBeInTheDocument();
    expect(within(list).queryByRole('meter')).not.toBeInTheDocument();
  });

  it('keeps the rest of the page working when the storage request fails and allows retrying', async () => {
    let fail = true;
    mockApi({
      ...baseRoutes(serverFixture({ id: 'srv-1', name: 'Survival', status: running })),
      'GET /api/system/usage': () => ({ body: usage }),
      'GET /api/system/storage': () =>
        fail
          ? { status: 500, body: { error: { code: 'INTERNAL', message: 'disk scan failed' } } }
          : { body: { measuredAt: at(0), disk: { totalBytes: 100 * GB, freeBytes: 60 * GB }, backupsOnSameDisk: true, servers: [{ serverId: 'srv-1', filesBytes: 8 * GB, backupsBytes: 0 }] } },
    });
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Hardware usage' })).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'CPU' })).getByText('22 %')).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Servers' })).getByRole('link', { name: 'Survival' })).toBeInTheDocument();

    const section = screen.getByRole('heading', { name: 'Storage' }).closest('section') as HTMLElement;
    expect(await within(section).findByText('The storage usage could not be read')).toBeInTheDocument();

    fail = false;
    fireEvent.click(within(section).getByRole('button', { name: 'Try again' }));
    expect(await within(section).findByText('40 GB of 100 GB in use')).toBeInTheDocument();
  });
});
