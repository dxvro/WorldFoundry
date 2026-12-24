import type { GameId } from '@worldfoundry/backend/contract';
import { Axe, Bone, Castle, Egg, Factory, Moon, Orbit, PawPrint, Pickaxe, Skull, TreePine, type LucideIcon } from 'lucide-react';

// How a game looks in the interface. The icons are generic symbols: no logo, cover or other artwork of any
// game is used. The short name is also what is shown while the list of games has not arrived yet.
export const GAME_LOOK: Record<GameId, { icon: LucideIcon; shortName: string }> = {
  minecraft: { icon: Pickaxe, shortName: 'Minecraft' },
  zomboid: { icon: Skull, shortName: 'Project Zomboid' },
  satisfactory: { icon: Factory, shortName: 'Satisfactory' },
  ark: { icon: Bone, shortName: 'ARK' },
  asa: { icon: Egg, shortName: 'ARK: Ascended' },
  valheim: { icon: Axe, shortName: 'Valheim' },
  sevendays: { icon: Moon, shortName: '7 Days to Die' },
  palworld: { icon: PawPrint, shortName: 'Palworld' },
  terraria: { icon: TreePine, shortName: 'Terraria' },
  vrising: { icon: Castle, shortName: 'V Rising' },
  astroneer: { icon: Orbit, shortName: 'Astroneer' },
};

// the order of the table above is the order in lists
export const GAME_ORDER = Object.keys(GAME_LOOK) as readonly GameId[];

export const isGameId = (value: string): value is GameId => (GAME_ORDER as readonly string[]).includes(value);
