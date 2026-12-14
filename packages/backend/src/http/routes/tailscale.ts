import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { TailscaleState } from '../../contract.js';
import type { TailscaleService } from '../../network/tailscale.js';

// a program from the internet is installed with the rights of the system: never by accident
export const TailscaleSetupSchema = z.object({ confirm: z.literal(true) }).strict();
export const PublicLinkSchema = z.object({ enabled: z.boolean() }).strict();

// The connection for friends (owner only): what Tailscale says about this machine, and the public link
export function registerTailscaleRoutes(app: FastifyInstance, tailscale: TailscaleService): void {
  app.get('/api/system/tailscale', async (): Promise<TailscaleState> => tailscale.state());
  app.post('/api/system/tailscale/setup', async (request, reply): Promise<TailscaleState> => {
    TailscaleSetupSchema.parse(request.body ?? {});
    void reply.code(202);
    return tailscale.setup();
  });
  app.put('/api/system/tailscale/public-link', async (request): Promise<TailscaleState> => tailscale.setPublicLink(PublicLinkSchema.parse(request.body ?? {}).enabled));
}
