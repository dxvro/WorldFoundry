import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import type { RuntimeStatus, ServerView } from '../lib/types';
import { FakeSocket } from '../test/fakes';
import { baseRoutes, json, mockApi, serverFixture, type MockApi } from '../test/mockApi';

const base = serverFixture() as unknown as ServerView;
const status = (change: Partial<RuntimeStatus>): RuntimeStatus => ({ ...base.status, ...change });
const servers = [
  serverFixture({ id: 'a', name: 'Alpha', status: status({ state: 'online', players: ['Ann', 'Bob'] }) }),
  serverFixture({ id: 'b', name: 'Beta', game: 'valheim', gameSettings: '{}', status: status({ state: 'online', playerCount: 0 }) }),
  serverFixture({ id: 'c', name: 'Gamma', game: 'valheim', gameSettings: '{}' }),
];
const KEY = 'worldfoundry.overview';

function setup(list = servers): MockApi {
  return mockApi({ ...baseRoutes(list[0] ?? serverFixture()), 'GET /api/servers': () => ({ body: { servers: list } }) });
}
const names = (): string[] => screen.queryAllByTestId('server-card').map((card) => /Alpha|Beta|Gamma/.exec(card.textContent)?.[0] ?? '');

beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});
afterEach(() => vi.unstubAllGlobals());

describe('filters of the overview', () => {
  it('filters by game and remembers the choices', async () => {
    setup();
    const user = userEvent.setup();
    const first = render(<App />);
    const games = within(await screen.findByRole('group', { name: 'Filter by game' }));
    expect(games.getAllByRole('button').map((button) => button.textContent)).toEqual(['All games3', expect.stringMatching(/^Minecraft.*1$/), expect.stringMatching(/^Valheim.*2$/)]);
    await user.click(games.getByRole('button', { name: /^Valheim/ }));
    await user.click(screen.getByRole('button', { name: /^Running/ }));
    await user.selectOptions(screen.getByLabelText('Sort by'), 'name');
    expect(names()).toEqual(['Beta']);
    first.unmount();

    render(<App />);
    await waitFor(() => expect(names()).toEqual(['Beta']));
    expect(screen.getByLabelText('Sort by')).toHaveValue('name');
  });

  it('ignores a stored game without servers and damaged values', async () => {
    window.localStorage.setItem(KEY, JSON.stringify({ game: 'ark', sort: 'nonsense' }));
    setup();
    render(<App />);
    await waitFor(() => expect(names()).toHaveLength(3));
    expect(screen.getByLabelText('Sort by')).toHaveValue('game');
  });

  it('offers to show everything again when nothing matches', async () => {
    window.localStorage.setItem(KEY, JSON.stringify({ game: 'minecraft', filter: 'stopped' }));
    setup();
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByText('No server matches this filter.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show all servers' }));
    expect(names()).toHaveLength(3);
  });
});

describe('server cards', () => {
  it('leave the whole line to the name and put the state below it', async () => {
    const name = 'The Long Winter Expedition Season 4';
    setup([serverFixture({ id: 'a', name, installState: 'pending' })]);
    render(<App />);
    const card = await screen.findByTestId('server-card');
    const title = within(card).getByTestId('server-card-name');
    expect(title).toHaveTextContent(name);
    expect(title).toHaveAttribute('title', name);
    const state = within(card).getByTestId('server-card-status');
    expect(within(state).getByText('Waiting for installation')).toBeInTheDocument();
    // not beside the name, where the chip would take its room
    const link = title.closest('a') as HTMLElement;
    expect(link.parentElement).toBe(card);
    expect(state.previousElementSibling).toBe(link);
  });
});

describe('stopping all servers', () => {
  it('lists the running servers with their players, also the hidden ones, and stops exactly those', async () => {
    window.localStorage.setItem(KEY, JSON.stringify({ game: 'valheim' }));
    const api = setup();
    api.set('POST /api/servers/a/stop', () => ({ body: { status: status({ state: 'offline' }) } }));
    api.set('POST /api/servers/b/stop', () => ({ body: { status: status({ state: 'offline' }) } }));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Stop all running' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Stop 2 running servers?' }));
    expect(dialog.getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Alpha2 players online', 'Betano players known']);
    expect(dialog.getByText(/filter hides/)).toBeInTheDocument();
    expect(api.calls.some((call) => call.method === 'POST')).toBe(false);
    await user.click(dialog.getByRole('button', { name: 'Stop all' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.calls.filter((call) => call.url.endsWith('/stop')).map((call) => call.url)).toEqual(['/api/servers/a/stop', '/api/servers/b/stop']);
  });

  it('names the servers that could not be stopped and forgives those that stopped meanwhile', async () => {
    const api = setup();
    api.set('POST /api/servers/a/stop', () => ({ status: 409, body: { error: { code: 'SERVER_NOT_RUNNING', message: 'The server is not running.' } } }));
    api.set('POST /api/servers/b/stop', () => ({ status: 500, body: { error: { code: 'SOMETHING', message: 'Broken pipe' } } }));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Stop all running' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Stop all' }));
    const failures = (await screen.findByText('Some servers could not be stopped')).parentElement as HTMLElement;
    expect(failures).toHaveTextContent('Beta: Broken pipe');
    expect(failures).not.toHaveTextContent('Alpha');
  });

  it('is not offered when nothing runs', async () => {
    setup([servers[2] as ReturnType<typeof serverFixture>]);
    render(<App />);
    await waitFor(() => expect(names()).toEqual(['Gamma']));
    expect(screen.queryByRole('button', { name: 'Stop all running' })).toBeNull();
    // one game: nothing to choose from
    expect(screen.queryByRole('group', { name: 'Filter by game' })).toBeNull();
  });
});

describe('the light of a card after a click', () => {
  const led = (): string => ['led-run', 'led-boot', 'text-idle', 'text-bad'].find((name) => screen.getByTestId('server-card').querySelector('.led')?.classList.contains(name)) ?? '';
  const event = (state: RuntimeStatus['state']): void => act(() => FakeSocket.last.receive({ type: 'server.status', serverId: 'a', status: status({ state }) }));

  // the answer to the request comes when the test says so
  async function clicked(name: string, state: RuntimeStatus['state'], socket = true): Promise<(code: number, body: unknown) => Promise<void>> {
    setup([serverFixture({ id: 'a', name: 'Alpha', status: status({ state }) })]);
    const mocked = globalThis.fetch;
    let answer!: (response: Response) => void;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === 'POST'
        ? new Promise<Response>((resolve) => {
            answer = resolve;
          })
        : mocked(input, init),
    );
    render(<App />);
    const card = await screen.findByTestId('server-card');
    if (socket) {
      act(() => {
        FakeSocket.last.open();
        FakeSocket.last.receive({ type: 'snapshot', serverTime: 1, servers: [{ serverId: 'a', status: status({ state }) }] });
      });
    }
    fireEvent.click(within(card).getByRole('button', { name }));
    await waitFor(() => expect(answer).toBeDefined());
    return (code, body) =>
      act(async () => {
        answer(json(code, body));
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
  }

  it.each([true, false])('is yellow at once and stays so with the answer, also when no event ever comes (socket: %s)', async (socket) => {
    const answer = await clicked('Start', 'offline', socket);
    expect(led()).toBe('led-boot');
    await answer(200, { status: status({ state: 'starting' }), warnings: [], warningRefs: [] });
    expect(led()).toBe('led-boot');
    expect(screen.getByTestId('server-card-status')).toHaveTextContent('Starting');
  });

  it('follows an event that comes after the answer', async () => {
    const answer = await clicked('Start', 'offline');
    await answer(200, { status: status({ state: 'starting' }), warnings: [], warningRefs: [] });
    event('online');
    expect(led()).toBe('led-run');
  });

  it('goes back when the request fails', async () => {
    const answer = await clicked('Start', 'offline');
    await answer(500, { error: { code: 'INTERNAL', message: 'It did not start.' } });
    expect(led()).toBe('text-idle');
  });

  it('does not let a late answer replace a newer event', async () => {
    const answer = await clicked('Start', 'offline');
    event('starting');
    event('online');
    await answer(200, { status: status({ state: 'starting' }), warnings: [], warningRefs: [] });
    expect(led()).toBe('led-run');
  });

  it('does not let a late answer replace a newer snapshot', async () => {
    const answer = await clicked('Start', 'offline');
    act(() => FakeSocket.last.receive({ type: 'snapshot', serverTime: 2, servers: [{ serverId: 'a', status: status({ state: 'online' }) }] }));
    await answer(200, { status: status({ state: 'starting' }), warnings: [], warningRefs: [] });
    expect(led()).toBe('led-run');
  });
});
