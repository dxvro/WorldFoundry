interface StandaloneNavigator extends Navigator {
  standalone?: boolean;
}

export function isStandalone(): boolean {
  if (typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches) {
    return true;
  }
  return (window.navigator as StandaloneNavigator).standalone === true;
}

// Keep viewport-fit=cover out of normal browser tabs so the page stays clear of notches there;
// safe-area rules in styles.css apply only in standalone mode.
export function applyStandaloneViewport(): void {
  if (!isStandalone()) return;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (meta === null) return;
  if (/(?:^|[\s,])viewport-fit\s*=/i.test(meta.content)) return;
  const current = meta.content.trim();
  meta.content = current.length === 0 ? 'viewport-fit=cover' : `${current}, viewport-fit=cover`;
}
