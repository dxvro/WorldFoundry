import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { TmodInstallSchema, TmodToggleSchema, TmodUpdateSchema, type TerrariaModsService } from '../../games/terraria/mods.js';
import { isModName } from '../../games/terraria/tmod.js';

const serverParams = z.object({ serverId: z.string().min(1).max(100) });
const modParams = serverParams.extend({ name: z.string().refine(isModName) });

// Workshop mods of a Terraria server with tModLoader
export function registerTerrariaModRoutes(app: FastifyInstance, mods: TerrariaModsService): void {
  app.get('/api/servers/:serverId/terraria-mods', async (request) => mods.list(serverParams.parse(request.params).serverId));

  app.post('/api/servers/:serverId/terraria-mods', async (request, reply) => {
    const { serverId } = serverParams.parse(request.params);
    return reply.status(201).send(await mods.install(serverId, TmodInstallSchema.parse(request.body).item));
  });

  app.get('/api/servers/:serverId/terraria-mods/updates', async (request) => mods.updates(serverParams.parse(request.params).serverId));

  app.post('/api/servers/:serverId/terraria-mods/update', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    return mods.update(serverId, TmodUpdateSchema.parse(request.body ?? {}).name);
  });

  app.patch('/api/servers/:serverId/terraria-mods/:name', async (request) => {
    const { serverId, name } = modParams.parse(request.params);
    return mods.setEnabled(serverId, name, TmodToggleSchema.parse(request.body).enabled);
  });

  app.delete('/api/servers/:serverId/terraria-mods/:name', async (request) => {
    const { serverId, name } = modParams.parse(request.params);
    return mods.remove(serverId, name);
  });
}
