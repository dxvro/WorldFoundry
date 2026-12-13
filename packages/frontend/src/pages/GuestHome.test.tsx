import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
// the page is a lazy chunk; importing it here keeps its load out of the fake timers
import './GuestHome';
import { FakeSocket } from '../test/fakes';
import { json, mockApi, type MockApi } from '../test/mockApi';

const guestServer = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'srv-1',
  name: 'Survival',
  game: 'minecraft',
  gameName: 'Minecraft: Java Edition',
  port: 25565,
  installed: true,
  state: 'online',
  players: 1,
  ...overrides,
});

function setHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}

let api: MockApi;

function setup(servers: Array<Record<string, unknown>> = [guestServer()]): void {
  api = mockApi({
    'GET /api/auth/status': () => ({ body: { authRequired: true, authenticated: true, credential: 'password', role: 'guest', name: 'Alex', servers: null } }),
    'GET /api/guest/servers': () => ({ body: { servers } }),
  });
}

describe('GuestHome', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.reset();
    vi.stubGlobal('WebSocket', FakeSocket);
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps the server list visible while the periodic refresh is running', async () => {
    setup();
    render(<App />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText('Survival')).toBeInTheDocument();
    expect(screen.getByText(/1 player/)).toBeInTheDocument();
    expect(api.callsTo('GET /api/guest/servers')).toHaveLength(1);

    // hold the next refresh pending so we observe the in-flight state
    const baseFetch = globalThis.fetch;
    let resolveNext!: (response: Response) => void;
    let reloadCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET' && String(input).startsWith('/api/guest/servers')) {
          reloadCount += 1;
          return new Promise<Response>((resolve) => {
            resolveNext = resolve;
          });
        }
        return baseFetch(input, init);
      }),
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(reloadCount).toBe(1);
    expect(screen.getByText('Survival')).toBeInTheDocument();
    expect(screen.queryByText('Loading …')).not.toBeInTheDocument();

    await act(async () => {
      resolveNext(json(200, { servers: [guestServer({ players: 3 })] }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText(/3 players/)).toBeInTheDocument();
  });

  it('pauses polling while the tab is hidden and refreshes immediately when visible again', async () => {
    setup();
    render(<App />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(api.callsTo('GET /api/guest/servers')).toHaveLength(1);

    act(() => setHidden(true));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(api.callsTo('GET /api/guest/servers')).toHaveLength(1);

    await act(async () => {
      setHidden(false);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(api.callsTo('GET /api/guest/servers')).toHaveLength(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(api.callsTo('GET /api/guest/servers')).toHaveLength(3);
  });
});
