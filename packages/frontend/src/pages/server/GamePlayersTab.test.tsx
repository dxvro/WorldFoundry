import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { FakeSocket } from '../../test/fakes';
import { baseRoutes, json, mockApi, offline, serverFixture } from '../../test/mockApi';

const onlineStatus = { ...offline, state: 'online', pid: 4, startedAt: 1000, port: 16261, players: ['Alice'] };
const zomboidServer = serverFixture({
  id: 'srv-1',
  name: 'Kentucky',
  game: 'zomboid',
  loader: 'vanilla',
  mcVersion: '',
  loaderVersion: null,
  port: 16261,
  status: onlineStatus,
});

const playersBody = (online: string[]): Record<string, unknown> => ({
  online,
  count: online.length,
  actions: [{ id: 'kick', label: 'Kick', confirm: true }],
  running: true,
});

describe('GamePlayersTab', () => {
  beforeEach(() => {
    FakeSocket.reset();
    vi.stubGlobal('WebSocket', FakeSocket);
    window.history.replaceState(null, '', '/servers/srv-1/players');
  });

  afterEach(() => vi.unstubAllGlobals());

  it('keeps typed text and an open dialog when a player joins', async () => {
    mockApi({
      ...baseRoutes(zomboidServer),
      'GET /api/servers/srv-1/game-players': () => ({ body: playersBody(['Alice']) }),
    });
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(0));
    act(() => FakeSocket.last.open());

    expect(await screen.findByText('Alice')).toBeInTheDocument();
    const input = await screen.findByLabelText('Player name');
    await user.type(input, 'Bob');
    await user.click(screen.getByRole('button', { name: 'Kick Alice' }));
    expect(await screen.findByRole('dialog', { name: 'Kick: Alice?' })).toBeInTheDocument();

    // hold the reload pending to verify the view never turns into a loading block
    const baseFetch = globalThis.fetch;
    let resolveReload!: (response: Response) => void;
    let reloadStarted = false;
    vi.stubGlobal(
      'fetch',
      vi.fn((inputArg: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET' && String(inputArg).startsWith('/api/servers/srv-1/game-players')) {
          reloadStarted = true;
          return new Promise<Response>((resolve) => {
            resolveReload = resolve;
          });
        }
        return baseFetch(inputArg, init);
      }),
    );

    act(() =>
      FakeSocket.last.receive({
        type: 'server.status',
        serverId: 'srv-1',
        status: { ...onlineStatus, players: ['Alice', 'Charlie'] },
      }),
    );
    await waitFor(() => expect(reloadStarted).toBe(true));

    expect(screen.queryByText('Loading …')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Player name')).toHaveValue('Bob');
    expect(screen.getByRole('dialog', { name: 'Kick: Alice?' })).toBeInTheDocument();

    act(() => resolveReload(json(200, playersBody(['Alice', 'Charlie']))));
    expect(await screen.findByText('Charlie')).toBeInTheDocument();
    expect(screen.getByLabelText('Player name')).toHaveValue('Bob');
    expect(screen.getByRole('dialog', { name: 'Kick: Alice?' })).toBeInTheDocument();
  });
});
