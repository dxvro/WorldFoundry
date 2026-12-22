import type { ReactNode } from 'react';
import { useGames } from '../games/GamesProvider';
import { useI18n } from '../i18n';
import { systemApi } from '../lib/endpoints';
import { formatBytes, formatPercent } from '../lib/format';
import { Link, serverPath } from '../lib/router';
import type { ServerView, StorageResponse } from '../lib/types';
import { useQuery } from '../lib/useQuery';
import { useVisibleInterval } from '../lib/useVisibleInterval';
import { preloadOnHover, preloadServer } from '../pages/preload';
import { HIGH, HighBadge, Meter, ShareBar, type SharePart } from './meters';
import { Button, ErrorNotice, LoadingBlock, Section } from './ui';

const REFRESH_MS = 5 * 60_000;

function DiskSummary({ data }: { data: StorageResponse }): ReactNode {
  const { t } = useI18n();
  const u = t.usage;

  if (data.disk === null) {
    return (
      <div className="space-y-1">
        <p className="hint">{u.diskUnknown}</p>
        {data.backupsOnSameDisk ? null : <p className="hint">{u.storageBackupsOtherDisk}</p>}
      </div>
    );
  }

  const total = Math.max(0, data.disk.totalBytes);
  const free = Math.min(total, Math.max(0, data.disk.freeBytes));
  const used = Math.max(0, total - free);
  const diskPercent = total === 0 ? 0 : (used / total) * 100;

  const rawFiles = data.servers.reduce((acc, entry) => acc + Math.max(0, entry.filesBytes ?? 0), 0);
  const rawBackups = data.backupsOnSameDisk ? data.servers.reduce((acc, entry) => acc + Math.max(0, entry.backupsBytes), 0) : 0;
  const filesPart = Math.min(rawFiles, used);
  const backupsPart = Math.min(rawBackups, Math.max(0, used - filesPart));
  const otherPart = Math.max(0, used - filesPart - backupsPart);

  const parts: SharePart[] = [
    { key: 'files', label: u.storageFiles, bytes: filesPart, className: 'bg-accent' },
    ...(data.backupsOnSameDisk ? [{ key: 'backups', label: u.storageBackups, bytes: backupsPart, className: 'share-striped' }] : []),
    { key: 'other', label: u.shareOther, bytes: otherPart, className: 'bg-faint' },
    { key: 'free', label: u.shareFree, bytes: free, className: 'bg-track' },
  ];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <p className="num text-2xl font-semibold leading-tight">{formatPercent(diskPercent)}</p>
          <p className="hint">{u.storageDiskDetail(formatBytes(used), formatBytes(total))}</p>
        </div>
        {diskPercent >= HIGH ? <HighBadge /> : null}
      </div>
      <ShareBar total={total} parts={parts} />
      {data.backupsOnSameDisk ? null : <p className="hint">{u.storageBackupsOtherDisk}</p>}
    </div>
  );
}

// Usage > Storage: disk fullness of the servers folder and per-server disk usage, loaded independently of live CPU/RAM
export function StorageUsageSection({ servers }: { servers: readonly ServerView[] }): ReactNode {
  const { t } = useI18n();
  const u = t.usage;
  const { nameOf } = useGames();
  const storage = useQuery((signal) => systemApi.storage(signal), []);

  useVisibleInterval(storage.reload, REFRESH_MS);

  const data = storage.data;
  const retry = (
    <Button size="sm" onClick={storage.reload}>
      {t.common.retry}
    </Button>
  );

  if (data === undefined) {
    return (
      <Section title={u.storage} description={u.storageIntro}>
        {storage.error !== null ? <ErrorNotice error={storage.error} title={u.storageLoadFailed} action={retry} /> : <LoadingBlock label={u.storageLoading} />}
      </Section>
    );
  }

  const byId = new Map(data.servers.map((entry) => [entry.serverId, entry]));
  const totalOf = (server: ServerView): number => {
    const entry = byId.get(server.id);
    if (entry === undefined) return -1;
    return (entry.filesBytes ?? 0) + entry.backupsBytes;
  };
  const ordered = [...servers].sort((a, b) => totalOf(b) - totalOf(a) || a.name.localeCompare(b.name));
  const diskTotal = data.disk !== null && data.disk.totalBytes > 0 ? data.disk.totalBytes : 0;

  return (
    <Section title={u.storage} description={u.storageIntro}>
      <div className="space-y-5">
        {storage.error === null ? null : <ErrorNotice error={storage.error} title={u.storageLoadFailed} action={retry} />}
        <DiskSummary data={data} />
        {ordered.length === 0 ? (
          <p className="hint">{u.noServers}</p>
        ) : (
          <ul className="space-y-3" aria-label={u.storageList}>
            {ordered.map((server) => {
              const entry = byId.get(server.id);
              const totalBytes = entry === undefined || entry.filesBytes === null ? null : entry.filesBytes + entry.backupsBytes;
              const diskBytes = entry === undefined || entry.filesBytes === null ? null : data.backupsOnSameDisk ? entry.filesBytes + entry.backupsBytes : entry.filesBytes;
              const share = diskTotal > 0 && diskBytes !== null ? (diskBytes / diskTotal) * 100 : null;
              return (
                <li key={server.id} className="grid gap-x-6 gap-y-2 rounded-xl border border-line p-4 lg:grid-cols-[minmax(12rem,1fr)_minmax(0,2fr)] lg:items-center">
                  <div className="min-w-0 space-y-0.5">
                    <Link to={serverPath(server.id)} {...preloadOnHover(() => preloadServer('overview', server.game))} className="block truncate font-semibold">
                      {server.name}
                    </Link>
                    <p className="hint">{nameOf(server.game)}</p>
                  </div>
                  {entry === undefined ? (
                    <p className="num font-semibold lg:text-right">–</p>
                  ) : (
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                        <span className="flex flex-wrap items-baseline gap-x-2">
                          <span className="num font-semibold">{totalBytes === null ? '–' : formatBytes(totalBytes)}</span>
                          <span className="hint num">{u.storageBreakdown(entry.filesBytes === null ? '–' : formatBytes(entry.filesBytes), formatBytes(entry.backupsBytes))}</span>
                        </span>
                        {share === null ? null : <span className="hint num">{u.storageOfDisk(formatPercent(share))}</span>}
                      </div>
                      {diskTotal > 0 && diskBytes !== null ? <Meter value={diskBytes} max={diskTotal} label={u.storageMeterLabel(server.name)} /> : null}
                      {entry.filesBytes === null ? <p className="hint">{u.storageUnreadable}</p> : null}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Section>
  );
}
