import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../db/client.js';
import { servers } from '../db/schema.js';
import { gameDefinition } from '../games/registry.js';
import { GAME_FEATURES, type GameFeature } from '../games/types.js';
import { AppError } from './errors.js';

// Parts of the server API that only some games have (server.properties, player lists, the Minecraft world import,
// mods, the server icon). Each route under /api/servers/:serverId/<part> is tagged with its feature when it is registered,
// from the route pattern and never from the requested path, and a server whose game lacks the feature gets 409
// instead of reading or writing files that do not exist there. Exports, backups and the console work for every game.
const ROUTE_FEATURE = new RegExp(`^/api/servers/:([A-Za-z]+)/(${GAME_FEATURES.join('|')})(?:/|$)`);

declare module 'fastify' {
  interface FastifyContextConfig {
    gameFeature?: { feature: GameFeature; param: string };
  }
}

// the feature of a route pattern and the name of its server id parameter
export function featureOfRoute(url: string): { feature: GameFeature; param: string } | undefined {
  const match = ROUTE_FEATURE.exec(url);
  return match?.[1] === undefined || match[2] === undefined ? undefined : { feature: match[2] as GameFeature, param: match[1] };
}

// must run before the server routes are registered
export function registerGameFeatureGuard(app: FastifyInstance, db: Db): void {
  app.addHook('onRoute', (route) => {
    const tag = featureOfRoute(route.url);
    if (tag !== undefined) route.config = { ...(route.config ?? {}), gameFeature: tag };
  });
  app.addHook('preHandler', async (request) => {
    const tag = request.routeOptions.config.gameFeature;
    if (tag === undefined) return;
    const id = (request.params as Record<string, unknown>)[tag.param];
    if (typeof id !== 'string') return;
    const row = (await db.select({ game: servers.game }).from(servers).where(eq(servers.id, id)))[0];
    if (row === undefined) return;
    const definition = gameDefinition(row.game);
    if (definition.features.includes(tag.feature)) return;
    throw new AppError(409, 'GAME_FEATURE_UNSUPPORTED', `This part of WorldFoundry is not available for ${definition.name} servers yet.`, undefined, { game: definition.name });
  });
}
