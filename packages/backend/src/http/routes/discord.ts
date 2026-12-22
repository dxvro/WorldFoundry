import type { FastifyInstance } from 'fastify';
import type { DiscordBotService } from '../../discord/service.js';
import { DiscordBotUpdateSchema } from '../../discord/settings.js';

// Only the owner: none of these routes is in the lists of permissions.ts
export function registerDiscordRoutes(app: FastifyInstance, discord: DiscordBotService): void {
  app.get('/api/system/discord', async () => ({ discord: await discord.view() }));

  app.patch('/api/system/discord', async (request) => ({ discord: await discord.update(DiscordBotUpdateSchema.parse(request.body ?? {})) }));

  app.delete('/api/system/discord', async () => ({ discord: await discord.remove() }));

  app.post('/api/system/discord/test', async () => ({ result: await discord.test() }));
}
