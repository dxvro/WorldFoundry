import { collectRoutes, registerOpenApiRoute } from './http/openapi.js';
import { compile as compileTrust } from '@fastify/proxy-addr';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AppConfig } from './config/env.js';
import type { Db } from './db/client.js';
import { registerApiCompression } from './http/compression.js';
import { errorHandler, notFoundHandler } from './http/errors.js';
import { applySecurityHeaders, registerFrontend } from './http/frontend.js';
import { registerHostGuard } from './http/host.js';
import { registerOriginGuard } from './http/origin.js';
import { registerAuth } from './http/routes/auth.js';
import { registerBackupRoutes } from './http/routes/backups.js';
import { registerGameRoutes } from './http/routes/games.js';
import { registerGameFeatureGuard } from './http/game-features.js';
import { registerHealthRoutes } from './http/routes/health.js';
import { registerInviteRoutes } from './http/routes/invites.js';
import { registerTailscaleRoutes } from './http/routes/tailscale.js';
import { registerJavaRoutes } from './http/routes/java.js';
import { registerModRoutes } from './http/routes/mods.js';
import { registerModpackRoutes } from './http/routes/modpacks.js';
import { registerCurseForgeRoutes } from './http/routes/curseforge.js';
import { registerModConfigRoutes } from './http/routes/mod-configs.js';
import { registerConfigFileRoutes } from './http/routes/config-files.js';
import { registerLogRoutes } from './http/routes/logs.js';
import { registerWorkshopRoutes } from './http/routes/workshop.js';
import { registerFicsitRoutes } from './http/routes/ficsit.js';
import { registerSatisfactoryRoutes } from './http/routes/satisfactory.js';
import { registerThunderstoreRoutes } from './http/routes/thunderstore.js';
import { registerCustomModRoutes } from './http/routes/custom-mods.js';
import { registerGamePlayerRoutes } from './http/routes/game-players.js';
import { registerArkModRoutes } from './http/routes/ark-mods.js';
import { registerTerrariaModRoutes } from './http/routes/terraria-mods.js';
import { registerNetworkRoutes } from './http/routes/network.js';
import { registerNotificationRoutes } from './http/routes/notifications.js';
import { registerDiscordRoutes } from './http/routes/discord.js';
import { registerPlayerRoutes } from './http/routes/players.js';
import { registerServerRoutes } from './http/routes/servers.js';
import { registerSystemRoutes } from './http/routes/system.js';
import { registerUpdateRoutes } from './http/routes/update.js';
import { registerActivityRoutes } from './http/routes/activity.js';
import { registerBackupTargetRoutes } from './http/routes/backup-target.js';
import { registerWorldIoRoutes } from './http/routes/worldio.js';
import { registerWebSocketRoutes } from './http/ws.js';
import { serializeError } from './lib/logger.js';
import { readVersion } from './lib/version.js';
import { createServices, type ServiceOptions, type Services } from './services.js';
import { unsealGameSettings } from './settings/secrets.js';

declare module 'fastify' {
  interface FastifyInstance {
    services: Services;
  }
}

// shorter access tokens keep working, with a warning at the start
const SHORT_TOKEN = 16;

export interface AppContext {
  db: Db;
  config: AppConfig;
  version: string;
  services: Services;
}

export interface BuildAppOptions extends Omit<ServiceOptions, 'logger'> {
  // tests: captures serialized pino lines instead of writing to stdout
  logStream?: { write(chunk: string): void };
}

export function buildApp(options: BuildAppOptions): FastifyInstance {
  const { db, config, logStream, ...serviceOptions } = options;
  // Proxies whose X-Forwarded-For/-Proto are believed: those of TRUST_PROXY, and Tailscale on this machine while the
  // public link is open. The services exist only after the application, and no request arrives before them.
  const configuredProxy = config.trustProxy === undefined || config.trustProxy.length === 0 ? null : compileTrust(config.trustProxy);
  let tailscaleProxy: (address: string) => boolean = () => false;
  const app = Fastify({
    logger: {
      level: config.logLevel,
      serializers: { err: serializeError },
      ...(logStream === undefined ? {} : { stream: logStream }),
    },
    forceCloseConnections: true,
    // behind a reverse proxy (HTTPS): the client address for the login limit and the protocol for the Secure cookie
    trustProxy: (address, hop) => configuredProxy?.(address, hop) === true || (hop === 0 && tailscaleProxy(address)),
    // A world upload of 50 GB or more runs for hours: neither the whole request (Node's default is 5 minutes, Fastify's
    // 0) nor an idle-looking socket may be cut off. Pinned here so a changed default cannot silently break big imports.
    requestTimeout: 0,
    connectionTimeout: 0,
  });
  const services = createServices({ ...serviceOptions, db, config, logger: app.log });
  tailscaleProxy = (address) => services.tailscale.trustsProxy(address);
  if (config.authToken !== undefined && config.authToken.length < SHORT_TOKEN) {
    app.log.warn(`AUTH_TOKEN has fewer than ${SHORT_TOKEN} characters. It opens everything without two-step login; please use a long random one.`);
  }
  const context: AppContext = { db, config, version: readVersion(), services };

  // clients send POSTs without a body but with Content-Type: application/json; that must not be a 400
  const parseJson = app.getDefaultJsonParser('error', 'error');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    if (typeof body !== 'string' || body.trim() === '') {
      done(null, undefined);
      return;
    }
    void parseJson(request, body, done);
  });
  // Any other Content-Type (HTTP clients such as PowerShell's Invoke-RestMethod send a bodiless POST as
  // application/x-www-form-urlencoded) is fine as long as the body is empty; a real body of another type is a 415.
  // The built-in text/plain parser is dropped so that it ends up here as well. The raw import upload brings its own
  // parser in its own scope.
  app.removeContentTypeParser('text/plain');
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => {
    if (Buffer.isBuffer(body) && body.length === 0) {
      done(null, undefined);
      return;
    }
    done(Object.assign(new Error('Unsupported Media Type'), { statusCode: 415 }));
  });

  app.decorate('services', services);
  // every API route registered from here on is listed in /api/openapi.json
  const apiRoutes = collectRoutes(app);
  app.setErrorHandler(errorHandler);
  applySecurityHeaders(app, { hsts: config.hsts === true });
  registerApiCompression(app);
  const frontend = config.frontendDir === undefined ? null : registerFrontend(app, config.frontendDir);
  app.setNotFoundHandler(frontend === null ? notFoundHandler : frontend.notFound);
  registerHostGuard(app, config.allowedHosts, services.tailscale);
  registerOriginGuard(app, config.allowedOrigins);
  registerAuth(app, services.auth, { users: services.users, activity: services.activity, bus: services.bus });
  const sockets = registerWebSocketRoutes(app, context, options.timings?.wsHeartbeatMs);
  // a new, reset or first password revokes every open socket (clients reconnect with their credential)
  services.auth.onCredentialChange(sockets.closeAll);
  // signing out one browser closes only its own sockets
  services.auth.onSessionEnded(sockets.closeSession);
  registerGameFeatureGuard(app, db);
  registerHealthRoutes(app, context);
  registerGameRoutes(app);
  registerSystemRoutes(app, context);
  registerNetworkRoutes(app, context);
  registerTailscaleRoutes(app, services.tailscale);
  registerInviteRoutes(app, services);
  registerNotificationRoutes(app, services.notify);
  registerDiscordRoutes(app, services.discord);
  registerUpdateRoutes(app, context);
  registerJavaRoutes(app, context);
  registerBackupRoutes(app, context);
  registerServerRoutes(app, context);
  registerPlayerRoutes(app, context);
  registerModRoutes(app, services.mods, services);
  registerModpackRoutes(app, services.modpacks, services.modpackUpdates);
  registerCurseForgeRoutes(app, services.curseforge, services.mods);
  registerConfigFileRoutes(app, services.configFiles);
  registerModConfigRoutes(app, services.modConfigs);
  registerLogRoutes(app, services.logFiles);
  registerWorkshopRoutes(app, services.workshop);
  registerFicsitRoutes(app, services.ficsit);
  registerSatisfactoryRoutes(app, services.satisfactoryAccess);
  registerThunderstoreRoutes(app, services.thunderstore);
  registerCustomModRoutes(app, services.customMods, services.imports.maxUploadBytes);
  registerGamePlayerRoutes(app, services.gamePlayers);
  registerArkModRoutes(app, services.arkMods);
  registerTerrariaModRoutes(app, services.terrariaMods);
  registerWorldIoRoutes(app, context);
  registerActivityRoutes(app, services.activity);
  registerBackupTargetRoutes(app, services.offsite, services.remoteCopies);
  registerOpenApiRoute(app, apiRoutes, context.version);

  // Boot sequence: recover whatever the last run left half done, then start the background services. The
  // autostart of servers is not awaited, so the HTTP server comes up at once.
  app.addHook('onReady', async () => {
    const recover = async (label: string, task: () => Promise<number>): Promise<void> => {
      try {
        const count = await task();
        if (count > 0) app.log.warn({ count }, label);
      } catch (error) {
        app.log.error({ err: error }, `${label} (check failed)`);
      }
    };
    // a restored database copy holds sealed game passwords; open them before any adapter or autostart reads them
    await recover('Game passwords from a restored database copy were decrypted', () => unsealGameSettings(db, services.secrets, app.log));
    await recover('Unfinished copies of servers were removed', () => services.clones.recoverInterrupted());
    await recover('Interrupted installations were marked as failed', () => services.install.recoverInterrupted());
    await recover('Incomplete Java runtimes were removed', () => services.java.cleanup());
    await recover('Interrupted backups were marked as failed', () => services.backups.recoverInterrupted());
    await recover('Worlds of interrupted resets were put back', () => services.worldResets.recoverInterrupted());
    await recover('Diagnoses of crashed servers were read', async () => {
      await services.manager.restoreDiagnoses();
      return 0;
    });
    await services.auth.refresh();
    await services.tailscale.load();
    await recover('Old activity entries were removed', () => services.activity.prune());
    await recover('Leftovers of world export, world import and mod downloads could not be cleaned up', async () => {
      await services.exports.recoverInterrupted();
      await services.imports.recoverInterrupted();
      await services.gameWorlds.recoverInterrupted();
      await services.terrariaMods.recoverInterrupted();
      return 0;
    });
    // deletes what was collected above; not awaited, it may take longer than Fastify lets this hook run (10 seconds)
    services.leftovers.start();
    services.exports.start();
    services.imports.start();
    services.backupScheduler.start();
    services.offsite.start();
    services.restartScheduler.start();
    services.idleStop.start();
    services.modWatch.start();
    services.usage.start();
    services.tailscale.start();
    services.notify.start();
    services.discord.start();
    void services.update.start().catch((error: unknown) => app.log.error({ err: error }, 'Starting the update check failed'));
    // after a deliberate restart (network settings) the servers that ran before come back once the autostart is through
    void services.autostart
      .run()
      .then(
        (report) => {
          if (report.started.length + report.failed.length > 0) app.log.info(report, 'Autostart finished');
        },
        (error: unknown) => app.log.error({ err: error }, 'Autostart failed'),
      )
      .then(() => services.restart.resumeServers())
      .catch((error: unknown) => app.log.error({ err: error }, 'Starting the servers after the restart failed'));
  });
  // safety net for embedders: closing the app never leaves a server process behind
  app.addHook('onClose', async () => {
    services.backupScheduler.stop();
    services.backups.stopChecks();
    services.offsite.stop();
    services.restartScheduler.stop();
    services.idleStop.stop();
    services.modWatch.stop();
    services.usage.stop();
    await services.usage.flush();
    services.notify.stop();
    await services.discord.shutdown();
    services.tailscale.stop();
    services.update.stop();
    await services.manager.shutdown(config.stopTimeoutMs + 15_000);
    await services.leftovers.shutdown();
    await services.clones.shutdown();
    await services.exports.shutdown();
    await services.imports.shutdown();
    await services.remoteCopies.shutdown();
    await services.backups.shutdown();
    await services.offsite.idle();
    services.java.shutdown();
    await services.terrariaMods.shutdown();
    await services.modpackUpdates.shutdown();
    await services.install.shutdown();
  });

  return app;
}
