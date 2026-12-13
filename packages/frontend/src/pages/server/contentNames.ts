import { getCurrentDictionary } from '../../i18n/current';
import type { ServerView } from '../../lib/types';

// Wording of the content type (Mods or Plugins) in the active language; call from a component that uses useI18n()
export const contentNames = (server: Pick<ServerView, 'loader'>): { singular: string; plural: string; store: string } => {
  const { content } = getCurrentDictionary().mods;
  return server.loader === 'paper' ? content.plugin : content.mod;
};
