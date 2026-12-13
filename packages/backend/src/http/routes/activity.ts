import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ACTIVITY_PAGE_MAX, type ActivityLog } from '../../activity/log.js';
import type { ActivityPage } from '../../contract.js';

export const ActivityQuerySchema = z.object({
  serverId: z.string().min(1).max(100).optional(),
  before: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(ACTIVITY_PAGE_MAX).default(50),
});

export function registerActivityRoutes(app: FastifyInstance, activity: ActivityLog): void {
  // newest first; non-owners see only entries of servers they may see (never global ones like sign-ins or accounts)
  app.get('/api/activity', async (request): Promise<ActivityPage> => {
    const query = ActivityQuerySchema.parse(request.query);
    const principal = request.principal;
    if (principal === null) return { entries: [], nextBefore: null };
    const owner = principal.role === 'owner';
    return activity.list({
      ...query,
      servers: owner ? null : principal.servers,
      serverOnly: !owner,
    });
  });
}
