import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { lazy, type ComponentType, type LazyExoticComponent, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorBoundary, LazyBoundary } from '../components/ErrorBoundary';
import { preloadOnHover } from '../pages/preload';
import {
  PRELOAD_RELOAD_COOLDOWN_MS,
  PRELOAD_RELOAD_KEY,
  clearPreloadReloadMark,
  installPreloadErrorHandler,
  reloadAfterPreloadError,
  type FetchLike,
} from './preloadError';

function emitPreloadError(error: Error): Event {
  const event = Object.assign(new Event('vite:preloadError', { cancelable: true }), { payload: error });
  window.dispatchEvent(event);
  return event;
}

function failingLazyComponent(error: Error, onEvent?: (event: Event) => void): LazyExoticComponent<ComponentType> {
  return lazy<ComponentType>(() => {
    const event = emitPreloadError(error);
    onEvent?.(event);
    return Promise.reject(error);
  });
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('vite:preloadError handling', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  afterEach(() => {
    window.sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it('reloads once on a preload error when the server answers and stops a reload loop during cooldown', async () => {
    const reload = vi.fn();
    const fetch = vi.fn<FetchLike>(async () => ({ ok: true }));
    let time = 1_700_000_000_000;
    const uninstall = installPreloadErrorHandler(window);
    try {
      const firstError = new Error('Chunk 1 missing');
      const firstEvent = emitPreloadError(firstError);
      // never call preventDefault so Vite still rejects the import for the error boundary
      expect(firstEvent.defaultPrevented).toBe(false);
      expect(await reloadAfterPreloadError(firstError, { reload, fetch, now: () => time })).toBe(true);
      expect(fetch).toHaveBeenCalledWith('/', { method: 'HEAD', cache: 'no-store' });
      expect(reload).toHaveBeenCalledTimes(1);
      expect(window.sessionStorage.getItem(PRELOAD_RELOAD_KEY)).toBe(String(time));

      // second failure right after reloading: do not probe or reload again
      time += 2_000;
      const secondError = new Error('Chunk 2 missing');
      const secondEvent = emitPreloadError(secondError);
      expect(secondEvent.defaultPrevented).toBe(false);
      expect(await reloadAfterPreloadError(secondError, { reload, fetch, now: () => time })).toBe(false);
      expect(reload).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledTimes(1);

      // after a later update in the same tab, reloading is allowed once again
      time += PRELOAD_RELOAD_COOLDOWN_MS;
      const thirdError = new Error('Chunk 3 missing');
      const thirdEvent = emitPreloadError(thirdError);
      expect(thirdEvent.defaultPrevented).toBe(false);
      expect(await reloadAfterPreloadError(thirdError, { reload, fetch, now: () => time })).toBe(true);
      expect(reload).toHaveBeenCalledTimes(2);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(window.sessionStorage.getItem(PRELOAD_RELOAD_KEY)).toBe(String(time));
    } finally {
      uninstall();
    }
  });

  it('does not reload when sessionStorage is unavailable or throws', async () => {
    const reload = vi.fn();
    const fetch = vi.fn<FetchLike>(async () => ({ ok: true }));
    const brokenReadStorage = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    };
    const brokenWriteStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => undefined,
    };
    const uninstall = installPreloadErrorHandler(window);
    try {
      const firstError = new Error('Chunk missing');
      const firstEvent = emitPreloadError(firstError);
      expect(firstEvent.defaultPrevented).toBe(false);
      expect(await reloadAfterPreloadError(firstError, { reload, fetch, storage: brokenReadStorage })).toBe(false);
      expect(reload).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();

      const secondError = new Error('Chunk missing again');
      emitPreloadError(secondError);
      expect(await reloadAfterPreloadError(secondError, { reload, fetch, storage: brokenWriteStorage })).toBe(false);
      expect(reload).not.toHaveBeenCalled();
    } finally {
      uninstall();
    }
  });

  it('does not reload or touch sessionStorage when the server is unreachable', async () => {
    const reload = vi.fn();
    const networkFail = vi.fn<FetchLike>(async () => {
      throw new TypeError('Failed to fetch');
    });
    const serverError = vi.fn<FetchLike>(async () => ({ ok: false }));
    const uninstall = installPreloadErrorHandler(window);
    try {
      const firstError = new Error('Chunk missing during restart');
      emitPreloadError(firstError);
      expect(await reloadAfterPreloadError(firstError, { reload, fetch: networkFail })).toBe(false);
      expect(networkFail).toHaveBeenCalledTimes(1);
      expect(reload).not.toHaveBeenCalled();
      expect(window.sessionStorage.getItem(PRELOAD_RELOAD_KEY)).toBeNull();

      const secondError = new Error('Chunk missing behind proxy');
      emitPreloadError(secondError);
      expect(await reloadAfterPreloadError(secondError, { reload, fetch: serverError })).toBe(false);
      expect(serverError).toHaveBeenCalledTimes(1);
      expect(reload).not.toHaveBeenCalled();
      expect(window.sessionStorage.getItem(PRELOAD_RELOAD_KEY)).toBeNull();
    } finally {
      uninstall();
    }
  });

  it('clears the reload mark explicitly', () => {
    window.sessionStorage.setItem(PRELOAD_RELOAD_KEY, '12345');
    clearPreloadReloadMark();
    expect(window.sessionStorage.getItem(PRELOAD_RELOAD_KEY)).toBeNull();
  });
});

describe('LazyBoundary and ErrorBoundary', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  afterEach(() => {
    window.sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it('does not reload when a hover or focus preload fails', async () => {
    const reload = vi.fn();
    const fetch = vi.fn<FetchLike>(async () => ({ ok: true }));
    const events: Event[] = [];
    const uninstall = installPreloadErrorHandler(window);
    const user = userEvent.setup();
    const runHoverPreload = (): void => {
      const error = new Error('Failed to fetch dynamically imported module');
      events.push(emitPreloadError(error));
      void Promise.reject(error).catch(() => {});
    };

    try {
      render(
        <LazyBoundary reloadOptions={{ reload, fetch }}>
          <div>
            <input aria-label="Server name" />
            <a href="/servers/srv-1" {...preloadOnHover(runHoverPreload)}>
              Survival
            </a>
          </div>
        </LazyBoundary>,
      );

      const input = screen.getByLabelText('Server name');
      await user.type(input, 'Draft name');

      const link = screen.getByRole('link', { name: 'Survival' });
      await user.hover(link);
      fireEvent.focus(link);
      await flush();

      expect(events).toHaveLength(2);
      expect(events.every((event) => !event.defaultPrevented)).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
      expect(window.sessionStorage.getItem(PRELOAD_RELOAD_KEY)).toBeNull();
      expect(input).toHaveValue('Draft name');
    } finally {
      uninstall();
    }
  });

  it('shows the error boundary first, probes the server, and sets the reload mark only right before reloading', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reload = vi.fn();
    let resolveProbe!: (response: Pick<Response, 'ok'>) => void;
    const fetch = vi.fn<FetchLike>(
      () =>
        new Promise<Pick<Response, 'ok'>>((resolve) => {
          resolveProbe = resolve;
        }),
    );
    const events: Event[] = [];
    const time = 1_700_000_000_000;
    const Broken = failingLazyComponent(new Error('Chunk stale'), (event) => events.push(event));
    const uninstall = installPreloadErrorHandler(window);

    try {
      render(
        <LazyBoundary reloadOptions={{ reload, fetch, now: () => time }}>
          <Broken />
        </LazyBoundary>,
      );

      expect(await screen.findByText('This section could not be loaded')).toBeInTheDocument();
      expect(screen.getByText('Chunk stale')).toBeInTheDocument();
      expect(events).toHaveLength(1);
      expect(events[0]?.defaultPrevented).toBe(false);
      await waitFor(() => expect(fetch).toHaveBeenCalledWith('/', expect.objectContaining({ method: 'HEAD', cache: 'no-store' })));
      expect(reload).not.toHaveBeenCalled();
      expect(window.sessionStorage.getItem(PRELOAD_RELOAD_KEY)).toBeNull();

      resolveProbe({ ok: true });
      await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
      expect(window.sessionStorage.getItem(PRELOAD_RELOAD_KEY)).toBe(String(time));
    } finally {
      uninstall();
    }
  });

  it('keeps the notice when the server is unreachable on load and on retry, then reloads once the server answers', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reload = vi.fn();
    let reachable = false;
    const fetch = vi.fn<FetchLike>(async () => {
      if (!reachable) throw new TypeError('Failed to fetch');
      return { ok: true };
    });
    const Broken = failingLazyComponent(new Error('Failed to fetch dynamically imported module'));
    const uninstall = installPreloadErrorHandler(window);
    const user = userEvent.setup();

    try {
      render(
        <LazyBoundary reloadOptions={{ reload, fetch }}>
          <Broken />
        </LazyBoundary>,
      );

      expect(await screen.findByText('This section could not be loaded')).toBeInTheDocument();
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      expect(reload).not.toHaveBeenCalled();
      expect(window.sessionStorage.getItem(PRELOAD_RELOAD_KEY)).toBeNull();

      // clicking retry while the server is still down keeps the notice instead of sending the tab to a browser error page
      await user.click(screen.getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled());
      expect(reload).not.toHaveBeenCalled();
      expect(screen.getByText('This section could not be loaded')).toBeInTheDocument();

      // once the server responds again, retry clears any cooldown mark and reloads
      window.sessionStorage.setItem(PRELOAD_RELOAD_KEY, String(Date.now()));
      reachable = true;
      await user.click(screen.getByRole('button', { name: 'Try again' }));
      await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
      expect(window.sessionStorage.getItem(PRELOAD_RELOAD_KEY)).toBeNull();
    } finally {
      uninstall();
    }
  });

  it('cancels a pending reload when navigating away before the server answers', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reload = vi.fn();
    let resolveProbe!: (response: Pick<Response, 'ok'>) => void;
    const fetch = vi.fn<FetchLike>(
      () =>
        new Promise<Pick<Response, 'ok'>>((resolve) => {
          resolveProbe = resolve;
        }),
    );
    const Broken = failingLazyComponent(new Error('Chunk stale'));
    const uninstall = installPreloadErrorHandler(window);

    try {
      const { rerender } = render(
        <LazyBoundary resetKey="a" reloadOptions={{ reload, fetch }}>
          <Broken />
        </LazyBoundary>,
      );

      expect(await screen.findByText('This section could not be loaded')).toBeInTheDocument();
      await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

      rerender(
        <LazyBoundary resetKey="b" reloadOptions={{ reload, fetch }}>
          <p>Working page</p>
        </LazyBoundary>,
      );
      expect(await screen.findByText('Working page')).toBeInTheDocument();

      resolveProbe({ ok: true });
      await flush();
      expect(reload).not.toHaveBeenCalled();
      expect(window.sessionStorage.getItem(PRELOAD_RELOAD_KEY)).toBeNull();
    } finally {
      uninstall();
    }
  });

  it('does not auto-reload on an ordinary render error inside LazyBoundary', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reload = vi.fn();
    const fetch = vi.fn<FetchLike>(async () => ({ ok: true }));
    function BrokenRender(): ReactNode {
      throw new Error('Unexpected render failure');
    }

    render(
      <LazyBoundary reloadOptions={{ reload, fetch }}>
        <BrokenRender />
      </LazyBoundary>,
    );

    expect(await screen.findByText('This section could not be loaded')).toBeInTheDocument();
    expect(screen.getByText('Unexpected render failure')).toBeInTheDocument();
    await flush();
    expect(fetch).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('shows the error with a retry button when a lazy chunk fails to load', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const Broken = lazy(() => Promise.reject(new Error('Failed to fetch dynamically imported module')));
    const onRetry = vi.fn();
    const user = userEvent.setup();

    render(
      <LazyBoundary onRetry={onRetry}>
        <Broken />
      </LazyBoundary>,
    );

    expect(await screen.findByText('This section could not be loaded')).toBeInTheDocument();
    expect(screen.getByText('Failed to fetch dynamically imported module')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('recovers when resetKey changes or when retrying without a custom handler', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let fail = true;
    function Flaky(): ReactNode {
      if (fail) throw new Error('Chunk missing');
      return <p>Loaded content</p>;
    }
    const user = userEvent.setup();

    const { rerender } = render(
      <ErrorBoundary resetKey="a">
        <Flaky />
      </ErrorBoundary>,
    );
    expect(await screen.findByText('Chunk missing')).toBeInTheDocument();

    fail = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Loaded content')).toBeInTheDocument();

    fail = true;
    rerender(
      <ErrorBoundary resetKey="b">
        <Flaky />
      </ErrorBoundary>,
    );
    expect(await screen.findByText('Chunk missing')).toBeInTheDocument();

    fail = false;
    rerender(
      <ErrorBoundary resetKey="c">
        <Flaky />
      </ErrorBoundary>,
    );
    expect(await screen.findByText('Loaded content')).toBeInTheDocument();
  });
});
