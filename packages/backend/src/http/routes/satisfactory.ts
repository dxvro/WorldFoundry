import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { SatisfactoryClaimSchema, SatisfactoryPasswordChangeSchema, SatisfactoryPasswordCheckSchema, type SatisfactoryAccessService } from '../../games/satisfactory/access.js';

const serverParams = z.object({ serverId: z.string().min(1).max(100) });

export function registerSatisfactoryRoutes(app: FastifyInstance, access: SatisfactoryAccessService): void {
  app.get('/api/servers/:serverId/satisfactory/access', async (request) => access.view(serverParams.parse(request.params).serverId));

  app.post('/api/servers/:serverId/satisfactory/claim', async (request) => access.claim(serverParams.parse(request.params).serverId, SatisfactoryClaimSchema.parse(request.body)));

  app.put('/api/servers/:serverId/satisfactory/password', async (request) => access.setPassword(serverParams.parse(request.params).serverId, SatisfactoryPasswordChangeSchema.parse(request.body)));

  app.post('/api/servers/:serverId/satisfactory/password/check', async (request) => access.checkPassword(serverParams.parse(request.params).serverId, SatisfactoryPasswordCheckSchema.parse(request.body)));
}
