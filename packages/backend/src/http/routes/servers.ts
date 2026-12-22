import type { FastifyInstance, FastifyRequest } from 'fastify';
import path from 'node:path';
import { z } from 'zod';
import type { AppContext } from '../../app.js';
import type { GuestServerView } from '../../contract.js';
import { gameDefinition } from '../../games/registry.js';
import { DEFAULT_TAIL, MAX_TAIL, readInstallLog } from '../../installer/install-log.js';
import { PROPERTY_CATALOG, PropertiesEntriesPatchSchema } from '../../properties/catalog.js';
import { PropertiesPatchSchema } from '../../properties/typed.js';
import { ProgramUpdateSchema } from '../../servers/schemas.js';
import { CreateServerSchema, UpdateServerSchema } from '../../servers/service.js';
import { MAX_ICON_BYTES } from '../../servers/icon.js';
import { CloneServerSchema } from '../../servers/clone.js';
import { VersionChangeSchema, VersionPreviewQuerySchema } from '../../servers/version-change.js';
import { AppError } from '../errors.js';
import { seesServer, statusFor, type Principal } from '../permissions.js';

const serverParams = z.object({ serverId: z.string().min(1).max(100) });
const deleteQuery = z.object({ confirm: z.enum(['true', 'false']).default('false'), backups: z.enum(['delete', 'keep']).optional() });
const installLogQuery = z.object({ tail: z.coerce.number().int().min(1).max(MAX_TAIL).default(DEFAULT_TAIL) });
const programUpdateQuery = z.object({ check: z.enum(['true', 'false']).default('false') });
const commandBody = z.object({ command: z.string() });
const historyQuery = z.object({ limit: z.coerce.number().int().min(1).max(2000).default(500) });

export function registerServerRoutes(app: FastifyInstance, { services, config }: AppContext): void {
  const { servers, manager, install, properties, versions, clones } = services;

  // an account limited to some servers sees only those
  const visibleTo = <T extends { id: string }>(request: FastifyRequest, list: T[]): T[] =>
    request.principal === null ? list : list.filter((server) => seesServer(request.principal, server.id));
  app.get('/api/servers', async (request) => ({ servers: visibleTo(request, await servers.list()) }));

  // what guests see: name, game, port and state, nothing from the settings (passwords, paths)
  app.get('/api/guest/servers', async (request): Promise<{ servers: GuestServerView[] }> => ({
    servers: visibleTo(request, await servers.list()).map((server) => ({
      id: server.id,
      name: server.name,
      game: server.game,
      gameName: gameDefinition(server.game).name,
      port: server.port,
      installed: server.installState === 'installed',
      state: server.status.state,
      players: server.status.players.length > 0 ? server.status.players.length : (server.status.playerCount ?? 0),
      startedAt: server.status.startedAt,
    })),
  }));

  app.post('/api/servers', async (request, reply) => {
    const body = request.body as { game?: unknown } | null;
    const server =
      body !== null && typeof body === 'object' && body.game !== undefined && body.game !== 'minecraft'
        ? await servers.createForGame(body)
        : await servers.create(CreateServerSchema.parse(request.body));
    return reply.status(201).send({ server });
  });

  app.get('/api/servers/:serverId', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    return { server: await servers.get(serverId) };
  });

  app.patch('/api/servers/:serverId', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    const input = UpdateServerSchema.parse(request.body);
    // the Java program and its options decide what runs on this machine (-XX:OnOutOfMemoryError runs any command):
    // only the owner sets them
    if (request.principal !== null && request.principal.role !== 'owner' && (input.javaPath !== undefined || input.extraJvmArgs !== undefined)) {
      throw new AppError(403, 'OWNER_ONLY_SETTING', 'Only the owner of WorldFoundry can change the Java program and its options.');
    }
    if (request.principal !== null && request.principal.role !== 'owner' && input.sandbox !== undefined) {
      throw new AppError(403, 'OWNER_ONLY_SANDBOX', 'Only the owner of WorldFoundry can change the isolation of a server.');
    }
    if (request.principal !== null && request.principal.role !== 'owner' && (input.memoryLimitMb !== undefined || input.cpuLimitPercent !== undefined)) {
      throw new AppError(403, 'OWNER_ONLY_LIMITS', 'Only the owner of WorldFoundry can change the memory and CPU limits of a server.');
    }
    return servers.update(serverId, input);
  });

  app.patch('/api/servers/:serverId/game-settings', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    return { server: await servers.updateGameSettings(serverId, request.body ?? {}) };
  });

  app.delete('/api/servers/:serverId', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    const { confirm, backups } = deleteQuery.parse(request.query);
    if (confirm !== 'true') {
      throw new AppError(400, 'CONFIRMATION_REQUIRED', 'To delete, the parameter confirm=true must be provided.');
    }
    await servers.remove(serverId, backups);
    await services.users.forgetServer(serverId);
    await services.invites.forgetServer(serverId);
    await services.notify.forgetServer(serverId);
    await services.auth.reloadMembers();
    return { deleted: true };
  });

  app.post('/api/servers/:serverId/install', async (request, reply) => {
    const { serverId } = serverParams.parse(request.params);
    await install.enqueue(serverId, { checkJava: true });
    return reply.status(202).send({ server: await servers.get(serverId) });
  });

  // the installed program of the games from Steam and of Terraria: what is installed, and its update in place
  app.get('/api/servers/:serverId/update', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    const { check } = programUpdateQuery.parse(request.query);
    return { update: await install.programInfo(serverId, check === 'true') };
  });

  app.post('/api/servers/:serverId/update', async (request, reply) => {
    const { serverId } = serverParams.parse(request.params);
    await install.update(serverId, ProgramUpdateSchema.parse(request.body ?? {}));
    return reply.status(202).send({ server: await servers.get(serverId) });
  });

  // change of the Minecraft version: what it means (preview), start it, and how it goes
  app.get('/api/servers/:serverId/version/preview', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    const { mcVersion } = VersionPreviewQuerySchema.parse(request.query);
    return { preview: await versions.preview(serverId, mcVersion) };
  });

  app.post('/api/servers/:serverId/version', async (request, reply) => {
    const { serverId } = serverParams.parse(request.params);
    const input = VersionChangeSchema.parse(request.body);
    // mode "copy" creates a new server; only the owner may create servers
    if (input.mode === 'copy' && request.principal?.role !== 'owner') {
      throw new AppError(403, 'ACCOUNT_FORBIDDEN', 'Only the owner of WorldFoundry can create a copy as a new server.');
    }
    return reply.status(202).send({ job: await versions.start(serverId, input) });
  });

  app.get('/api/servers/:serverId/version/job', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    return { job: versions.job(serverId) };
  });

  // a second server from this one: what it would take, start it, and how far it is
  app.get('/api/servers/:serverId/clone/preview', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    return { preview: await clones.preview(serverId) };
  });

  app.post('/api/servers/:serverId/clone', async (request, reply) => {
    const { serverId } = serverParams.parse(request.params);
    return reply.status(202).send({ job: await clones.start(serverId, CloneServerSchema.parse(request.body)) });
  });

  app.get('/api/servers/:serverId/clone/job', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    return { job: clones.job(serverId) };
  });

  app.get('/api/servers/:serverId/install-log', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    const { tail } = installLogQuery.parse(request.query);
    await servers.get(serverId);
    return readInstallLog(path.join(config.serversDir, serverId), tail);
  });

  app.post('/api/servers/:serverId/start', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    const result = await manager.start(serverId);
    return { status: statusFor(request.principal, result.status), warnings: result.warnings, warningRefs: result.warningRefs };
  });

  app.post('/api/servers/:serverId/stop', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    return { status: statusFor(request.principal, await manager.stop(serverId)) };
  });

  app.post('/api/servers/:serverId/restart', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    const result = await manager.restart(serverId);
    return { status: statusFor(request.principal, result.status), warnings: result.warnings, warningRefs: result.warningRefs };
  });

  app.post('/api/servers/:serverId/kill', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    return { status: statusFor(request.principal, await manager.kill(serverId)) };
  });

  app.post('/api/servers/:serverId/command', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    const { command } = commandBody.parse(request.body);
    await manager.sendCommand(serverId, command);
    return { sent: true };
  });

  app.get('/api/servers/:serverId/console/history', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    const { limit } = historyQuery.parse(request.query);
    await servers.get(serverId);
    return { lines: manager.history(serverId, limit) };
  });

  app.get('/api/servers/:serverId/properties', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    return properties.read(serverId);
  });

  app.patch('/api/servers/:serverId/properties', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    return properties.patch(serverId, PropertiesPatchSchema.parse(request.body));
  });

  app.put('/api/servers/:serverId/properties/entries', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    return properties.setEntries(serverId, PropertiesEntriesPatchSchema.parse(request.body));
  });

  // server-icon.png: the raw PNG as the body (the interface scales the picture to 64 x 64 before the upload)
  app.get('/api/servers/:serverId/icon', async (request, reply) => {
    const { serverId } = serverParams.parse(request.params);
    const icon = await servers.icon(serverId);
    if (icon === null) throw new AppError(404, 'SERVER_ICON_NOT_FOUND', 'This server has no icon.');
    return reply.header('Content-Type', 'image/png').header('Cache-Control', 'no-cache').send(icon);
  });

  void app.register(async (scope) => {
    scope.addContentTypeParser('image/png', { parseAs: 'buffer', bodyLimit: MAX_ICON_BYTES }, (_request, body, done) => {
      done(null, body);
    });
    scope.put('/api/servers/:serverId/icon', { bodyLimit: MAX_ICON_BYTES }, async (request) => {
      const { serverId } = serverParams.parse(request.params);
      if (!Buffer.isBuffer(request.body)) throw new AppError(422, 'SERVER_ICON_INVALID', 'The server icon must be a PNG image.', undefined, { reason: 'not-png' });
      return servers.setIcon(serverId, request.body);
    });
  });

  app.delete('/api/servers/:serverId/icon', async (request) => {
    const { serverId } = serverParams.parse(request.params);
    return servers.removeIcon(serverId);
  });

  app.get('/api/properties/catalog', async () => ({ catalog: PROPERTY_CATALOG }));
}
