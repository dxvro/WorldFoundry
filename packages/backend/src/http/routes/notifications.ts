import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { CreateNotificationTargetSchema, UpdateNotificationTargetSchema, type NotifyService } from '../../notify/service.js';

const targetParams = z.object({ targetId: z.string().min(1).max(64) });

export function registerNotificationRoutes(app: FastifyInstance, notify: NotifyService): void {
  app.get('/api/system/notifications', async () => ({ targets: await notify.list() }));

  app.post('/api/system/notifications/targets', async (request, reply) => {
    const target = await notify.create(CreateNotificationTargetSchema.parse(request.body ?? {}));
    return reply.code(201).send({ target });
  });

  app.patch('/api/system/notifications/targets/:targetId', async (request) => {
    const { targetId } = targetParams.parse(request.params);
    return { target: await notify.update(targetId, UpdateNotificationTargetSchema.parse(request.body ?? {})) };
  });

  app.delete('/api/system/notifications/targets/:targetId', async (request, reply) => {
    const { targetId } = targetParams.parse(request.params);
    await notify.remove(targetId);
    return reply.code(204).send();
  });

  app.post('/api/system/notifications/targets/:targetId/test', async (request) => {
    const { targetId } = targetParams.parse(request.params);
    return notify.test(targetId);
  });
}
