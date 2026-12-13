import type { GameId } from '@worldfoundry/backend/contract';
import { preloadServerTab } from '../games/ui';
import type { ServerTab } from '../lib/router';

export const loadServerPage = (): Promise<typeof import('./ServerPage')> => import('./ServerPage');

export function preloadServer(tab: ServerTab, game: GameId): void {
  // Hover/focus preloads never reload on failure; vite:preloadError only marks errors for LazyBoundary.
  void loadServerPage().catch(() => {});
  preloadServerTab(tab, game);
}

export const preloadOnHover = (load: () => void): { onPointerEnter: () => void; onFocus: () => void } => ({
  onPointerEnter: load,
  onFocus: load,
});
