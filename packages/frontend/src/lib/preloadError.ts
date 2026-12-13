export const PRELOAD_RELOAD_KEY = 'worldfoundry.preload.reloaded';
// A reload fetches fresh index.html after an update; a second failure right after stops the loop so the error boundary can show a retry button.
export const PRELOAD_RELOAD_COOLDOWN_MS = 30_000;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Pick<Response, 'ok'>>;
export type PreloadStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface PreloadRetryOptions {
  storage?: Pick<Storage, 'removeItem'> | null;
  reload?: () => void;
  fetch?: FetchLike;
  signal?: AbortSignal;
}

export interface PreloadReloadOptions {
  storage?: PreloadStorage | null;
  reload?: () => void;
  fetch?: FetchLike;
  now?: () => number;
  signal?: AbortSignal;
}

interface PreloadErrorEvent extends Event {
  payload?: unknown;
}

// Tracks errors emitted by Vite's "vite:preloadError" so LazyBoundary can tell chunk failures apart from ordinary render errors,
// while failed hover/focus preloads stay quiet because they never reach a boundary.
const preloadErrors = new WeakSet<object>();
const primitivePreloadErrors = new Set<unknown>();
const MAX_PRIMITIVE_ERRORS = 32;

const isObjectLike = (value: unknown): value is object => (typeof value === 'object' || typeof value === 'function') && value !== null;

function defaultStorage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function markPreloadError(error: unknown): void {
  if (error === undefined) return;
  if (isObjectLike(error)) {
    preloadErrors.add(error);
    return;
  }
  if (primitivePreloadErrors.size >= MAX_PRIMITIVE_ERRORS) {
    const oldest = primitivePreloadErrors.values().next().value;
    primitivePreloadErrors.delete(oldest);
  }
  primitivePreloadErrors.add(error);
}

export function isPreloadError(error: unknown): boolean {
  if (isObjectLike(error)) return preloadErrors.has(error);
  return primitivePreloadErrors.has(error);
}

export function clearPreloadReloadMark(storage: Pick<Storage, 'removeItem'> | null = defaultStorage()): void {
  if (storage === null) return;
  try {
    storage.removeItem(PRELOAD_RELOAD_KEY);
  } catch {
    // storage can be blocked in private browsing; ignore
  }
}

function isInReloadCooldown(storage: Pick<Storage, 'getItem'>, now: number): boolean {
  const previous = Number(storage.getItem(PRELOAD_RELOAD_KEY));
  const elapsed = now - previous;
  return Number.isFinite(previous) && previous > 0 && elapsed >= 0 && elapsed < PRELOAD_RELOAD_COOLDOWN_MS;
}

export async function isServerReachable(fetchFn?: FetchLike, signal?: AbortSignal): Promise<boolean> {
  const init: RequestInit = {
    method: 'HEAD',
    cache: 'no-store',
    ...(signal === undefined ? {} : { signal }),
  };
  try {
    const response = fetchFn !== undefined ? await fetchFn('/', init) : await globalThis.fetch('/', init);
    return response.ok;
  } catch {
    return false;
  }
}

// Reloads once when a user-opened lazy chunk fails and the server still answers; otherwise the error boundary stays visible.
export async function reloadAfterPreloadError(error: unknown, options: PreloadReloadOptions = {}): Promise<boolean> {
  if (!isPreloadError(error)) return false;
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  const reload = options.reload ?? (() => window.location.reload());
  const now = options.now ?? Date.now;
  if (storage === null) return false;
  try {
    if (isInReloadCooldown(storage, now())) return false;
  } catch {
    // without sessionStorage we cannot guard against a reload loop; let the error boundary stay
    return false;
  }
  const reachable = await isServerReachable(options.fetch, options.signal);
  if (!reachable || options.signal?.aborted === true) return false;
  try {
    const timestamp = now();
    if (isInReloadCooldown(storage, timestamp)) return false;
    storage.setItem(PRELOAD_RELOAD_KEY, String(timestamp));
  } catch {
    return false;
  }
  reload();
  return true;
}

// Used by the retry button so clicking it during a restart does not send the tab to the browser's error page.
export async function reloadWhenReachable(options: PreloadRetryOptions = {}): Promise<boolean> {
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  const reload = options.reload ?? (() => window.location.reload());
  const reachable = await isServerReachable(options.fetch, options.signal);
  if (!reachable || options.signal?.aborted === true) return false;
  clearPreloadReloadMark(storage);
  reload();
  return true;
}

export function installPreloadErrorHandler(
  target: Pick<Window, 'addEventListener' | 'removeEventListener'> = window,
): () => void {
  const onError = (event: Event): void => {
    // Do not call preventDefault: Vite should reject the import so hover preloads stay silent and LazyBoundary catches opened ones.
    markPreloadError((event as PreloadErrorEvent).payload);
  };
  target.addEventListener('vite:preloadError', onError);
  return () => target.removeEventListener('vite:preloadError', onError);
}
