import type { FastifyInstance } from 'fastify';
import { NotificationSettingsSchema, type NotifyService } from '../../notify/service.js';

export function registerNotificationRoutes(app: FastifyInstance, notify: NotifyService): void {
  app.get('/api/system/notifications', async () => ({ settings: await notify.get() }));

  app.put('/api/system/notifications', async (request) => ({ settings: await notify.set(NotificationSettingsSchema.parse(request.body)) }));

  app.post('/api/system/notifications/test', async () => {
    await notify.test();
    return { sent: true };
  });
}
