import { useState, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { systemApi } from '../lib/endpoints';
import { formatBytes, formatDayTime, formatPercent } from '../lib/format';
import type { ServerView, UsageHistoryPoint, UsageRange } from '../lib/types';
import { useQuery } from '../lib/useQuery';
import { Sparkline } from './Sparkline';
import { ErrorNotice, LoadingBlock, Section, cx } from './ui';

const RANGES: readonly UsageRange[] = ['day', 'week', 'month'];
const HIGH = 85;

const peakOf = (points: readonly UsageHistoryPoint[], pick: (point: UsageHistoryPoint) => number | null): number | null => {
  let peak: number | null = null;
  for (const point of points) {
    const value = pick(point);
    if (value !== null) peak = Math.max(peak ?? value, value);
  }
  return peak;
};

function Chart({ title, detail, children }: { title: string; detail: string | null; children: ReactNode }): ReactNode {
  return (
    <div className="min-w-0 space-y-1">
      <p className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="label">{title}</span>
        {detail === null ? null : <span className="hint">{detail}</span>}
      </p>
      {children}
    </div>
  );
}

// Usage > History: the machine and every server over 24 hours, 7 days or 30 days, from the stored minutes
export function UsageHistorySection({ servers, totalMemoryBytes }: { servers: readonly ServerView[]; totalMemoryBytes: number }): ReactNode {
  const { t } = useI18n();
  const u = t.usage;
  const [range, setRange] = useState<UsageRange>('day');
  const query = useQuery((signal) => systemApi.usageHistory(range, signal), [range]);
  const data = query.data;
  const rangeText = u.ranges[range];

  const peakText = (peak: number | null, format: (value: number) => string): string | null => (peak === null ? null : u.peak(format(peak)));
  const series = (points: readonly UsageHistoryPoint[], pick: (point: UsageHistoryPoint) => number | null) => points.map((point) => ({ at: point.at, value: pick(point) }));

  return (
    <Section title={u.history} description={u.historyIntro}>
      <div className="space-y-5">
        <div role="group" aria-label={u.rangeLabel} className="inline-flex gap-0.5 rounded-full border border-line-strong bg-canvas p-1">
          {RANGES.map((entry) => (
            <button
              key={entry}
              type="button"
              aria-pressed={entry === range}
              onClick={() => setRange(entry)}
              className={cx('min-h-8 rounded-full px-3 text-xs font-bold transition-colors', entry === range ? 'bg-accent text-on-accent' : 'text-faint hover:bg-hover hover:text-ink')}
            >
              {u.ranges[entry]}
            </button>
          ))}
        </div>
        {data === undefined ? (
          query.error === null ? (
            <LoadingBlock />
          ) : (
            <ErrorNotice error={query.error} title={u.loadFailed} />
          )
        ) : data.host.every((point) => point.cpuAvg === null && point.memoryBytes === null) ? (
          <p className="hint">{u.historyEmpty}</p>
        ) : (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <Chart title={`${u.host}: ${u.cpu}`} detail={peakText(peakOf(data.host, (point) => point.cpuMax), formatPercent)}>
                <Sparkline points={series(data.host, (point) => point.cpuAvg)} max={100} warnAt={HIGH} label={u.historyChart(u.cpu, u.host, rangeText)} format={formatPercent} formatAt={formatDayTime} />
              </Chart>
              <Chart title={`${u.host}: ${u.memory}`} detail={peakText(peakOf(data.host, (point) => point.memoryBytes), formatBytes)}>
                <Sparkline
                  points={series(data.host, (point) => point.memoryBytes)}
                  max={totalMemoryBytes}
                  warnAt={totalMemoryBytes * (HIGH / 100)}
                  label={u.historyChart(u.memory, u.host, rangeText)}
                  format={formatBytes}
                  formatAt={formatDayTime}
                />
              </Chart>
            </div>
            <ul className="space-y-3" aria-label={`${u.history}: ${u.servers}`}>
              {servers.map((server) => {
                const points = data.servers.find((entry) => entry.serverId === server.id)?.points ?? [];
                if (points.every((point) => point.cpuAvg === null && point.memoryBytes === null)) return null;
                const players = peakOf(points, (point) => point.players);
                return (
                  <li key={server.id} className="space-y-3 rounded-xl border border-line p-4">
                    <p className="font-semibold">{server.name}</p>
                    <div className="grid gap-4 lg:grid-cols-3">
                      <Chart title={u.players} detail={players === null || players === 0 ? u.noPlayersData : u.playersPeak(players)}>
                        <Sparkline points={series(points, (point) => point.players)} max={Math.max(1, players ?? 0)} label={u.historyChart(u.players, server.name, rangeText)} format={(value) => String(Math.round(value))} formatAt={formatDayTime} />
                      </Chart>
                      <Chart title={u.serverCpu} detail={peakText(peakOf(points, (point) => point.cpuMax), formatPercent)}>
                        <Sparkline points={series(points, (point) => point.cpuAvg)} max={100} warnAt={HIGH} label={u.historyChart(u.serverCpu, server.name, rangeText)} format={formatPercent} formatAt={formatDayTime} />
                      </Chart>
                      <Chart title={u.serverMemory} detail={peakText(peakOf(points, (point) => point.memoryBytes), formatBytes)}>
                        <Sparkline points={series(points, (point) => point.memoryBytes)} max={totalMemoryBytes} label={u.historyChart(u.serverMemory, server.name, rangeText)} format={formatBytes} formatAt={formatDayTime} />
                      </Chart>
                    </div>
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>
    </Section>
  );
}
