import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { DEFAULT_TAIL_KB, MAX_TAIL_KB, type LogFilesService } from '../../logs/service.js';

const serverParams = z.object({ serverId: z.string().min(1).max(100) });
const logParams = serverParams.extend({ logId: z.string().regex(/^[A-Za-z0-9_-]{24}$/) });
const readQuery = z.object({ tailKb: z.coerce.number().int().min(1).max(MAX_TAIL_KB).default(DEFAULT_TAIL_KB) });

// ASCII only, so the header needs no encoding tricks
const headerName = (name: string): string => name.replace(/[^A-Za-z0-9._-]/g, '_').slice(-150);

// Like the console: the owner and the operators of the server
export function registerLogRoutes(app: FastifyInstance, logs: LogFilesService): void {
  app.get('/api/servers/:serverId/logs', async (request) => ({ files: await logs.list(serverParams.parse(request.params).serverId) }));

  app.get('/api/servers/:serverId/logs/:logId', async (request) => {
    const { serverId, logId } = logParams.parse(request.params);
    return logs.read(serverId, logId, readQuery.parse(request.query).tailKb);
  });

  app.get('/api/servers/:serverId/logs/:logId/download', async (request, reply) => {
    const { serverId, logId } = logParams.parse(request.params);
    const { file, size, stream } = await logs.download(serverId, logId);
    void reply
      .header('Content-Type', file.compressed ? 'application/gzip' : 'text/plain; charset=utf-8')
      .header('Content-Length', size)
      .header('Content-Disposition', `attachment; filename="${headerName(file.name)}"`)
      .header('Cache-Control', 'no-store');
    return reply.send(stream ?? '');
  });
}
