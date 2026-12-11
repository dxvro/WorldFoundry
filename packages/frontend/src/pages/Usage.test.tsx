import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { FakeSocket } from '../test/fakes';
import { baseRoutes, mockApi, serverFixture } from '../test/mockApi';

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
    // 1.9 of 2 GB: close to the limit
    expect(within(servers).getByText('High')).toBeInTheDocument();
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
      host: points.map((at, i) => point(at, { cpuAvg: 10 + i, cpuMax: range === 'day' ? 70 : 95, memoryBytes: 8 * GB })),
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

  it('says when nothing was recorded yet', async () => {
    mockApi({
      ...baseRoutes(serverFixture({ name: 'Survival', status: running })),
      'GET /api/system/usage': () => ({ body: usage }),
      'GET /api/system/usage/history': () => ({ body: { ...history('day'), host: [point(0)], servers: [] } }),
    });
    render(<App />);
    expect(await screen.findByText('Nothing recorded in this period yet.')).toBeInTheDocument();
  });
});
