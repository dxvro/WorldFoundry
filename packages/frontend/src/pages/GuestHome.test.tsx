import { act, fireEvent, render, screen } from '@testing-library/react';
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

function setup(servers: Array<Record<string, unknown>> = [guestServer()], health?: Record<string, unknown>): void {
  api = mockApi({
    'GET /api/auth/status': () => ({ body: { authRequired: true, authenticated: true, credential: 'password', role: 'guest', name: 'Alex', servers: null } }),
    'GET /api/guest/servers': () => ({ body: { servers } }),
    ...(health === undefined ? {} : { 'GET /api/health': () => ({ body: health }) }),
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

  it('uses the configured joinHost with IPv6 brackets and copies it on click', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const prev = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      setup([guestServer({ port: 25565 })], { status: 'ok', database: 'ok', joinHost: '2001:db8::1' });
      render(<App />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText('Address: [2001:db8::1]:25565')).toBeInTheDocument();
      const copy = screen.getByRole('button', { name: 'Copy address [2001:db8::1]:25565' });
      await act(async () => {
        fireEvent.click(copy);
        await Promise.resolve();
      });
      expect(writeText).toHaveBeenCalledWith('[2001:db8::1]:25565');
    } finally {
      if (prev === undefined) delete (navigator as { clipboard?: unknown }).clipboard;
      else Object.defineProperty(navigator, 'clipboard', prev);
    }
  });

  it('falls back to the browser hostname when health returns joinHost: null for a guest', async () => {
    setup([guestServer({ port: 25565 })], { status: 'ok', database: 'ok', joinHost: null });
    render(<App />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText('Address: localhost:25565')).toBeInTheDocument();
  });

  describe('the light after a click', () => {
    const settle = (ms = 0): Promise<void> =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    const led = (): string => ['led-run', 'led-boot', 'text-idle', 'text-bad'].find((name) => document.querySelector('.led')?.classList.contains(name)) ?? '';
    const lost = (): { status: number; body: unknown } => ({ status: 500, body: { error: { code: 'INTERNAL', message: 'No answer.' } } });
    const click = async (name: string): Promise<void> => {
      fireEvent.click(screen.getByRole('button', { name }));
      await settle();
    };
    const open = async (state: string): Promise<void> => {
      setup([guestServer({ state })]);
      render(<App />);
      await settle();
      await settle();
    };

    it('shows what the answer told although the list cannot be read any more', async () => {
      await open('online');
      expect(led()).toBe('led-run');
      api.set('POST /api/servers/srv-1/stop', () => ({ body: { status: { state: 'offline' } } }));
      api.set('GET /api/guest/servers', lost);
      await click('Stop');
      await settle();
      expect(led()).toBe('text-idle');
      expect(screen.getByRole('button', { name: 'Start' })).toBeEnabled();
    });

    it('goes back to the last known state when a second request fails', async () => {
      await open('offline');
      api.set('POST /api/servers/srv-1/start', () => ({ body: { status: { state: 'online' }, warnings: [] } }));
      api.set('GET /api/guest/servers', lost);
      await click('Start');
      expect(led()).toBe('led-run');
      api.set('POST /api/servers/srv-1/stop', lost);
      await click('Stop');
      expect(led()).toBe('led-run');
      expect(screen.getByRole('button', { name: 'Stop' })).toBeEnabled();
    });

    it('is yellow at once and grey again after a start that fails', async () => {
      await open('offline');
      api.set('POST /api/servers/srv-1/start', lost);
      fireEvent.click(screen.getByRole('button', { name: 'Start' }));
      expect(led()).toBe('led-boot');
      await settle();
      expect(led()).toBe('text-idle');
    });

    it('believes a list that came in between more than the answer', async () => {
      await open('online');
      const mocked = globalThis.fetch;
      let answer!: (response: Response) => void;
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
        String(input).endsWith('/restart')
          ? new Promise<Response>((resolve) => {
              answer = resolve;
            })
          : mocked(input, init),
      );
      await click('Restart');
      expect(led()).toBe('led-boot');
      await settle(5000);
      api.set('GET /api/guest/servers', lost);
      answer(json(200, { status: { state: 'starting' }, warnings: [] }));
      await settle();
      expect(led()).toBe('led-run');
    });
  });
});
