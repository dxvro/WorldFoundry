import { useEffect, useRef } from 'react';

// Runs `callback` on an interval while the tab is visible; pauses while hidden and refreshes at once on return.
export function useVisibleInterval(callback: () => void, delayMs: number): void {
  const saved = useRef(callback);
  saved.current = callback;

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;
    let paused = document.hidden;
    const stop = (): void => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const start = (): void => {
      stop();
      timer = setInterval(() => saved.current(), delayMs);
    };
    const onVisibility = (): void => {
      if (document.hidden) {
        paused = true;
        stop();
      } else if (paused) {
        paused = false;
        saved.current();
        start();
      }
    };
    if (!paused) start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [delayMs]);
}
