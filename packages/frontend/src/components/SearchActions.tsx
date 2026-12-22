import { Archive, Moon, Play, Plus, RotateCw, Search, Square, Sun, Terminal, Upload, X, type LucideIcon } from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { useGames } from '../games/GamesProvider';
import { renderOptionalRef, useI18n } from '../i18n';
import { ApiError } from '../lib/api';
import { backupsApi } from '../lib/endpoints';
import { leaving } from '../lib/motion';
import { SYSTEM_TABS, serverPath, systemPath, useRouter } from '../lib/router';
import {
  canRunGeneralAction,
  canRunServerAction,
  matchSearch,
  playerCountOf,
  type GeneralActionKind,
  type SearchItem,
  type SearchLabels,
  type SearchPage,
  type SearchServer,
  type ServerActionKind,
} from '../lib/searchActions';
import type { Theme } from '../lib/theme';
import type { ServerView } from '../lib/types';
import { useLive } from '../live/LiveProvider';
import { Dialog } from './Dialog';
import { executeServerAction, type ActionWarning } from './ServerActions';
import { StatusLed } from './status';
import { Button, ErrorNotice, Notice, cx } from './ui';

type SearchNotice =
  | { kind: 'info'; text: string }
  | { kind: 'warnings'; warnings: ActionWarning[] }
  | { kind: 'error'; label: string; error: unknown };

interface PlayersConfirm {
  action: 'stop' | 'restart';
  serverId: string;
  serverName: string;
  label: string;
  playerCount: number;
  playerNames: string[];
}

interface BackupRestartConfirm {
  serverId: string;
  serverName: string;
  label: string;
}

export interface SearchActionsController {
  run: (item: SearchItem) => void;
  announceStateChanged: (serverName: string) => void;
  notice: SearchNotice | null;
  dismissNotice: () => void;
  playersConfirm: PlayersConfirm | null;
  backupRestart: BackupRestartConfirm | null;
  confirmBusy: boolean;
  confirmPlayersAction: () => void;
  cancelPlayersConfirm: () => void;
  confirmBackupRestart: () => void;
  cancelBackupRestart: () => void;
}

export function useSearchActions({ theme, onToggleTheme }: { theme: Theme; onToggleTheme: () => void }): SearchActionsController {
  const { t } = useI18n();
  const { state, statusFor, awaitStatus } = useLive();
  const { role, servers: allowedServers } = useAuth();
  const { navigate } = useRouter();
  const [notice, setNotice] = useState<SearchNotice | null>(null);
  const [playersConfirm, setPlayersConfirm] = useState<PlayersConfirm | null>(null);
  const [backupRestart, setBackupRestart] = useState<BackupRestartConfirm | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  // Prevents a double Enter or rapid repeat trigger from sending the same API call twice.
  const inFlight = useRef<Set<string>>(new Set());
  // Keeps the newest live data and rights available to async handlers and confirmation dialogs.
  const latest = useRef({ servers: state.servers, statusFor, role, allowedServers, theme });
  latest.current = { servers: state.servers, statusFor, role, allowedServers, theme };

  const resolveServer = useCallback((serverId: string) => {
    const current = latest.current;
    if (current.allowedServers !== null && !current.allowedServers.includes(serverId)) return null;
    const server = current.servers?.find((candidate) => candidate.id === serverId);
    if (server === undefined) return null;
    return { server, status: current.statusFor(server), role: current.role };
  }, []);

  const announceStateChanged = useCallback(
    (serverName: string): void => {
      setNotice({ kind: 'info', text: t.shell.searchActions.stateChanged(serverName) });
    },
    [t],
  );

  const runServerPowerAction = useCallback(
    async (action: 'start' | 'stop' | 'restart', serverId: string, serverName: string, label: string): Promise<void> => {
      const lockKey = `${action}:${serverId}`;
      if (inFlight.current.has(lockKey)) return;
      const live = resolveServer(serverId);
      if (live === null || !canRunServerAction(action, { installState: live.server.installState, state: live.status.state }, live.role)) {
        setNotice({ kind: 'info', text: t.shell.searchActions.stateChanged(serverName) });
        return;
      }
      inFlight.current.add(lockKey);
      try {
        const result = await executeServerAction(serverId, action, awaitStatus);
        if (result.warnings.length > 0) {
          setNotice({ kind: 'warnings', warnings: result.warnings });
        } else {
          const text =
            action === 'start'
              ? t.shell.searchActions.started(serverName)
              : action === 'stop'
                ? t.shell.searchActions.stopped(serverName)
                : t.shell.searchActions.restarted(serverName);
          setNotice({ kind: 'info', text });
        }
      } catch (error) {
        setNotice({ kind: 'error', label, error });
      } finally {
        inFlight.current.delete(lockKey);
      }
    },
    [awaitStatus, resolveServer, t],
  );

  const runBackup = useCallback(
    async (serverId: string, serverName: string, label: string, restart: boolean): Promise<void> => {
      const lockKey = `backup:${serverId}`;
      if (inFlight.current.has(lockKey)) return;
      const live = resolveServer(serverId);
      if (live === null || !canRunServerAction('backup', { installState: live.server.installState, state: live.status.state }, live.role)) {
        setNotice({ kind: 'info', text: t.shell.searchActions.stateChanged(serverName) });
        return;
      }
      inFlight.current.add(lockKey);
      try {
        await backupsApi.create(serverId, undefined, restart);
        setNotice({ kind: 'info', text: t.shell.searchActions.backupStarted(serverName) });
      } catch (error) {
        if (!restart && error instanceof ApiError && error.code === 'BACKUP_NEEDS_STOP') {
          setBackupRestart({ serverId, serverName, label });
        } else {
          setNotice({ kind: 'error', label, error });
        }
      } finally {
        inFlight.current.delete(lockKey);
      }
    },
    [resolveServer, t],
  );

  const run = useCallback(
    (item: SearchItem): void => {
      switch (item.kind) {
        case 'server':
        case 'page':
          navigate(item.to);
          return;
        case 'general-action': {
          if (!canRunGeneralAction(item.action, latest.current.role)) return;
          switch (item.action) {
            case 'new-server':
              navigate('/new');
              return;
            case 'import-world':
              navigate('/new/world');
              return;
            case 'toggle-theme': {
              const nextTheme: Theme = latest.current.theme === 'dark' ? 'light' : 'dark';
              onToggleTheme();
              setNotice({
                kind: 'info',
                text: nextTheme === 'light' ? t.shell.searchActions.themeChangedLight : t.shell.searchActions.themeChangedDark,
              });
              return;
            }
          }
        }
        case 'server-action': {
          const live = resolveServer(item.serverId);
          if (live === null || !canRunServerAction(item.action, { installState: live.server.installState, state: live.status.state }, live.role)) {
            setNotice({ kind: 'info', text: t.shell.searchActions.stateChanged(item.serverName) });
            return;
          }
          if (item.action === 'console') {
            navigate(serverPath(item.serverId, 'console'));
            return;
          }
          if (item.action === 'backup') {
            void runBackup(item.serverId, item.serverName, item.label, false);
            return;
          }
          if (item.action === 'stop' || item.action === 'restart') {
            const players = playerCountOf(live.status);
            if (players > 0) {
              setPlayersConfirm({
                action: item.action,
                serverId: item.serverId,
                serverName: item.serverName,
                label: item.label,
                playerCount: players,
                playerNames: live.status.players,
              });
              return;
            }
          }
          void runServerPowerAction(item.action, item.serverId, item.serverName, item.label);
        }
      }
    },
    [navigate, onToggleTheme, resolveServer, runBackup, runServerPowerAction, t],
  );

  const confirmPlayersAction = useCallback((): void => {
    if (playersConfirm === null || confirmBusy) return;
    const target = playersConfirm;
    setConfirmBusy(true);
    void runServerPowerAction(target.action, target.serverId, target.serverName, target.label).finally(() => {
      setConfirmBusy(false);
      setPlayersConfirm(null);
    });
  }, [confirmBusy, playersConfirm, runServerPowerAction]);

  const confirmBackupRestart = useCallback((): void => {
    if (backupRestart === null || confirmBusy) return;
    const target = backupRestart;
    setConfirmBusy(true);
    void runBackup(target.serverId, target.serverName, target.label, true).finally(() => {
      setConfirmBusy(false);
      setBackupRestart(null);
    });
  }, [backupRestart, confirmBusy, runBackup]);

  const dismissNotice = useCallback(() => setNotice(null), []);
  const cancelPlayersConfirm = useCallback(() => {
    if (!confirmBusy) setPlayersConfirm(null);
  }, [confirmBusy]);
  const cancelBackupRestart = useCallback(() => {
    if (!confirmBusy) setBackupRestart(null);
  }, [confirmBusy]);

  return {
    run,
    announceStateChanged,
    notice,
    dismissNotice,
    playersConfirm,
    backupRestart,
    confirmBusy,
    confirmPlayersAction,
    cancelPlayersConfirm,
    confirmBackupRestart,
    cancelBackupRestart,
  };
}

export function SearchActionNotice({ controller }: { controller: SearchActionsController }): ReactNode {
  const { t } = useI18n();
  const { notice, dismissNotice } = controller;
  if (notice === null) return null;
  const dismiss = (
    <Button size="sm" variant="ghost" onClick={dismissNotice}>
      {t.common.close}
    </Button>
  );
  return (
    <div className="mx-auto w-full max-w-6xl px-4 pt-3 sm:px-6">
      {notice.kind === 'error' ? (
        <ErrorNotice error={notice.error} title={t.shell.searchActions.actionFailed(notice.label)} action={dismiss} />
      ) : notice.kind === 'warnings' ? (
        <Notice tone="warn" title={t.overview.actions.startNotes} action={dismiss}>
          <ul className="list-disc pl-5">
            {notice.warnings.map((warning, index) => (
              <li key={`${index}-${warning.text}`}>{renderOptionalRef(warning.ref, t, warning.text)}</li>
            ))}
          </ul>
        </Notice>
      ) : (
        <Notice tone="info" action={dismiss}>
          <p>{notice.text}</p>
        </Notice>
      )}
    </div>
  );
}

export function SearchActionDialogs({ controller }: { controller: SearchActionsController }): ReactNode {
  const { t } = useI18n();
  const { playersConfirm, backupRestart, confirmBusy, confirmPlayersAction, cancelPlayersConfirm, confirmBackupRestart, cancelBackupRestart } = controller;
  return (
    <>
      <Dialog
        open={playersConfirm !== null}
        title={
          playersConfirm === null
            ? ''
            : playersConfirm.action === 'stop'
              ? t.shell.searchActions.confirmStopTitle(playersConfirm.serverName)
              : t.shell.searchActions.confirmRestartTitle(playersConfirm.serverName)
        }
        onClose={cancelPlayersConfirm}
        footer={
          <>
            <Button onClick={cancelPlayersConfirm} disabled={confirmBusy}>
              {t.common.cancel}
            </Button>
            <Button
              variant="primary"
              icon={playersConfirm?.action === 'restart' ? RotateCw : Square}
              loading={confirmBusy}
              onClick={confirmPlayersAction}
            >
              {playersConfirm?.action === 'restart' ? t.overview.actions.restart : t.overview.actions.stop}
            </Button>
          </>
        }
      >
        {playersConfirm === null ? null : (
          <>
            <p>
              {playersConfirm.action === 'stop'
                ? t.shell.searchActions.confirmStopBody(t.overview.playersOnline(playersConfirm.playerCount))
                : t.shell.searchActions.confirmRestartBody(t.overview.playersOnline(playersConfirm.playerCount))}
            </p>
            {playersConfirm.playerNames.length === 0 ? null : <p className="hint">{playersConfirm.playerNames.join(', ')}</p>}
          </>
        )}
      </Dialog>

      <Dialog
        open={backupRestart !== null}
        title={t.backups.main.restartDialog.title}
        onClose={cancelBackupRestart}
        footer={
          <>
            <Button onClick={cancelBackupRestart} disabled={confirmBusy}>
              {t.common.cancel}
            </Button>
            <Button variant="primary" icon={Archive} loading={confirmBusy} onClick={confirmBackupRestart}>
              {t.backups.main.restartDialog.confirm}
            </Button>
          </>
        }
      >
        <p>{t.backups.main.restartDialog.body}</p>
      </Dialog>
    </>
  );
}

function hasOpenModal(): boolean {
  return document.querySelector('dialog[open], [aria-modal="true"]') !== null;
}

const isApplePlatform = (): boolean => typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);

const SERVER_ACTION_ICON: Record<ServerActionKind, LucideIcon> = {
  start: Play,
  stop: Square,
  restart: RotateCw,
  backup: Archive,
  console: Terminal,
};

function generalActionIcon(action: GeneralActionKind, theme: Theme): LucideIcon {
  switch (action) {
    case 'new-server':
      return Plus;
    case 'import-world':
      return Upload;
    case 'toggle-theme':
      return theme === 'dark' ? Sun : Moon;
  }
}

interface ShellSearchProps {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  theme: Theme;
  onRun: (item: SearchItem) => void;
  onStateChanged: (serverName: string) => void;
}

interface PinnedOption {
  query: string;
  key: string;
  serverName: string | null;
}

const canAutoHighlight = (entry: SearchItem): boolean => entry.kind !== 'server-action' || entry.explicitTarget;

// Finds servers, actions and pages. On narrow screens it covers the navbar while `open`.
export function ShellSearch({ open, onOpen, onClose, theme, onRun, onStateChanged }: ShellSearchProps): ReactNode {
  const { t } = useI18n();
  const { state, statusFor } = useLive();
  const { nameOf } = useGames();
  const { isOwner, role, servers: scope } = useAuth();
  const [query, setQuery] = useState('');
  const [focused, setFocused] = useState(false);
  // Tracks the highlighted option by key for the current query so a live state change never shifts Enter onto another action.
  const [pinned, setPinned] = useState<PinnedOption | null>(null);
  const root = useRef<HTMLDivElement | null>(null);
  const input = useRef<HTMLInputElement | null>(null);
  // Synchronous guard against double Enter before React flushes the cleared query.
  const submitted = useRef(false);
  const listId = useId();
  const shortcutHint = isApplePlatform() ? t.shell.searchShortcutMac : t.shell.searchShortcut;

  useEffect(() => {
    if (open) {
      submitted.current = false;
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
      submitted.current = false;
      if (!open) onOpen();
      input.current?.focus();
      input.current?.select();
    };
    document.addEventListener('keydown', onGlobalKey);
    return () => document.removeEventListener('keydown', onGlobalKey);
  }, [open, onOpen]);

  const serversById = useMemo(() => {
    const map = new Map<string, ServerView>();
    for (const server of state.servers ?? []) map.set(server.id, server);
    return map;
  }, [state.servers]);

  const searchServers = useMemo<SearchServer[]>(
    () =>
      (state.servers ?? []).map((server) => ({
        id: server.id,
        name: server.name,
        game: server.game,
        gameName: nameOf(server.game),
        installState: server.installState,
        state: statusFor(server).state,
      })),
    [state.servers, nameOf, statusFor],
  );

  const pages = useMemo<SearchPage[]>(
    () => [
      { key: 'overview', label: t.shell.overview, detail: '', to: '/' },
      { key: 'games', label: t.games.nav, detail: '', to: '/games' },
      ...(scope === null ? [{ key: 'usage', label: t.usage.nav, detail: '', to: '/usage' }] : []),
      { key: 'system', label: isOwner ? t.shell.system : t.accounts.page.nav, detail: '', to: '/system' },
      // the first one is the System page itself
      ...(isOwner ? SYSTEM_TABS.slice(1).map((tab) => ({ key: `system-${tab}`, label: t.system.tabs[tab], detail: t.shell.system, to: systemPath(tab) })) : []),
    ],
    [t, isOwner, scope],
  );

  const labels = useMemo<SearchLabels>(
    () => ({
      groups: t.shell.searchGroups,
      serverActions: {
        start: t.shell.searchActions.start,
        stop: t.shell.searchActions.stop,
        restart: t.shell.searchActions.restart,
        backup: t.shell.searchActions.backup,
        console: t.shell.searchActions.console,
      },
      forServer: t.shell.searchActions.forServer,
      generalActions: {
        newServer: t.shell.newServer,
        importWorld: t.overview.importWorld,
        themeToLight: t.shell.themeToLight,
        themeToDark: t.shell.themeToDark,
      },
    }),
    [t],
  );

  const { groups, flat } = useMemo(
    () =>
      matchSearch({
        query,
        servers: searchServers,
        pages,
        role,
        allowedServers: scope,
        theme,
        labels,
      }),
    [query, searchServers, pages, role, scope, theme, labels],
  );

  const needle = query.trim();
  const showResults = focused && needle !== '';

  const indexByKey = useMemo(() => {
    const map = new Map<string, number>();
    flat.forEach((entry, index) => map.set(entry.key, index));
    return map;
  }, [flat]);

  const pin = useCallback(
    (entry: SearchItem): void => {
      setPinned({ query, key: entry.key, serverName: entry.kind === 'server-action' ? entry.serverName : null });
    },
    [query],
  );

  const defaultEntry = useMemo(() => flat.find(canAutoHighlight), [flat]);
  const defaultIndex = defaultEntry === undefined ? -1 : (indexByKey.get(defaultEntry.key) ?? -1);
  const pinnedForQuery = pinned !== null && pinned.query === query ? pinned : null;
  const current = pinnedForQuery !== null ? (indexByKey.get(pinnedForQuery.key) ?? -1) : defaultIndex;
  const activeEntry = current >= 0 ? flat[current] : undefined;

  useEffect(() => {
    if (!showResults) {
      setPinned(null);
      return;
    }
    if (pinnedForQuery === null && defaultEntry !== undefined) {
      pin(defaultEntry);
    }
  }, [showResults, pinnedForQuery, defaultEntry, pin]);

  // Close the list on a tap or click outside, so mobile taps inside the list are never lost to blur.
  useEffect(() => {
    if (!showResults) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (root.current !== null && !root.current.contains(event.target as Node)) setFocused(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [showResults]);

  useEffect(() => {
    if (!showResults || current < 0) return;
    document.getElementById(`${listId}-${current}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [showResults, current, listId]);

  const resetAndClose = (): void => {
    setQuery('');
    setPinned(null);
    setFocused(false);
    onClose();
    input.current?.blur();
  };

  const select = (entry: SearchItem): void => {
    if (submitted.current) return;
    submitted.current = true;
    resetAndClose();
    onRun(entry);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown' && flat.length > 0) {
      event.preventDefault();
      const next = current < 0 ? 0 : (current + 1) % flat.length;
      const target = flat[next];
      if (target !== undefined) pin(target);
    } else if (event.key === 'ArrowUp' && flat.length > 0) {
      event.preventDefault();
      const next = current < 0 ? flat.length - 1 : (current - 1 + flat.length) % flat.length;
      const target = flat[next];
      if (target !== undefined) pin(target);
    } else if (event.key === 'Enter') {
      if (!showResults || needle === '') return;
      if (event.repeat || submitted.current) {
        event.preventDefault();
        return;
      }
      if (activeEntry !== undefined) {
        event.preventDefault();
        select(activeEntry);
      } else if (pinnedForQuery !== null && pinnedForQuery.serverName !== null) {
        event.preventDefault();
        submitted.current = true;
        const { serverName } = pinnedForQuery;
        resetAndClose();
        onStateChanged(serverName);
      }
    } else if (event.key === 'Escape') {
      if (query !== '') {
        setQuery('');
        setPinned(null);
        submitted.current = false;
      } else {
        setFocused(false);
        onClose();
        input.current?.blur();
      }
    }
  };

  const renderIcon = (entry: SearchItem): ReactNode => {
    if (entry.kind === 'server') {
      const server = serversById.get(entry.serverId);
      return server === undefined ? null : <StatusLed server={server} status={statusFor(server)} />;
    }
    if (entry.kind === 'server-action') {
      const Icon = SERVER_ACTION_ICON[entry.action];
      return <Icon aria-hidden className="size-4 shrink-0" />;
    }
    if (entry.kind === 'general-action') {
      const Icon = generalActionIcon(entry.action, theme);
      return <Icon aria-hidden className="size-4 shrink-0" />;
    }
    return null;
  };

  return (
    <div
      ref={root}
      className={cx(
        open ? 'absolute inset-0 z-10 flex rounded-full bg-panel px-3' : 'hidden',
        'items-center gap-2 md:static md:z-auto md:flex md:min-w-0 md:max-w-sm md:flex-1 md:bg-transparent md:px-0',
      )}
    >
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
          aria-activedescendant={showResults && activeEntry !== undefined ? `${listId}-${current}` : undefined}
          placeholder={t.shell.searchPlaceholder}
          value={query}
          onChange={(event) => {
            submitted.current = false;
            setQuery(event.target.value);
            setPinned(null);
          }}
          onFocus={() => {
            submitted.current = false;
            setFocused(true);
          }}
          onBlur={(event) => {
            if (root.current?.contains(event.relatedTarget) === true) return;
            setFocused(false);
          }}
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
          <div
            ref={leaving}
            id={listId}
            role="listbox"
            tabIndex={-1}
            aria-label={t.shell.searchResults}
            className="menu-pop glass-float absolute inset-x-0 top-full z-40 mt-2 max-h-[min(24rem,calc(100dvh-5rem))] overflow-y-auto rounded-xl p-1.5"
          >
            {flat.length === 0 ? (
              <p className="p-2 text-sm text-faint">{t.shell.searchNoResults}</p>
            ) : (
              groups.map((group) => {
                const headingId = `${listId}-group-${group.id}`;
                return (
                  <div key={group.id} role="group" aria-labelledby={headingId} className="not-first:mt-1.5">
                    <div id={headingId} role="presentation" className="px-2 py-1 text-xs font-medium text-faint">
                      {group.label}
                    </div>
                    {group.items.map((entry) => {
                      const index = indexByKey.get(entry.key) ?? 0;
                      const selected = index === current;
                      return (
                        <div
                          key={entry.key}
                          id={`${listId}-${index}`}
                          role="option"
                          aria-selected={selected}
                          // keeps focus in the input on mouse clicks; touch taps stay inside root via tabIndex={-1}
                          onMouseDown={(event) => event.preventDefault()}
                          onMouseEnter={() => pin(entry)}
                          onClick={() => select(entry)}
                          className={cx(
                            'search-option flex cursor-pointer items-center justify-between gap-3 rounded-md px-2.5 py-2 text-sm',
                            selected ? 'bg-hover text-ink' : 'text-dim',
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            {renderIcon(entry)}
                            <span className="truncate font-medium">{entry.label}</span>
                          </span>
                          {entry.detail === '' ? null : <span className="shrink-0 text-xs text-faint">{entry.detail}</span>}
                        </div>
                      );
                    })}
                  </div>
                );
              })
            )}
          </div>
        ) : null}
      </div>
      <button type="button" className="icon-btn md:hidden" aria-label={t.shell.closeSearch} onClick={onClose}>
        <X aria-hidden className="size-4" />
      </button>
    </div>
  );
}
