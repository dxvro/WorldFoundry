import { useState } from 'react';

// Resets a form when the stored value behind it changes. An effect would also run once after the first screen and throw
// away what was entered until then, so this happens while rendering (see "Adjusting some state when a prop changes" in
// the React documentation). `reset` may only set state of the component that calls this.
export function useResetOnChange(key: unknown, reset: () => void): void {
  const [seen, setSeen] = useState({ key });
  if (Object.is(seen.key, key)) return;
  setSeen({ key });
  reset();
}
