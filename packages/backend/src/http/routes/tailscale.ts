import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { TailscaleState } from '../../contract.js';
import type { TailscaleService } from '../../network/tailscale.js';

export const PublicLinkSchema = z.object({ enabled: z.boolean() }).strict();

// The connection for friends (owner only): what Tailscale says about this machine, and the public link
export function registerTailscaleRoutes(app: FastifyInstance, tailscale: TailscaleService): void {
  app.get('/api/system/tailscale', async (): Promise<TailscaleState> => tailscale.state());
  app.put('/api/system/tailscale/public-link', async (request): Promise<TailscaleState> => tailscale.setPublicLink(PublicLinkSchema.parse(request.body ?? {}).enabled));
}
