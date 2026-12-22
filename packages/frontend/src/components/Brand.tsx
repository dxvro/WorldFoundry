import type { ReactNode } from 'react';
import { cx } from './ui';

// a world (ring with a meridian) resting on an anvil, on a tile of glass
export function BrandMark({ round = false, className }: { round?: boolean; className?: string }): ReactNode {
  return (
    <span aria-hidden className={cx('glass-tile grid size-8 shrink-0 place-items-center', round ? 'rounded-full' : 'rounded-[0.625rem]', className)}>
      <svg viewBox="0 0 32 32" className="size-full" fill="none" stroke="currentColor">
        <circle cx="16" cy="12.5" r="6.5" strokeWidth="2" />
        <path d="M9.5 12.5h13M16 6c-3 3.5-3 9.5 0 13M16 6c3 3.5 3 9.5 0 13" strokeWidth="1.4" />
        <path d="M8 22h16l-2.5 4h-11z" fill="currentColor" stroke="none" />
      </svg>
    </span>
  );
}
