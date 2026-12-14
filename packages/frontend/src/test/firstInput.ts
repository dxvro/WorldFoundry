import { fireEvent } from '@testing-library/react';

// Changes a field in the same moment in which it appears, before React runs the effects of that first screen. On a busy
// machine a person (or a test) can be this fast; a form that resets itself in an effect then loses the input.
export function changeOnAppearance(find: () => HTMLElement | null, value: string): Promise<void> {
  return new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      const field = find();
      if (field === null) return;
      observer.disconnect();
      fireEvent.change(field, { target: { value } });
      resolve();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
}
