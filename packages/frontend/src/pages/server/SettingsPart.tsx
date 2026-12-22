import { useEffect, useRef, type ReactNode } from 'react';
import type { SettingsPartName } from '../../lib/diagnosis';
import { useRouter } from '../../lib/router';

// A part of the settings page that a link can lead to (?section=<name>): it is scrolled into view and gets the focus
export function SettingsPart({ names, children }: { names: readonly SettingsPartName[]; children: ReactNode }): ReactNode {
  const { visit } = useRouter();
  const ref = useRef<HTMLDivElement>(null);
  const key = names.join(' ');
  useEffect(() => {
    const wanted = new URLSearchParams(window.location.search).get('section');
    if (wanted === null || !key.split(' ').includes(wanted)) return;
    ref.current?.scrollIntoView?.({ block: 'start' });
    ref.current?.focus({ preventScroll: true });
  }, [key, visit]);
  return (
    <div ref={ref} tabIndex={-1} className="scroll-mt-4 outline-none">
      {children}
    </div>
  );
}
