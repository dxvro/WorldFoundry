import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { BackupCheckSettingsSchema, BackupScheduleSchema, CreateBackupSchema, UpdateBackupNoteSchema } from '../backups/service.js';
import { TmodInstallSchema, TmodToggleSchema, TmodUpdateSchema } from '../games/terraria/mods.js';
import { ModConfigSaveSchema } from '../games/mod-configs.js';
import { SatisfactoryClaimSchema, SatisfactoryPasswordChangeSchema, SatisfactoryPasswordCheckSchema } from '../games/satisfactory/access.js';
import { ArkModsSaveSchema } from '../games/ark/mods.js';
import { WorkshopSaveSchema } from '../games/zomboid/workshop.js';
import { CreateNotificationTargetSchema, UpdateNotificationTargetSchema } from '../notify/service.js';
import { DiscordBotUpdateSchema } from '../discord/settings.js';
import { BanBodySchema, IpBanBodySchema, OpBodySchema, WhitelistBodySchema, WhitelistEnabledBodySchema } from '../players/schemas.js';
import { SandboxSchema } from '../process/sandbox.js';
import { PropertiesEntriesPatchSchema } from '../properties/catalog.js';
import { PropertiesPatchSchema } from '../properties/typed.js';
import { CreateServerSchema, ProgramUpdateSchema, UpdateServerSchema } from '../servers/schemas.js';
import { CloneServerSchema } from '../servers/clone.js';
import { VersionChangeSchema } from '../servers/version-change.js';
import { ModpackUpdateSchema } from '../modpacks/update.js';
import { PUBLIC_ROUTES } from './access.js';
import { GuestPasswordSchema, LoginSchema, OwnPasswordSchema, TotpDisableSchema, TotpEnableSchema, TotpSetupSchema, PasswordChangeSchema } from './routes/auth.js';
import { SESSION_COOKIE } from './sessions.js';
import { CreateMemberSchema, UpdateMemberSchema } from '../auth/users.js';
import { AcceptInviteSchema, CheckInviteSchema, CreateInviteSchema } from '../auth/invites.js';
import { PublicLinkSchema } from './routes/tailscale.js';
import { permits, type Principal } from './permissions.js';
import { FetchCopySchema, FetchDatabaseSchema } from '../backups/copies.js';
import { BackupTargetSchema } from '../backups/offsite.js';
import { ResetWorldSchema } from '../worldio/reset-service.js';

// GET /api/openapi.json: an OpenAPI 3.1 description built from the routes the application really registers, so it
// cannot fall behind them. Request bodies are described where a route checks its body with one shared schema;
// docs/API.md stays the place for answers, errors and behaviour.

type ZodSchema = z.ZodType;

// "METHOD route" → the schema the route parses its body with (the test checks that every key is a real route)
export const BODY_SCHEMAS: Readonly<Record<string, ZodSchema>> = {
  'POST /api/servers': CreateServerSchema,
  'PATCH /api/servers/:serverId': UpdateServerSchema,
  'POST /api/servers/:serverId/update': ProgramUpdateSchema,
  'POST /api/servers/:serverId/clone': CloneServerSchema,
  'POST /api/servers/:serverId/reset-world': ResetWorldSchema,
  'POST /api/servers/:serverId/version': VersionChangeSchema,
  'POST /api/servers/:serverId/modpack/preview': ModpackUpdateSchema,
  'POST /api/servers/:serverId/modpack/update': ModpackUpdateSchema,
  'PATCH /api/servers/:serverId/properties': PropertiesPatchSchema,
  'PUT /api/servers/:serverId/properties/entries': PropertiesEntriesPatchSchema,
  'POST /api/servers/:serverId/backups': CreateBackupSchema,
  'PATCH /api/servers/:serverId/backups/schedule': BackupScheduleSchema,
  'PATCH /api/servers/:serverId/backups/:backupId': UpdateBackupNoteSchema,
  'POST /api/servers/:serverId/players/whitelist': WhitelistBodySchema,
  'POST /api/servers/:serverId/players/whitelist-enabled': WhitelistEnabledBodySchema,
  'POST /api/servers/:serverId/players/ops': OpBodySchema,
  'POST /api/servers/:serverId/players/banned-players': BanBodySchema,
  'POST /api/servers/:serverId/players/banned-ips': IpBanBodySchema,
  'POST /api/system/notifications/targets': CreateNotificationTargetSchema,
  'PATCH /api/system/notifications/targets/:targetId': UpdateNotificationTargetSchema,
  'PATCH /api/system/discord': DiscordBotUpdateSchema,
  'PUT /api/servers/:serverId/mod-configs/file': ModConfigSaveSchema,
  'PUT /api/servers/:serverId/workshop': WorkshopSaveSchema,
  'PUT /api/servers/:serverId/ark-mods': ArkModsSaveSchema,
  'POST /api/servers/:serverId/satisfactory/claim': SatisfactoryClaimSchema,
  'PUT /api/servers/:serverId/satisfactory/password': SatisfactoryPasswordChangeSchema,
  'POST /api/servers/:serverId/satisfactory/password/check': SatisfactoryPasswordCheckSchema,
  'POST /api/servers/:serverId/terraria-mods': TmodInstallSchema,
  'POST /api/servers/:serverId/terraria-mods/update': TmodUpdateSchema,
  'PATCH /api/servers/:serverId/terraria-mods/:name': TmodToggleSchema,
  'POST /api/auth/login': LoginSchema,
  'POST /api/auth/password': PasswordChangeSchema,
  'PUT /api/auth/guest': GuestPasswordSchema,
  'POST /api/auth/users': CreateMemberSchema,
  'PATCH /api/auth/users/:userId': UpdateMemberSchema,
  'POST /api/auth/me/password': OwnPasswordSchema,
  'POST /api/auth/totp/setup': TotpSetupSchema,
  'POST /api/auth/totp/enable': TotpEnableSchema,
  'POST /api/auth/totp/disable': TotpDisableSchema,
  'POST /api/auth/invites': CreateInviteSchema,
  'POST /api/auth/invites/check': CheckInviteSchema,
  'POST /api/auth/invites/accept': AcceptInviteSchema,
  'PUT /api/system/tailscale/public-link': PublicLinkSchema,
  'PUT /api/system/sandbox': SandboxSchema,
  'PUT /api/system/backup-check': BackupCheckSettingsSchema,
  'PUT /api/system/backup-target': BackupTargetSchema,
  'POST /api/system/backup-target/copies/fetch': FetchCopySchema,
  'POST /api/system/backup-target/copies/database': FetchDatabaseSchema,
};

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

export interface RouteEntry {
  method: string;
  url: string;
}

// Must run before the routes are registered: it remembers every API route as it is added.
export function collectRoutes(app: FastifyInstance): RouteEntry[] {
  const routes: RouteEntry[] = [];
  app.addHook('onRoute', (route) => {
    if (!route.url.startsWith('/api/')) return;
    for (const method of [route.method].flat()) {
      if (METHODS.has(method)) routes.push({ method, url: route.url });
    }
  });
  return routes;
}

const SAMPLE_OPERATOR: Principal = { role: 'operator', kind: 'member', userId: 'x', name: 'x', servers: null };
const SAMPLE_GUEST: Principal = { role: 'guest', kind: 'member', userId: 'x', name: 'x', servers: null };
const rolesFor = (method: string, url: string): string[] => [
  'owner',
  ...(permits(SAMPLE_OPERATOR, method, url) ? ['operator'] : []),
  ...(permits(SAMPLE_GUEST, method, url) ? ['guest'] : []),
];

// /api/servers/:serverId/mods/:modId → /api/servers/{serverId}/mods/{modId}
const openApiPath = (url: string): string => url.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
const pathParams = (url: string): string[] => [...url.matchAll(/:([A-Za-z0-9_]+)/g)].map((match) => match[1] as string);
// the first part after /api/ groups the routes: servers, system, auth …
const tagOf = (url: string): string => url.split('/')[2] ?? 'api';

function bodySchema(schema: ZodSchema): unknown {
  try {
    return z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  } catch {
    return { type: 'object' };
  }
}

export function buildOpenApi(routes: readonly RouteEntry[], version: string): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  const sorted = [...routes].sort((a, b) => a.url.localeCompare(b.url) || a.method.localeCompare(b.method));
  for (const { method, url } of sorted) {
    const key = `${method} ${url}`;
    const params = pathParams(url);
    const schema = BODY_SCHEMAS[key];
    const operation: Record<string, unknown> = {
      operationId: `${method.toLowerCase()}${url.replace(/[^A-Za-z0-9]+(.)?/g, (_match, next: string | undefined) => (next ?? '').toUpperCase())}`,
      tags: [tagOf(url)],
      ...(params.length === 0 ? {} : { parameters: params.map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } })) }),
      ...(schema === undefined ? {} : { requestBody: { required: true, content: { 'application/json': { schema: bodySchema(schema) } } } }),
      responses: {
        default: { description: 'JSON answer; errors are { error: { code, message, details? } } (see docs/API.md)' },
      },
      ...(PUBLIC_ROUTES.has(key) ? { security: [] } : {}),
      // who may call it: the owner always; operators and guests (accounts or the guest password) as listed
      'x-worldfoundry-roles': PUBLIC_ROUTES.has(key) ? ['public'] : rolesFor(method, url),
    };
    (paths[openApiPath(url)] ??= {})[method.toLowerCase()] = operation;
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'WorldFoundry API',
      version,
      description: 'The HTTP interface of WorldFoundry. Answers, errors and behaviour are described in docs/API.md.',
      license: { name: 'GPL-3.0-only', identifier: 'GPL-3.0-only' },
    },
    components: {
      securitySchemes: {
        session: { type: 'apiKey', in: 'cookie', name: SESSION_COOKIE },
        token: { type: 'http', scheme: 'bearer', description: 'AUTH_TOKEN of the configuration file' },
      },
    },
    security: [{ session: [] }, { token: [] }],
    paths,
  };
}

export function registerOpenApiRoute(app: FastifyInstance, routes: readonly RouteEntry[], version: string): void {
  let cached: Record<string, unknown> | null = null;
  app.get('/api/openapi.json', async () => (cached ??= buildOpenApi(routes, version)));
}
