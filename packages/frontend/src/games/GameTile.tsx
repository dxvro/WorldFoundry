import type { GameId } from '@worldfoundry/backend/contract';
import type { ReactNode } from 'react';
import { cx } from '../components/ui';
import { GAME_LOOK } from './look';

const SIZES = {
  sm: { box: 'size-6 rounded-md', icon: 'size-3.5' },
  md: { box: 'size-10 rounded-lg', icon: 'size-5' },
  lg: { box: 'size-14 rounded-xl', icon: 'size-7' },
} as const;

// The symbol of a game on a tile of glass, the same tile for every game. Decorative: the name always sits next to it.
export function GameTile({ game, size = 'md', muted = false }: { game: GameId; size?: keyof typeof SIZES; muted?: boolean }): ReactNode {
  const Icon = GAME_LOOK[game].icon;
  return (
    <span aria-hidden data-testid="game-tile" className={cx('grid shrink-0 place-items-center', SIZES[size].box, muted ? 'bg-hover text-faint' : 'glass-tile')}>
      <Icon className={SIZES[size].icon} />
    </span>
  );
}
