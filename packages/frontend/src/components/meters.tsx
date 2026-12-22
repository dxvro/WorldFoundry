import { AlertTriangle } from 'lucide-react';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { formatBytes } from '../lib/format';
import { DUR_SLOW, EASE, canAnimate } from '../lib/motion';
import { cx } from './ui';

export const HIGH = 85;

export function HighBadge(): ReactNode {
  const { t } = useI18n();
  return (
    <span className="chip chip-warn">
      <AlertTriangle aria-hidden className="size-3" />
      {t.usage.high}
    </span>
  );
}

// A filled share of a whole: the bar of disk and per-server storage
export function Meter({ value, max, label }: { value: number; max: number; label: string }): ReactNode {
  const clamped = max <= 0 ? 0 : Math.min(max, Math.max(0, value));
  const percent = max <= 0 ? 0 : (clamped / max) * 100;
  return (
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={clamped} className="h-1.5 overflow-hidden rounded-full bg-track">
      <div className={cx('meter-fill h-full rounded-full', percent >= HIGH ? 'bg-warn' : 'bg-accent')} style={{ transform: `translateX(${percent - 100}%)` }} />
    </div>
  );
}

export interface SharePart {
  key: string;
  label: string;
  bytes: number;
  className: string;
}

// Stacked bar with legend for a whole split into labelled byte shares
export function ShareBar({ title, total, parts }: { title?: string; total: number; parts: readonly SharePart[] }): ReactNode {
  const label = parts.map((part) => `${part.label}: ${formatBytes(part.bytes)}`).join(', ');
  const bar = useRef<HTMLDivElement>(null);
  const shown = useRef(new Map<string, { start: number; share: number }>());
  // the parts take their new size at once and are then moved from where they were
  useLayoutEffect(() => {
    const next = new Map<string, { start: number; share: number }>();
    let start = 0;
    for (const part of parts) {
      const share = total <= 0 ? 0 : Math.max(0, part.bytes) / total;
      if (share > 0) next.set(part.key, { start, share });
      start += share;
    }
    const before = shown.current;
    shown.current = next;
    if (before.size === 0 || !canAnimate()) return;
    [...next].forEach(([key, now], index) => {
      const old = before.get(key);
      if (old === undefined || (old.start === now.start && old.share === now.share)) return;
      const from = `translateX(${((old.start - now.start) / now.share) * 100}%) scaleX(${old.share / now.share})`;
      bar.current?.children[index]?.animate([{ transform: from, transformOrigin: '0 0' }, { transform: 'none', transformOrigin: '0 0' }], { duration: DUR_SLOW, easing: EASE });
    });
  }, [parts, total]);
  return (
    <div className="space-y-2">
      {title === undefined ? null : <p className="label">{title}</p>}
      <div ref={bar} className="flex h-2.5 gap-0.5 overflow-hidden rounded-full" role="img" aria-label={label}>
        {total <= 0
          ? null
          : parts.map((part) =>
              part.bytes <= 0 ? null : <div key={part.key} className={cx('share-part h-full first:rounded-l-full last:rounded-r-full', part.className)} style={{ width: `${(part.bytes / total) * 100}%` }} />,
            )}
      </div>
      <ul className="flex flex-wrap gap-x-5 gap-y-1 text-sm">
        {parts.map((part) => (
          <li key={part.key} className="flex items-center gap-2">
            <span aria-hidden className={cx('share-part size-2.5 rounded-full', part.className)} />
            <span className="text-dim">{part.label}</span>
            <span className="num font-semibold">{formatBytes(part.bytes)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
