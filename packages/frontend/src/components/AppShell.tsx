import { Activity, Bell, BookOpen, ChevronDown, Gamepad2, LayoutGrid, LifeBuoy, LogOut, Menu, Moon, Plus, Search, Server, Scale, Settings, Sun, User, WifiOff, X } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { useGames } from '../games/GamesProvider';
import { GameTile } from '../games/GameTile';
import { GAME_LOOK, GAME_ORDER } from '../games/look';
import { useI18n } from '../i18n';
import { systemApi } from '../lib/endpoints';
import { formatBytes } from '../lib/format';
import { Link, SCROLL_ID, parseRoute, SYSTEM_TABS, serverPath, systemPath, useRouter } from '../lib/router';
import { leaving, useGlide } from '../lib/motion';
import { readFlag, writeFlag } from '../lib/storage';
import { useTheme } from '../lib/theme';
import type { DiskInfo } from '../lib/types';
import { bannerKind } from '../lib/update';
import { useVisibleInterval } from '../lib/useVisibleInterval';
import type { ServerView } from '../lib/types';
import { useLive } from '../live/LiveProvider';
import { preloadOnHover, preloadServer } from '../pages/preload';
import { BrandMark } from './Brand';
import { Dialog } from './Dialog';
import { Disclaimer } from './Disclaimer';
import { IconSwap } from './motion';
import { StatusLed, displayState } from './status';
import { UpdateBanner } from './UpdateBanner';
import { ProgressBar, cx } from './ui';
import { useScrollEdges } from './useScrollEdges';

const REPO_URL = 'https://github.com/dxvro/WorldFoundry';
const SIDEBAR_ID = 'app-sidebar';
const KEY_COLLAPSED = 'worldfoundry.sidebar.collapsed';
const KEY_SERVERS_OPEN = 'worldfoundry.sidebar.servers';
const DISK_REFRESH_MS = 60_000;
// height of the fade at the edges of the sidebar's list (.scroll-fade)
const FADE_PX = 48;

// Wide screens keep the sidebar beside the content; below that it slides in over it.
function useIsDesktop(): boolean {
  const query = '(min-width: 1024px)';
  const supported = typeof window.matchMedia === 'function';
  const [matches, setMatches] = useState(() => (supported ? window.matchMedia(query).matches : true));
  useEffect(() => {
    if (!supported) return;
    const list = window.matchMedia(query);
    const onChange = (): void => setMatches(list.matches);
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [supported]);
  return matches;
}

// Closes a popover on Escape and on a press outside of it
function useDismiss(open: boolean, root: RefObject<HTMLElement | null>, close: () => void): void {
  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent): void => {
      if (root.current !== null && !root.current.contains(event.target as Node)) close();
    };
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, root, close]);
}

function hasOpenModal(): boolean {
  return document.querySelector('dialog[open], [aria-modal="true"]') !== null;
}

const isApplePlatform = (): boolean => typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);

function Brand(): ReactNode {
  return (
    <Link to="/" className="flex min-h-9 shrink-0 items-center gap-2.5 rounded-md whitespace-nowrap text-ink no-underline">
      <BrandMark />
      <span className="sr-only text-base font-semibold tracking-tight sm:not-sr-only">WorldFoundry</span>
    </Link>
  );
}

interface Attention {
  key: string;
  text: string;
  to: string;
  // the server it is about, to fetch its page early
  server?: ServerView;
  tone: 'bad' | 'news';
}

// What the bell lists: servers that crashed or failed to install, and a new version of WorldFoundry
function useAttention(): { items: Attention[]; servers: number } {
  const { state, statusFor } = useLive();
  const { isOwner } = useAuth();
  const { t } = useI18n();
  return useMemo(() => {
    const items: Attention[] = [];
    for (const server of state.servers ?? []) {
      if (server.installState === 'failed') items.push({ key: `install-${server.id}`, text: t.shell.noticeInstallFailed(server.name), to: serverPath(server.id), server, tone: 'bad' });
      else if (statusFor(server).state === 'crashed') items.push({ key: `crash-${server.id}`, text: t.shell.noticeCrashed(server.name), to: serverPath(server.id), server, tone: 'bad' });
    }
    const servers = items.length;
    // mod updates are news, not trouble: they do not count towards the servers that need attention
    for (const server of state.servers ?? []) {
      const live = state.modUpdates[server.id];
      const count = live?.ok === true ? live.count : (server.modUpdates?.count ?? 0);
      if (count > 0) items.push({ key: `mods-${server.id}`, text: t.shell.noticeModUpdates(server.name, count), to: serverPath(server.id, 'mods'), server, tone: 'news' });
    }
    const latest = state.update?.latest;
    if (isOwner && bannerKind(state.update) === 'available' && latest !== null && latest !== undefined) {
      items.push({ key: 'update', text: t.shell.noticeUpdate(latest.version), to: '/system', tone: 'news' });
    }
    return { items, servers };
  }, [state.servers, state.update, state.modUpdates, statusFor, t, isOwner]);
}

interface SearchEntry {
  key: string;
  label: string;
  detail: string;
  to: string;
}

// Finds servers and pages by name. On narrow screens it covers the navbar while `open`.
function ShellSearch({ open, onOpen, onClose }: { open: boolean; onOpen: () => void; onClose: () => void }): ReactNode {
  const { t } = useI18n();
  const { state } = useLive();
  const { nameOf } = useGames();
  const { navigate } = useRouter();
  const [query, setQuery] = useState('');
  const [focused, setFocused] = useState(false);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement | null>(null);
  const listId = useId();
  const shortcutHint = isApplePlatform() ? t.shell.searchShortcutMac : t.shell.searchShortcut;

  useEffect(() => {
    if (open) {
      input.current?.focus();
      input.current?.select();
    }
  }, [open]);

  // Ctrl+K / Cmd+K opens and focuses global search unless a modal dialog is open
  useEffect(() => {
    const onGlobalKey = (event: globalThis.KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== 'k') return;
      if (hasOpenModal()) return;
      event.preventDefault();
      if (!open) onOpen();
      input.current?.focus();
      input.current?.select();
    };
    document.addEventListener('keydown', onGlobalKey);
    return () => document.removeEventListener('keydown', onGlobalKey);
  }, [open, onOpen]);

  const { isOwner, servers: scope } = useAuth();
  const entries = useMemo<SearchEntry[]>(() => {
    const pages: SearchEntry[] = [
      { key: 'overview', label: t.shell.overview, detail: '', to: '/' },
      ...(isOwner ? [{ key: 'new', label: t.shell.newServer, detail: '', to: '/new' }] : []),
      { key: 'games', label: t.games.nav, detail: '', to: '/games' },
      ...(scope === null ? [{ key: 'usage', label: t.usage.nav, detail: '', to: '/usage' }] : []),
      { key: 'system', label: isOwner ? t.shell.system : t.accounts.page.nav, detail: '', to: '/system' },
      // the first one is the System page itself
      ...(isOwner ? SYSTEM_TABS.slice(1).map((tab) => ({ key: `system-${tab}`, label: t.system.tabs[tab], detail: t.shell.system, to: systemPath(tab) })) : []),
    ];
    const servers = (state.servers ?? []).map((server) => ({ key: server.id, label: server.name, detail: nameOf(server.game), to: serverPath(server.id) }));
    return [...servers, ...pages];
  }, [state.servers, nameOf, t, isOwner, scope]);

  const needle = query.trim().toLowerCase();
  const results = needle === '' ? [] : entries.filter((entry) => `${entry.label} ${entry.detail}`.toLowerCase().includes(needle)).slice(0, 8);
  const showResults = focused && needle !== '';
  const current = Math.min(active, Math.max(0, results.length - 1));

  const go = (entry: SearchEntry): void => {
    setQuery('');
    setActive(0);
    onClose();
    input.current?.blur();
    navigate(entry.to);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown' && results.length > 0) {
      event.preventDefault();
      setActive((current + 1) % results.length);
    } else if (event.key === 'ArrowUp' && results.length > 0) {
      event.preventDefault();
      setActive((current - 1 + results.length) % results.length);
    } else if (event.key === 'Enter') {
      const entry = results[current];
      if (entry !== undefined) {
        event.preventDefault();
        go(entry);
      }
    } else if (event.key === 'Escape') {
      if (query !== '') setQuery('');
      else onClose();
    }
  };

  return (
    <div className={cx(open ? 'absolute inset-0 z-10 flex rounded-full bg-panel px-3' : 'hidden', 'items-center gap-2 md:static md:z-auto md:flex md:min-w-0 md:max-w-sm md:flex-1 md:bg-transparent md:px-0')}>
      <div className="relative min-w-0 flex-1">
        <Search aria-hidden className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-faint" />
        <input
          ref={input}
          type="search"
          role="combobox"
          aria-label={t.shell.search}
          aria-keyshortcuts="Control+K Meta+K"
          aria-expanded={showResults}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={showResults && results[current] !== undefined ? `${listId}-${current}` : undefined}
          placeholder={t.shell.searchPlaceholder}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onKeyDown={onKeyDown}
          className="input py-2 pr-2.5 pl-10 lg:pr-16"
        />
        {query === '' ? (
          <kbd
            aria-hidden
            className="pointer-events-none absolute right-3 top-1/2 hidden -translate-y-1/2 items-center rounded-sm bg-hover px-1.5 py-0.5 font-mono text-[11px] leading-none text-faint lg:inline-flex"
          >
            {shortcutHint}
          </kbd>
        ) : null}
        {showResults ? (
          <ul ref={leaving} id={listId} role="listbox" aria-label={t.shell.searchResults} className="menu-pop glass-float absolute inset-x-0 top-full z-40 mt-2 max-h-80 overflow-y-auto rounded-xl p-1.5">
            {results.length === 0 ? (
              <li className="p-2 text-sm text-faint">{t.shell.searchNoResults}</li>
            ) : (
              results.map((entry, index) => (
                <li
                  key={entry.key}
                  id={`${listId}-${index}`}
                  role="option"
                  aria-selected={index === current}
                  // keeps the focus in the field, so the list is still there when the click arrives
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setActive(index)}
                  onClick={() => go(entry)}
                  className={cx('flex cursor-pointer items-baseline justify-between gap-3 rounded-md p-2 text-sm', index === current ? 'bg-hover text-ink' : 'text-dim')}
                >
                  <span className="truncate font-medium">{entry.label}</span>
                  {entry.detail === '' ? null : <span className="shrink-0 text-xs text-faint">{entry.detail}</span>}
                </li>
              ))
            )}
          </ul>
        ) : null}
      </div>
      <button type="button" className="icon-btn md:hidden" aria-label={t.shell.closeSearch} onClick={onClose}>
        <X aria-hidden className="size-4" />
      </button>
    </div>
  );
}

function NotificationBell({ items }: { items: Attention[] }): ReactNode {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement | null>(null);
  const panelId = useId();
  useDismiss(open, root, () => setOpen(false));
  return (
    <div ref={root} className="sm:relative">
      <button
        type="button"
        className="icon-btn relative"
        aria-label={items.length === 0 ? t.shell.notifications : t.shell.notificationsWith(items.length)}
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <Bell aria-hidden className="size-4" />
        {items.length === 0 ? null : (
          <span aria-hidden className="num absolute right-0.5 top-0.5 grid size-4 place-items-center rounded-full bg-bad-strong text-[10px] font-semibold leading-none text-white">
            {items.length > 9 ? '9+' : items.length}
          </span>
        )}
      </button>
      {open ? (
        <div
          ref={leaving}
          id={panelId}
          className="menu-pop glass-float absolute inset-x-3 top-full z-40 mt-2 max-h-[calc(100dvh-5rem)] overflow-y-auto rounded-xl p-1.5 sm:inset-x-auto sm:right-0 sm:w-72"
        >
          {items.length === 0 ? (
            <p className="p-2 text-sm text-faint">{t.shell.nothingNeedsAttention}</p>
          ) : (
            <ul className="flex flex-col">
              {items.map((item) => (
                <li key={item.key}>
                  <Link
                    to={item.to}
                    onClick={() => setOpen(false)}
                    {...preloadOnHover(() => {
                      const target = parseRoute(item.to);
                      if (target.name === 'server' && item.server !== undefined) preloadServer(target.tab, item.server.game);
                    })}
                    className="flex items-start gap-2 press rounded-md p-2 text-sm font-medium text-dim no-underline hover:bg-hover hover:text-ink"
                  >
                    <span aria-hidden className={cx('led mt-1.5', item.tone === 'bad' ? 'text-bad' : 'text-ink')} data-shape={item.tone === 'bad' ? 'diamond' : undefined} />
                    <span className="min-w-0">{item.text}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}

function ConnectionBanner(): ReactNode {
  const { state } = useLive();
  const { t } = useI18n();
  if (state.connection === 'open') return null;
  return (
    <div role="alert" className="notice flex items-center gap-2 mx-3 mt-2 rounded-2xl tint-warn px-4 py-2 text-warn">
      <WifiOff aria-hidden className="size-4 shrink-0" />
      <p className="text-sm">{state.connection === 'connecting' ? t.shell.connecting : t.shell.connectionLost}</p>
    </div>
  );
}

// The volume of the data folder: read when the shell appears and once a minute while the tab is visible
function useDisk(): DiskInfo | null {
  const [disk, setDisk] = useState<DiskInfo | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const load = useCallback(async (): Promise<void> => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const info = await systemApi.disk(controller.signal);
      if (!controller.signal.aborted && typeof info?.totalBytes === 'number' && typeof info.freeBytes === 'number' && info.totalBytes > 0) setDisk(info);
    } catch {
      // the block is optional: without an answer it is not shown
    }
  }, []);
  useEffect(() => {
    void load();
    return () => abortRef.current?.abort();
  }, [load]);
  useVisibleInterval(() => void load(), DISK_REFRESH_MS);
  return disk;
}

function StorageBlock(): ReactNode {
  const { t } = useI18n();
  const { state } = useLive();
  const { nameOf } = useGames();
  const disk = useDisk();
  const [open, setOpen] = useState(false);
  if (disk === null || disk.totalBytes === null || disk.freeBytes === null) return null;
  const used = Math.min(100, Math.max(0, ((disk.totalBytes - disk.freeBytes) / disk.totalBytes) * 100));
  const rows = (Array.isArray(disk.backups) ? disk.backups : []).flatMap((entry) => {
    const server = (state.servers ?? []).find((candidate) => candidate.id === entry.serverId);
    return server === undefined || entry.bytes <= 0 ? [] : [{ ...entry, server }];
  });
  return (
    <div className="flex flex-col gap-1.5 px-2.5 py-2">
      <p className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="text-xs text-faint">{t.shell.spaceLeft}</span>
        <span className="num text-sm font-semibold">{t.shell.spaceOf(formatBytes(disk.freeBytes), formatBytes(disk.totalBytes))}</span>
      </p>
      <ProgressBar percent={used} label={t.shell.diskUsed} />
      <button type="button" className="min-h-6 cursor-pointer self-start rounded-sm text-xs font-medium text-ink underline underline-offset-3" onClick={() => setOpen(true)}>
        {t.shell.freeUpSpace}
      </button>
      <Dialog open={open} title={t.shell.freeUpSpace} onClose={() => setOpen(false)}>
        <p className="text-dim">{t.shell.freeUpIntro}</p>
        {rows.length === 0 ? (
          <p className="hint">{t.shell.freeUpNone}</p>
        ) : (
          <ul className="flex flex-col gap-1">
            {rows.map(({ server, bytes, count }) => (
              <li key={server.id}>
                <Link
                  to={serverPath(server.id, 'backups')}
                  onClick={() => setOpen(false)}
                  {...preloadOnHover(() => preloadServer('backups', server.game))}
                  className="flex items-center gap-3 rounded-lg p-2 text-ink no-underline hover:bg-hover"
                >
                  <GameTile game={server.game} size="sm" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{server.name}</span>
                    <span className="block truncate text-xs text-faint">
                      {nameOf(server.game)} · {t.shell.freeUpBackups(count)}
                    </span>
                  </span>
                  <span className="num shrink-0 font-medium">{formatBytes(bytes)}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
        <p className="hint">
          {t.shell.freeUpJava}{' '}
          <Link to="/system" onClick={() => setOpen(false)}>
            {t.shell.system}
          </Link>
        </p>
      </Dialog>
    </div>
  );
}

function ServerList(): ReactNode {
  const { route } = useRouter();
  const { state, statusFor } = useLive();
  const { nameOf } = useGames();
  const { t } = useI18n();
  const servers = state.servers ?? [];
  if (servers.length === 0) return <p className="px-2.5 py-1 hint">{state.servers === null ? t.shell.loadingServers : t.shell.noServers}</p>;
  // one group per game, in the order of the games page, so that equal names are told apart
  return (
    <div className="flex flex-col gap-2">
      {GAME_ORDER.filter((game) => servers.some((server) => server.game === game)).map((game) => (
        <div key={game} role="group" aria-label={t.games.groupLabel(nameOf(game))}>
          <h3 className="flex items-center gap-2 px-2.5 py-1 text-xs font-medium text-faint">
            <GameTile game={game} size="sm" />
            <span className="truncate">{GAME_LOOK[game].shortName}</span>
          </h3>
          <ul className="flex flex-col gap-0.5">
            {servers
              .filter((server) => server.game === game)
              .map((server) => {
                const active = route.name === 'server' && route.id === server.id;
                return (
                  <li key={server.id}>
                    <Link
                      to={serverPath(server.id)}
                      aria-current={active ? 'page' : undefined}
                      // the state in words: for a pointer as a tooltip, for a screen reader as the description of the link
                      title={`${server.name}: ${displayState(server, statusFor(server)).label}`}
                      {...preloadOnHover(() => preloadServer('overview', server.game))}
                      className="nav-link"
                    >
                      <StatusLed server={server} status={statusFor(server)} />
                      <span className="truncate">{server.name}</span>
                    </Link>
                  </li>
                );
              })}
          </ul>
        </div>
      ))}
    </div>
  );
}

function Sidebar({ attention }: { attention: number }): ReactNode {
  const { route } = useRouter();
  const { t } = useI18n();
  const { state } = useLive();
  const { isOwner, servers: scope } = useAuth();
  const [serversOpen, setServersOpen] = useState(() => readFlag(KEY_SERVERS_OPEN, true));
  const subId = useId();
  const isNew = route.name === 'new' || route.name === 'new-game' || route.name === 'new-world';
  const onServer = route.name === 'server';
  const list = useRef<HTMLDivElement | null>(null);
  const edges = useScrollEdges(list);
  const glide = useGlide<HTMLElement>();
  const serverId = route.name === 'server' ? route.id : null;
  const serverCount = state.servers?.length ?? 0;

  // the server that is open must not sit behind the edge of the list; only this box moves, not the page
  useEffect(() => {
    if (!serversOpen) return;
    const box = list.current;
    const current = box?.querySelector('[aria-current="page"]');
    if (serverId === null || box === null || current === null || current === undefined) return;
    const outer = box.getBoundingClientRect();
    const inner = current.getBoundingClientRect();
    if (inner.bottom > outer.bottom - FADE_PX) box.scrollTop += inner.bottom - outer.bottom + FADE_PX;
    else if (inner.top < outer.top + FADE_PX) box.scrollTop -= outer.top + FADE_PX - inner.top;
  }, [serverId, serverCount, serversOpen]);
  return (
    <div className="flex min-h-0 flex-1 flex-col short:overflow-y-auto">
      <div ref={list} data-above={edges.above} data-below={edges.below} className="scroll-fade min-h-0 flex-1 overflow-y-auto p-2.5 short:flex-none short:overflow-visible">
        <nav ref={glide} aria-label={t.shell.mainNavigation} className="glide flex flex-col gap-0.5">
          <Link to="/" className="nav-link" aria-current={route.name === 'overview' ? 'page' : undefined}>
            <LayoutGrid aria-hidden className="size-4 shrink-0" />
            {t.shell.overview}
          </Link>
          {isOwner ? (
            <Link to="/new" className="nav-link" aria-current={isNew ? 'page' : undefined}>
              <Plus aria-hidden className="size-4 shrink-0" />
              {t.shell.newServer}
            </Link>
          ) : null}
          <Link to="/games" className="nav-link" aria-current={route.name === 'games' ? 'page' : undefined}>
            <Gamepad2 aria-hidden className="size-4 shrink-0" />
            {t.games.nav}
          </Link>
          {scope === null ? (
            <Link to="/usage" className="nav-link" aria-current={route.name === 'usage' ? 'page' : undefined}>
              <Activity aria-hidden className="size-4 shrink-0" />
              {t.usage.nav}
            </Link>
          ) : null}
          <Link to="/system" className="nav-link" aria-current={route.name === 'system' ? 'page' : undefined}>
            {isOwner ? <Settings aria-hidden className="size-4 shrink-0" /> : <User aria-hidden className="size-4 shrink-0" />}
            {isOwner ? t.shell.system : t.accounts.page.nav}
          </Link>
          {/* last, because it grows: the pages above stay in view however many servers there are */}
          <button
            type="button"
            className={cx('nav-link mt-1', onServer && 'text-ink')}
            aria-expanded={serversOpen}
            aria-controls={subId}
            onClick={() => {
              writeFlag(KEY_SERVERS_OPEN, !serversOpen);
              setServersOpen(!serversOpen);
            }}
          >
            <Server aria-hidden className="size-4 shrink-0" />
            {t.shell.servers}
            <span className="ml-auto flex items-center gap-2">
              {attention === 0 ? null : (
                <span title={t.shell.needAttention(attention)} className="num grid size-5 place-items-center rounded-full bg-bad-strong text-[11px] font-semibold leading-none text-white">
                  <span aria-hidden>{attention > 9 ? '9+' : attention}</span>
                  <span className="sr-only">{t.shell.needAttention(attention)}</span>
                </span>
              )}
              <ChevronDown aria-hidden className={cx('size-4 transition-transform duration-(--dur-base) ease-(--ease)', serversOpen && 'rotate-180')} />
            </span>
          </button>
          <div id={subId} hidden={!serversOpen} className="fold py-1 pl-3">
            <ServerList />
          </div>
        </nav>
      </div>
      <div className="shrink-0 border-t border-line p-2.5">
        <StorageBlock />
        <nav aria-label={t.shell.helpNavigation} className="grid grid-cols-2 gap-0.5">
          <a href={`${REPO_URL}#readme`} target="_blank" rel="noreferrer" className="nav-link">
            <BookOpen aria-hidden className="size-4 shrink-0" />
            {t.shell.docs}
          </a>
          <a href={`${REPO_URL}/issues`} target="_blank" rel="noreferrer" className="nav-link">
            <LifeBuoy aria-hidden className="size-4 shrink-0" />
            {t.shell.help}
          </a>
        </nav>
        <details className="group">
          <summary className="nav-link list-none text-xs [&::-webkit-details-marker]:hidden">
            <Scale aria-hidden className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 leading-snug">{t.common.disclaimerShort}</span>
            <ChevronDown aria-hidden className="size-4 shrink-0 rotate-180 transition-transform duration-(--dur-base) ease-(--ease) group-open:rotate-0" />
          </summary>
          <Disclaimer className="px-2.5 pt-1 pb-1.5" />
        </details>
      </div>
    </div>
  );
}

export function AppShell({ children }: { children: ReactNode }): ReactNode {
  const { visit } = useRouter();
  const { authRequired, logout, isOwner, name } = useAuth();
  const { t } = useI18n();
  const { theme, toggle: toggleTheme } = useTheme();
  const attention = useAttention();
  const isDesktop = useIsDesktop();
  const [collapsed, setCollapsed] = useState(() => readFlag(KEY_COLLAPSED, false));
  const [mobileOpen, setMobileOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const openSearch = useCallback(() => setSearchOpen(true), []);
  const closeSearch = useCallback(() => setSearchOpen(false), []);
  const sidebarShown = isDesktop ? !collapsed : mobileOpen;

  // a navigation closes the menu that slid in over the content
  useEffect(() => setMobileOpen(false), [visit]);
  useEffect(() => {
    if (isDesktop || !mobileOpen) return;
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') setMobileOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isDesktop, mobileOpen]);

  const toggleSidebar = (): void => {
    if (isDesktop) {
      writeFlag(KEY_COLLAPSED, !collapsed);
      setCollapsed(!collapsed);
    } else setMobileOpen(!mobileOpen);
  };

  return (
    <div className="relative h-dvh overflow-hidden">
      <header className="glass-bar absolute inset-x-2 top-2 z-30 flex h-14 items-center rounded-full px-1 sm:gap-3 sm:px-3">
        <button type="button" className="icon-btn" aria-label={t.shell.toggleMenu} aria-expanded={sidebarShown} aria-controls={SIDEBAR_ID} onClick={toggleSidebar}>
          <Menu aria-hidden className="size-5" />
        </button>
        <Brand />
        <ShellSearch open={searchOpen} onOpen={openSearch} onClose={closeSearch} />
        <div className="ml-auto flex shrink-0 items-center sm:gap-2">
          <button type="button" className="icon-btn md:hidden" aria-label={t.shell.openSearch} onClick={openSearch}>
            <Search aria-hidden className="size-4" />
          </button>
          {isOwner ? (
            <Link to="/new" className="btn btn-sm" aria-label={t.shell.newServer}>
              <Plus aria-hidden className="size-3.5 shrink-0" />
              <span className="hidden sm:inline">{t.shell.newServer}</span>
            </Link>
          ) : null}
          <div className="flex items-center gap-0.5">
            <button type="button" className="icon-btn" aria-label={theme === 'dark' ? t.shell.themeToLight : t.shell.themeToDark} onClick={toggleTheme}>
              <IconSwap id={theme}>{theme === 'dark' ? <Sun aria-hidden className="size-4" /> : <Moon aria-hidden className="size-4" />}</IconSwap>
            </button>
            <NotificationBell items={attention.items} />
          </div>
          {authRequired ? (
            <>
              <span role="img" aria-label={name === null ? t.shell.signedIn : t.shell.signedInAs(name)} title={name ?? undefined} className="hidden size-7 shrink-0 place-items-center glass-tile rounded-full sm:grid">
                <User aria-hidden className="size-4" />
              </span>
              {name === null ? null : <span className="hidden max-w-32 truncate text-sm text-dim md:inline">{name}</span>}
              <button type="button" className="btn btn-sm btn-ghost hidden sm:inline-flex" onClick={() => void logout()}>
                {t.shell.logout}
              </button>
              <button type="button" className="icon-btn sm:hidden" aria-label={t.shell.logout} onClick={() => void logout()}>
                <LogOut aria-hidden className="size-4" />
              </button>
            </>
          ) : null}
        </div>
      </header>

      <div className="flex h-full min-w-0">
        {!isDesktop && mobileOpen ? <button type="button" aria-label={t.shell.closeMenu} className="scrim fixed inset-0 z-10 cursor-default border-0 bg-(--glass-scrim)" onClick={() => setMobileOpen(false)} /> : null}
        <aside
          id={SIDEBAR_ID}
          inert={!sidebarShown}
          className={cx(
            'glass-bar w-64 flex-col rounded-2xl',
            isDesktop
              ? cx('z-10 mt-18 mb-2 ml-2 shrink-0', collapsed ? 'hidden' : 'flex')
              : cx('glass-bar-over fixed bottom-2 left-2 top-18 z-20 flex max-w-[85vw] transition-transform duration-(--dur-move) ease-(--ease) motion-reduce:transition-none', mobileOpen ? 'translate-x-0' : '-translate-x-[110%]'),
          )}
        >
          {/* collapsed beside the content there is nothing to show; off screen on a phone it stays, so it can slide in */}
          {isDesktop && collapsed ? null : <Sidebar attention={attention.servers} />}
        </aside>

        {/* the frame fills the window; only this column scrolls, behind the navbar and beside the sidebar. Isolated, so that
            nothing in a page, like a sticky bar, comes to lie above the open menu and its scrim */}
        <div id={SCROLL_ID} className="app-scroll isolate flex min-w-0 flex-1 flex-col overflow-y-auto">
          <ConnectionBanner />
          {isOwner ? <UpdateBanner /> : null}
          <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-5 sm:px-6 lg:pb-8">{children}</main>
          {/* the sidebar carries the disclaimer; where it is not on screen, the foot of the page does */}
          {sidebarShown && isDesktop ? null : (
            <footer className="border-t border-line px-4 py-3 sm:px-6">
              <Disclaimer />
            </footer>
          )}
        </div>
      </div>
    </div>
  );
}
