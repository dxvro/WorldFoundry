import type { ServerView } from '../lib/types';

export interface SatisfactorySettings {
  branch: 'public' | 'experimental';
  reliablePort: number;
  // the player password, once the game has accepted it
  password?: string;
}

export function satisfactorySettings(server: Pick<ServerView, 'game' | 'gameSettings'>): SatisfactorySettings | null {
  if (server.game !== 'satisfactory') return null;
  try {
    const value = JSON.parse(server.gameSettings) as Partial<SatisfactorySettings>;
    if ((value.branch !== 'public' && value.branch !== 'experimental') || typeof value.reliablePort !== 'number' || (value.password !== undefined && typeof value.password !== 'string')) return null;
    return value as SatisfactorySettings;
  } catch {
    return null;
  }
}
