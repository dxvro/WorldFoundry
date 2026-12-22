import { RefreshCw } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import type { Dictionary } from '../i18n/types';
import { activityApi } from '../lib/endpoints';
import { formatDateTime } from '../lib/format';
import type { ActivityEntry } from '../lib/types';
import { useLive } from '../live/LiveProvider';
import { Button, ErrorNotice, LoadingBlock, Section } from './ui';

const PAGE = 50;

// readable names for known actions; any other change made through the API is shown as its method and path
export function describeActivity(entry: ActivityEntry, t: Dictionary): string {
  const known = t.activity.actions[entry.action];
  if (known !== undefined) return known;
  const [method, route] = entry.action.split(' ');
  if (route === undefined) return entry.action;
  return `${method} ${route.replace(/^\/api\/servers\/:serverId/, '').replace(/^\/api/, '') || '/'}`;
}

function detailOf(entry: ActivityEntry): string | null {
  if (entry.detail === null) return null;
  try {
    const detail = JSON.parse(entry.detail) as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof detail.command === 'string') parts.push(detail.command);
    if (typeof detail.name === 'string') parts.push(detail.name);
    if (typeof detail.ip === 'string') parts.push(detail.ip);
    if (typeof detail.reason === 'string') parts.push(detail.reason);
    return parts.length === 0 ? null : parts.join(' · ');
  } catch {
    return null;
  }
}

// System > Activity (owner) and the account page (operators, their servers only)
export function ActivitySection(): ReactNode {
  const { t } = useI18n();
  const v = t.activity;
  const { isOwner } = useAuth();
  const { state } = useLive();
  const [serverId, setServerId] = useState('');
  const [entries, setEntries] = useState<ActivityEntry[] | null>(null);
  const [nextBefore, setNextBefore] = useState<number | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setError(null);
    activityApi
      .list(serverId === '' ? { limit: PAGE } : { serverId, limit: PAGE }, controller.signal)
      .then((page) => {
        setEntries(page.entries);
        setNextBefore(page.nextBefore);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setError(cause);
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [serverId, tick]);

  const more = async (): Promise<void> => {
    if (nextBefore === null) return;
    setBusy(true);
    try {
      const page = await activityApi.list(serverId === '' ? { before: nextBefore, limit: PAGE } : { serverId, before: nextBefore, limit: PAGE });
      setEntries((current) => [...(current ?? []), ...page.entries]);
      setNextBefore(page.nextBefore);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  const servers = state.servers ?? [];
  const serverName = (id: string | null): string => (id === null ? '–' : (servers.find((server) => server.id === id)?.name ?? v.deletedServer));
  const actor = (entry: ActivityEntry): string => entry.actorName ?? (entry.actorKind === 'member' ? '–' : v.actors[entry.actorKind]);

  return (
    <Section
      title={v.title}
      description={isOwner ? v.intro : v.introOperator}
      action={
        <div className="flex flex-wrap items-center gap-2">
          <label className="sr-only" htmlFor="activity-server">
            {v.filterLabel}
          </label>
          <select id="activity-server" className="input w-auto" value={serverId} onChange={(event) => setServerId(event.target.value)}>
            <option value="">{v.allServers}</option>
            {servers.map((server) => (
              <option key={server.id} value={server.id}>
                {server.name}
              </option>
            ))}
          </select>
          <Button size="sm" iconOnly icon={RefreshCw} aria-label={v.refresh} disabled={busy} onClick={() => setTick((value) => value + 1)} />
        </div>
      }
    >
      {error === null ? null : <ErrorNotice error={error} className="mb-3" />}
      {entries === null ? (
        error === null ? (
          <LoadingBlock label={t.common.loading} />
        ) : null
      ) : entries.length === 0 ? (
        <p className="hint">{v.empty}</p>
      ) : (
        <div className="space-y-3">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-dim">
                <tr>
                  <th className="py-1 pr-4 font-medium">{v.when}</th>
                  <th className="py-1 pr-4 font-medium">{v.who}</th>
                  <th className="py-1 pr-4 font-medium">{v.what}</th>
                  <th className="py-1 font-medium">{v.server}</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) => {
                  const detail = detailOf(entry);
                  return (
                    <tr key={entry.id} className="border-t border-line align-top">
                      <td className="num py-1.5 pr-4 whitespace-nowrap">{formatDateTime(entry.at)}</td>
                      <td className={`py-1.5 pr-4 whitespace-nowrap ${entry.actorKind === 'anonymous' ? 'text-bad' : ''}`}>{actor(entry)}</td>
                      <td className="py-1.5 pr-4">
                        {describeActivity(entry, t)}
                        {detail === null ? null : <span className="block break-all font-mono text-xs text-dim">{detail}</span>}
                      </td>
                      <td className="py-1.5 text-dim">{serverName(entry.serverId)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {nextBefore === null ? null : (
            <Button size="sm" loading={busy} onClick={() => void more()}>
              {v.more}
            </Button>
          )}
        </div>
      )}
    </Section>
  );
}
