import { ChevronRight } from 'lucide-react';
import { useEffect, useRef, type ReactNode } from 'react';
import { Notice } from '../../components/ui';
import { useGames } from '../../games/GamesProvider';
import { GAME_UI, preloadServerTab } from '../../games/ui';
import { renderOptionalRef, useI18n } from '../../i18n';
import { hasProblem } from '../../lib/diagnosis';
import { backupsApi, consoleApi, systemApi } from '../../lib/endpoints';
import { formatBytes, formatDateTime, formatDuration, formatMb } from '../../lib/format';
import { serverMemoryLimit } from '../../lib/limits';
import { Link, serverPath, type ServerTab } from '../../lib/router';
import type { RuntimeStatus, ServerView } from '../../lib/types';
import { useQuery } from '../../lib/useQuery';
import { useLive } from '../../live/LiveProvider';
import { preloadOnHover } from '../preload';
import { CrashPanel } from './CrashPanel';

const RECENT_LINES = 8;

function Stat({ label, title, children }: { label: string; title?: string; children: ReactNode }): ReactNode {
  return (
    <div className="panel p-4">
      <p className="text-xs text-faint">{label}</p>
      <p className="num mt-1.5 truncate text-lg font-semibold text-ink" {...(title === undefined ? {} : { title })}>
        {children}
      </p>
    </div>
  );
}

// The first area of a server: a few numbers, what the server printed last, and the way to the other areas
export function OverviewTab({ server, status, modsTab }: { server: ServerView; status: RuntimeStatus; modsTab: ServerTab }): ReactNode {
  const { t } = useI18n();
  const s = t.server;
  const { find } = useGames();
  const running = status.state === 'online' || status.state === 'starting';
  // read again in place whenever the server changes state or backups change, keeping the last data visible
  const lines = useQuery((signal) => consoleApi.history(server.id, RECENT_LINES, signal), [server.id]);
  const system = useQuery((signal) => systemApi.system(false, signal), []);
  const live = useLive().state;
  const backupTick = live.backupTicks[server.id] ?? 0;
  const backups = useQuery((signal) => backupsApi.list(server.id, signal), [server.id]);

  const seenState = useRef({ serverId: server.id, state: status.state });
  const reloadLines = lines.reload;
  useEffect(() => {
    if (seenState.current.serverId !== server.id) {
      seenState.current = { serverId: server.id, state: status.state };
      return;
    }
    if (seenState.current.state === status.state) return;
    seenState.current.state = status.state;
    reloadLines();
  }, [server.id, status.state, reloadLines]);

  const backupsKey = `${status.state}|${backupTick}`;
  const seenBackups = useRef({ serverId: server.id, key: backupsKey });
  const reloadBackups = backups.reload;
  useEffect(() => {
    if (seenBackups.current.serverId !== server.id) {
      seenBackups.current = { serverId: server.id, key: backupsKey };
      return;
    }
    if (seenBackups.current.key === backupsKey) return;
    seenBackups.current.key = backupsKey;
    reloadBackups();
  }, [server.id, backupsKey, reloadBackups]);
  const newestFirst = [...(backups.data?.backups ?? [])].sort((a, b) => Number(new Date(b.createdAt)) - Number(new Date(a.createdAt)));
  const last = newestFirst.find((backup) => backup.status === 'ok');
  // the newest finished backup failed: shown until a later one succeeds
  const failed = newestFirst.find((backup) => backup.status !== 'running');
  const crash = live.crashes[server.id];
  const players = status.players.length > 0 ? status.players.length : (status.playerCount ?? 0);
  const limitsAvailable = system.data?.resourceLimits.available === true;
  const memoryLimit = serverMemoryLimit(server, find(server.game), limitsAvailable);
  const memoryText =
    memoryLimit === null
      ? status.rssBytes === null
        ? '–'
        : formatBytes(status.rssBytes)
      : status.rssBytes === null
        ? memoryLimit.source === 'heap'
          ? s.stats.memoryHeap(formatMb(memoryLimit.mb))
          : s.stats.memoryLimit(formatMb(memoryLimit.mb))
        : memoryLimit.source === 'heap'
          ? s.stats.memoryOfHeap(formatBytes(status.rssBytes), formatMb(memoryLimit.mb))
          : s.stats.memoryOfLimit(formatBytes(status.rssBytes), formatMb(memoryLimit.mb));
  const memoryTitle = memoryLimit === null ? undefined : memoryLimit.source === 'heap' ? s.stats.heapNote : s.stats.limitNote;

  return (
    <div className="space-y-5">
      {hasProblem(status) ? <CrashPanel server={server} status={status} lastLines={crash?.lastLines ?? []} restart={crash?.restart} /> : null}
      {failed?.status === 'failed' ? (
        <Notice
          tone="error"
          title={s.backupFailed(formatDateTime(failed.createdAt))}
          action={
            <Link to={serverPath(server.id, 'backups')} {...preloadOnHover(() => preloadServerTab('backups', server.game))} className="text-sm">
              {s.openBackups}
            </Link>
          }
        >
          {renderOptionalRef(failed.errorRef, t, failed.error) ?? ''}
        </Notice>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Stat label={s.stats.players}>{running ? players : '–'}</Stat>
        <Stat label={s.stats.running}>{running && status.startedAt !== null ? formatDuration(Date.now() - status.startedAt) : s.stats.stopped}</Stat>
        <Stat label={s.stats.memory} {...(memoryTitle === undefined ? {} : { title: memoryTitle })}>
          {memoryText}
        </Stat>
        <Stat label={s.stats.lastBackup}>{last === undefined ? s.stats.noBackup : formatDateTime(last.createdAt)}</Stat>
      </div>

      <section aria-labelledby="recent-lines" className="panel overflow-hidden p-0">
        <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
          <h2 id="recent-lines" className="text-base">
            {s.recent}
          </h2>
          <Link to={serverPath(server.id, 'console')} {...preloadOnHover(() => preloadServerTab('console', server.game))} className="link-btn gap-0.5 text-sm no-underline">
            {s.openConsole}
            <ChevronRight aria-hidden className="size-4 text-faint" />
          </Link>
        </div>
        {(lines.data?.lines ?? []).length === 0 ? (
          <p className="px-4 py-3 text-dim">{s.recentEmpty}</p>
        ) : (
          <pre className="log-ground num overflow-x-auto px-4 py-3 font-mono text-xs leading-relaxed whitespace-pre-wrap">{(lines.data?.lines ?? []).map((line) => line.text).join('\n')}</pre>
        )}
      </section>

      <section aria-labelledby="quick-actions" className="space-y-2">
        <h2 id="quick-actions" className="text-base">
          {s.quick}
        </h2>
        <div className="flex flex-wrap gap-2">
          {(
            [
              [s.quickBackup, 'backups'],
              [s.quickMods, modsTab],
              [s.quickImport, 'backups'],
              [s.quickSettings, 'config'],
            ] as const
          )
            // not every game has mods
            .filter(([, tab]) => GAME_UI[server.game].tabs[tab] !== undefined)
            .map(([label, tab]) => (
            <Link key={label} to={serverPath(server.id, tab)} {...preloadOnHover(() => preloadServerTab(tab, server.game))} className="btn no-underline">
              {label}
              <ChevronRight aria-hidden className="size-4" />
            </Link>
          ))}
        </div>
      </section>
    </div>
  );
}
