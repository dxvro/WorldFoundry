import { useEffect, useState, type RefObject } from 'react';

export interface ScrollEdges {
  above: boolean;
  below: boolean;
}

// Tells whether a scrolling box has more content above or below what it shows, so that the edge can fade out.
export function useScrollEdges(box: RefObject<HTMLElement | null>): ScrollEdges {
  const [edges, setEdges] = useState<ScrollEdges>({ above: false, below: false });
  useEffect(() => {
    const element = box.current;
    if (element === null) return;
    const update = (): void => {
      const above = element.scrollTop > 1;
      // one pixel of tolerance: scroll positions are fractions on scaled displays
      const below = element.scrollTop + element.clientHeight < element.scrollHeight - 1;
      setEdges((current) => (current.above === above && current.below === below ? current : { above, below }));
    };
    update();
    element.addEventListener('scroll', update, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(element);
    for (const child of element.children) observer?.observe(child);
    return () => {
      element.removeEventListener('scroll', update);
      observer?.disconnect();
    };
  }, [box]);
  return edges;
}
