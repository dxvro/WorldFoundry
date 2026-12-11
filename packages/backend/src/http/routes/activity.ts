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
  // newest first; an operator limited to some servers sees only the entries of those
  app.get('/api/activity', async (request): Promise<ActivityPage> => {
    const query = ActivityQuerySchema.parse(request.query);
    const servers = request.principal?.role === 'owner' ? null : (request.principal?.servers ?? null);
    return activity.list({ ...query, servers });
  });
}
