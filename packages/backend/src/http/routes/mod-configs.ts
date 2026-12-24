import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ModConfigList, ModConfigText } from '../../contract.js';
import { ModConfigSaveSchema, type ModConfigsService } from '../../games/mod-configs.js';

const serverParams = z.object({ serverId: z.string().min(1).max(100) });
// which paths are accepted is up to the service: every other one is a file that does not exist
const fileQuery = z.object({ path: z.string() });

export function registerModConfigRoutes(app: FastifyInstance, configs: ModConfigsService): void {
  app.get('/api/servers/:serverId/mod-configs', async (request): Promise<ModConfigList> => configs.list(serverParams.parse(request.params).serverId));

  app.get('/api/servers/:serverId/mod-configs/file', async (request): Promise<ModConfigText> => {
    const { serverId } = serverParams.parse(request.params);
    return configs.read(serverId, fileQuery.parse(request.query).path);
  });

  // a text of 1 MB grows in JSON, where line ends and quotation marks take two characters
  app.put('/api/servers/:serverId/mod-configs/file', { bodyLimit: 4 * 1024 * 1024 }, async (request): Promise<ModConfigText> => {
    const { serverId } = serverParams.parse(request.params);
    return configs.write(serverId, ModConfigSaveSchema.parse(request.body));
  });
}
