import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ModpackService } from '../../modpacks/service.js';
import { ModpackUpdateSchema, type ModpackUpdateService } from '../../modpacks/update.js';

const searchQuery = z.object({
  query: z.string().max(100).default(''),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  offset: z.coerce.number().int().min(0).max(10_000).default(0),
});
const projectParams = z.object({ projectId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) });
const serverParams = z.object({ serverId: z.string().min(1).max(100) });

// Modrinth modpacks: search & versions for new servers, plus version list, preview and in-place updates for existing modpack servers
export function registerModpackRoutes(app: FastifyInstance, modpacks: ModpackService, updates?: ModpackUpdateService): void {
  app.get('/api/modpacks/search', async (request) => {
    const { query, limit, offset } = searchQuery.parse(request.query);
    return modpacks.search(query, offset, limit);
  });

  app.get('/api/modpacks/:projectId/versions', async (request) => {
    const { projectId } = projectParams.parse(request.params);
    return { versions: await modpacks.versions(projectId) };
  });

  if (updates === undefined) return;

  app.get('/api/servers/:serverId/modpack/versions', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    return updates.versions(serverId);
  });

  app.post('/api/servers/:serverId/modpack/preview', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    const { versionId } = ModpackUpdateSchema.parse(request.body);
    return { preview: await updates.preview(serverId, versionId) };
  });

  app.post('/api/servers/:serverId/modpack/update', async (request, reply) => {
    const { serverId } = serverParams.parse(request.params);
    const { versionId } = ModpackUpdateSchema.parse(request.body);
    return reply.status(202).send({ job: await updates.start(serverId, versionId) });
  });

  app.get('/api/servers/:serverId/modpack/job', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    return { job: updates.job(serverId) };
  });
}
