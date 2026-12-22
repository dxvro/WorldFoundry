import { Check, Copy } from 'lucide-react';
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { copyText } from '../lib/clipboard';
import { cx } from './ui';

const COPIED_MS = 2000;
const FAILED_MS = 5000;

export interface CopyButtonProps {
  value: string;
  // accessible name for the button (defaults to a generic "Copy")
  label?: string;
  className?: string;
}

// One-click copy with short "Copied" feedback (or a hint on failure) announced through a polite live region.
// Stops propagation and default action so clicking inside a clickable card never navigates.
export function CopyButton({ value, label, className }: CopyButtonProps): ReactNode {
  const { t } = useI18n();
  const c = t.common.copy;
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(true);

  const clearTimer = (): void => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  };

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimer();
    };
  }, []);

  const onClick = async (event: MouseEvent<HTMLButtonElement>): Promise<void> => {
    event.preventDefault();
    event.stopPropagation();
    const ok = await copyText(value);
    if (!mounted.current) return;
    clearTimer();
    setStatus(ok ? 'copied' : 'failed');
    timer.current = setTimeout(() => {
      timer.current = null;
      setStatus('idle');
    }, ok ? COPIED_MS : FAILED_MS);
  };

  const accessibleName = label ?? c.label;
  const title = status === 'copied' ? c.copied : status === 'failed' ? c.failed : accessibleName;

  return (
    <span className={cx('inline-flex items-center gap-1', className)}>
      <button
        type="button"
        aria-label={accessibleName}
        title={title}
        onClick={(event) => void onClick(event)}
        className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-dim transition-colors hover:bg-hover hover:text-ink"
      >
        {status === 'copied' ? <Check aria-hidden className="size-3.5 text-ok" /> : <Copy aria-hidden className="size-3.5" />}
      </button>
      <span
        role="status"
        aria-live="polite"
        className={cx(
          status === 'idle' ? 'sr-only' : 'text-xs font-medium',
          status === 'copied' && 'text-ok',
          status === 'failed' && 'text-warn',
        )}
      >
        {status === 'copied' ? c.copied : status === 'failed' ? c.failed : ''}
      </span>
    </span>
  );
}
