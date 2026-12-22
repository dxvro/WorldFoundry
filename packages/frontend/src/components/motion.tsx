import { useLayoutEffect, useRef, useState, type AnimationEvent, type CSSProperties, type ReactNode } from 'react';
import { DUR_SLOW, canAnimate } from '../lib/motion';

// A page or a tab: another `id` is other content, which comes in with a short fade.
export function Enter({ id, children }: { id: string; children: ReactNode }): ReactNode {
  return (
    <div key={id} className="enter">
      {children}
    </div>
  );
}

// True from the first change of `value` on: what is there when a page opens does not jump into view one by one
export function useChanged(value: string): boolean {
  const [first] = useState(value);
  const [changed, setChanged] = useState(false);
  if (!changed && value !== first) setChanged(true);
  return changed || value !== first;
}

// An icon that turns into another one
export function IconSwap({ id, children }: { id: string; children: ReactNode }): ReactNode {
  const changed = useChanged(id);
  return (
    <span key={id} aria-hidden className={`inline-grid shrink-0 place-items-center${changed ? ' swap-in' : ''}`}>
      {children}
    </span>
  );
}

// Staggers a list once: when its data arrives for the first time while the page is open. `end` belongs on the list as
// onAnimationEnd; after the last entry has come in, and after any choice of the user, nothing is staggered again.
export function useFirstLoad(loaded: boolean): { first: boolean; end: () => void; onAnimationEnd: (event: AnimationEvent<HTMLElement>) => void } {
  const [first, setFirst] = useState(!loaded);
  const end = (): void => setFirst(false);
  return {
    first,
    end,
    onAnimationEnd: (event) => {
      if (first && event.target === event.currentTarget.lastElementChild) end();
    },
  };
}

const STEP_MS = 30;
const MAX_STEPS = 8;
// the style of the entry at this place of the list
export const staggered = (first: boolean, index: number): CSSProperties | undefined => (first ? { animationDelay: `${Math.min(index, MAX_STEPS) * STEP_MS}ms` } : undefined);

// A number that runs to its new value. React always renders the final text; only what is painted in between differs.
export function CountTo({ value, format }: { value: number; format: (value: number) => string }): ReactNode {
  const box = useRef<HTMLSpanElement>(null);
  const shown = useRef(value);
  const latest = useRef(format);
  useLayoutEffect(() => {
    latest.current = format;
  });
  useLayoutEffect(() => {
    const text = box.current?.firstChild ?? null;
    const from = shown.current;
    if (from === value) return;
    if (text === null || !canAnimate()) {
      shown.current = value;
      return;
    }
    const start = performance.now();
    let frame = 0;
    const write = (now: number): void => {
      const done = Math.min(1, Math.max(0, (now - start) / DUR_SLOW));
      shown.current = done === 1 ? value : from + (value - from) * (1 - (1 - done) ** 3);
      const next = latest.current(shown.current);
      if (text.nodeValue !== next) text.nodeValue = next;
      if (done < 1) frame = requestAnimationFrame(write);
    };
    write(start);
    return () => cancelAnimationFrame(frame);
  }, [value]);
  return <span ref={box}>{format(value)}</span>;
}
