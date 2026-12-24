import type { GameId } from '@worldfoundry/backend/contract';
import { isGameId } from '../games/look';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type AnchorHTMLAttributes, type MouseEvent, type ReactNode } from 'react';

// id of the element that scrolls the page content (set by the app shell)
export const SCROLL_ID = 'app-scroll';

export const SERVER_TABS = ['overview', 'console', 'config', 'files', 'workshop', 'ficsit', 'thunderstore', 'world', 'players', 'mods', 'store', 'mod-settings', 'crossplay', 'backups'] as const;
export type ServerTab = (typeof SERVER_TABS)[number];

export const SYSTEM_TABS = ['general', 'access', 'friends', 'backups', 'integrations', 'activity'] as const;
export type SystemTab = (typeof SYSTEM_TABS)[number];

export type Route =
  | { name: 'overview' }
  | { name: 'new' }
  | { name: 'new-game'; game: GameId }
  | { name: 'games' }
  | { name: 'system'; tab: SystemTab }
  | { name: 'usage' }
  | { name: 'new-world' }
  // the page behind an invitation link; its token is in the part after #
  | { name: 'invite' }
  | { name: 'server'; id: string; tab: ServerTab }
  | { name: 'not-found' };

const isTab = (value: string): value is ServerTab => (SERVER_TABS as readonly string[]).includes(value);

export function parseRoute(pathname: string): Route {
  const parts = pathname.split('/').filter((part) => part !== '');
  if (parts.length === 0) return { name: 'overview' };
  if (parts.length === 1 && parts[0] === 'new') return { name: 'new' };
  // an unknown part (an address of another version) opens the first one
  if (parts.length <= 2 && parts[0] === 'system') return { name: 'system', tab: SYSTEM_TABS.find((tab) => tab === parts[1]) ?? 'general' };
  if (parts.length === 1 && parts[0] === 'usage') return { name: 'usage' };
  if (parts.length === 1 && parts[0] === 'invite') return { name: 'invite' };
  if (parts.length === 1 && parts[0] === 'games') return { name: 'games' };
  if (parts.length === 2 && parts[0] === 'new' && parts[1] === 'world') return { name: 'new-world' };
  if (parts.length === 2 && parts[0] === 'new' && parts[1] !== undefined && isGameId(parts[1])) return { name: 'new-game', game: parts[1] };
  if (parts[0] === 'servers' && parts.length <= 3 && parts[1] !== undefined) {
    let id: string;
    try {
      id = decodeURIComponent(parts[1]);
    } catch {
      return { name: 'not-found' };
    }
    const tab = parts[2] ?? 'overview';
    return isTab(tab) ? { name: 'server', id, tab } : { name: 'not-found' };
  }
  return { name: 'not-found' };
}

export const serverPath = (id: string, tab: ServerTab = 'overview'): string => `/servers/${encodeURIComponent(id)}${tab === 'overview' ? '' : `/${tab}`}`;

export const invitePath = (token: string): string => `/invite#${token}`;

export const systemPath = (tab: SystemTab = 'general'): string => (tab === 'general' ? '/system' : `/system/${tab}`);

// Asked before the page is left; calling `proceed` leaves it
export type LeaveGuard = (proceed: () => void) => void;

interface RouterValue {
  route: Route;
  // changes on every navigation, even to the same address, so a page can start over
  visit: number;
  navigate: (to: string, options?: { replace?: boolean }) => void;
  // returns the function that removes the guard again
  guard: (ask: LeaveGuard) => () => void;
}

const RouterContext = createContext<RouterValue | null>(null);

// The position of an entry in the history, kept in its state: tells how far a press of "back" went
const indexOf = (state: unknown): number | null => {
  const index = (state as { index?: unknown } | null)?.index;
  return typeof index === 'number' ? index : null;
};

export function RouterProvider({ children }: { children: ReactNode }): ReactNode {
  const [pathname, setPathname] = useState(() => window.location.pathname);
  const [visit, setVisit] = useState(0);
  const guards = useRef<LeaveGuard[]>([]);
  const index = useRef(0);
  // what the next popstate event means: undoing a press of "back" while asking, or doing it after the answer
  const expected = useRef<'undo' | 'leave' | null>(null);
  // how far to go once the undoing has arrived, when the answer came before it
  const queued = useRef<number | null>(null);
  // the path of the page that is shown; the address is already another one while a press of "back" is handled
  const shown = useRef(window.location.pathname);

  useEffect(() => {
    index.current = indexOf(window.history.state) ?? 0;
    window.history.replaceState({ index: index.current }, '');
    const onPop = (): void => {
      const step = expected.current;
      expected.current = null;
      if (step === 'undo') {
        if (queued.current === null) return;
        expected.current = 'leave';
        window.history.go(queued.current);
        queued.current = null;
        return;
      }
      const next = indexOf(window.history.state);
      const ask = guards.current.at(-1);
      // another entry of the page that is shown (an address with a query) leaves nothing
      if (step === null && ask !== undefined && next !== null && next !== index.current && window.location.pathname !== shown.current) {
        // the address has already changed: go back to the page that is still shown, then ask
        const delta = next - index.current;
        expected.current = 'undo';
        window.history.go(-delta);
        let answered = false;
        ask(() => {
          if (answered) return;
          answered = true;
          if (expected.current === 'undo') {
            queued.current = delta;
            return;
          }
          expected.current = 'leave';
          window.history.go(delta);
        });
        return;
      }
      index.current = next ?? index.current;
      shown.current = window.location.pathname;
      setPathname(window.location.pathname);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const go = useCallback((to: string, replace: boolean) => {
    if (replace) window.history.replaceState({ index: index.current }, '', to);
    else window.history.pushState({ index: ++index.current }, '', to);
    shown.current = window.location.pathname;
    setPathname(window.location.pathname);
    setVisit((value) => value + 1);
    // the page scrolls inside the shell's content column, not in the window
    const scroller = document.getElementById(SCROLL_ID);
    if (scroller !== null) scroller.scrollTop = 0;
    window.scrollTo(0, 0);
  }, []);

  const navigate = useCallback(
    (to: string, options?: { replace?: boolean }) => {
      const ask = guards.current.at(-1);
      const leave = (): void => go(to, options?.replace === true);
      // a link to the page that is already open leaves nothing
      if (ask === undefined || new URL(to, window.location.href).pathname === window.location.pathname) leave();
      else ask(leave);
    },
    [go],
  );

  const guard = useCallback((ask: LeaveGuard) => {
    guards.current = [...guards.current, ask];
    return () => {
      guards.current = guards.current.filter((entry) => entry !== ask);
    };
  }, []);

  const value = useMemo<RouterValue>(() => ({ route: parseRoute(pathname), visit, navigate, guard }), [pathname, visit, navigate, guard]);
  return <RouterContext.Provider value={value}>{children}</RouterContext.Provider>;
}

// While `active`, every way out of the page asks first: links and the back button call `ask`, closing or reloading the
// browser tab shows the browser's own question.
export function useLeaveGuard(active: boolean, ask: LeaveGuard): void {
  const { guard } = useRouter();
  const latest = useRef(ask);
  useEffect(() => {
    latest.current = ask;
  });
  useEffect(() => {
    if (!active) return;
    const onUnload = (event: BeforeUnloadEvent): void => event.preventDefault();
    window.addEventListener('beforeunload', onUnload);
    const release = guard((proceed) => latest.current(proceed));
    return () => {
      window.removeEventListener('beforeunload', onUnload);
      release();
    };
  }, [active, guard]);
}

export function useRouter(): RouterValue {
  const value = useContext(RouterContext);
  // a programming error, not user-facing text: kept in English
  if (value === null) throw new Error('useRouter must be used inside RouterProvider.');
  return value;
}

interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> {
  to: string;
}

export function Link({ to, onClick, children, ...rest }: LinkProps): ReactNode {
  const { navigate } = useRouter();
  const handleClick = (event: MouseEvent<HTMLAnchorElement>): void => {
    onClick?.(event);
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(to);
  };
  return (
    <a href={to} onClick={handleClick} {...rest}>
      {children}
    </a>
  );
}
