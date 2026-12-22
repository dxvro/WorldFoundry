import type {} from 'fastify';
import type { Member } from '../auth/users.js';
import type { AuthRole } from '../contract.js';
import type { RuntimeStatus } from '../process/types.js';

// Who is behind a request. The owner signs in with the password or AUTH_TOKEN; friends either share the guest password
// or have an account of their own (kind 'member') with the role operator or guest.
export interface Principal {
  role: AuthRole;
  kind: 'owner' | 'guest' | 'member';
  userId: string | null;
  name: string | null;
  // the servers this principal may see and use; null: all
  servers: readonly string[] | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    // who sent the request; null: nobody signed in (only public routes get that far)
    principal: Principal | null;
  }
}

export const OWNER: Principal = { role: 'owner', kind: 'owner', userId: null, name: null, servers: null };
export const SHARED_GUEST: Principal = { role: 'guest', kind: 'guest', userId: null, name: null, servers: null };

// Keys are "METHOD route-pattern", never the requested path (see PUBLIC_ROUTES in access.ts).
// A guest may see the servers (without settings) and start, stop or restart them.
export const GUEST_ROUTES: ReadonlySet<string> = new Set([
  'GET /api/guest/servers',
  'POST /api/servers/:serverId/start',
  'POST /api/servers/:serverId/stop',
  'POST /api/servers/:serverId/restart',
]);

// What every account of a friend may do for itself
const MEMBER_SELF_ROUTES: ReadonlySet<string> = new Set(['POST /api/auth/me/password']);

// Operators manage their servers (console, settings, mods, backups, players, worlds) and read what that needs. They
// cannot create or delete servers, change WorldFoundry itself (network, updates, notifications, keys, accounts) or
// end the sessions of others.
const OPERATOR_READ_ROUTES: ReadonlySet<string> = new Set([
  'GET /api/servers',
  'GET /api/guest/servers',
  'GET /api/games',
  'GET /api/loaders',
  'GET /api/loaders/:loader/mc-versions',
  'GET /api/loaders/:loader/versions',
  'GET /api/modrinth/categories',
  'GET /api/modpacks/search',
  'GET /api/modpacks/:projectId/versions',
  'GET /api/properties/catalog',
  'GET /api/system',
  'GET /api/system/disk',
  'GET /api/system/curseforge',
  // the update state: the live view reads it; applying an update stays with the owner
  'GET /api/system/update',
  'GET /api/java/runtimes',
  'GET /api/workshop/lookup',
  'GET /api/ark/workshop/lookup',
  'GET /api/events',
  'GET /api/openapi.json',
  'GET /api/activity',
]);

// exports of backups have random ids that only reach whoever started them; imports only make new servers (owner)
const OPERATOR_WORLD_ROUTES: ReadonlySet<string> = new Set(['GET /api/exports/:exportId', 'DELETE /api/exports/:exportId', 'GET /api/exports/:exportId/download']);

// the whole machine: only for principals that see every server
const UNRESTRICTED_READ_ROUTES: ReadonlySet<string> = new Set(['GET /api/system/usage', 'GET /api/system/usage/history', 'GET /api/system/storage']);

const SERVER_SCOPE = '/api/servers/:serverId';
// deleting a server, and own mod files: a file uploaded as a mod is a program that runs with the server, unlike the
// mods of Modrinth, CurseForge, Thunderstore or the Steam Workshop
const OWNER_ONLY_SERVER_ROUTES: ReadonlySet<string> = new Set([
  `DELETE ${SERVER_SCOPE}`,
  `POST ${SERVER_SCOPE}/custom-mods`,
  // a copy is a new server
  `POST ${SERVER_SCOPE}/clone`,
  `GET ${SERVER_SCOPE}/clone/preview`,
  `GET ${SERVER_SCOPE}/clone/job`,
]);

export function isServerRoute(routeUrl: string): boolean {
  return routeUrl === SERVER_SCOPE || routeUrl.startsWith(`${SERVER_SCOPE}/`);
}

// whether a principal may use a matched route at all (the server restriction is checked separately)
export function permits(principal: Principal, method: string, routeUrl: string): boolean {
  if (principal.role === 'owner') return true;
  const key = `${method === 'HEAD' ? 'GET' : method} ${routeUrl}`;
  if (principal.kind === 'member' && MEMBER_SELF_ROUTES.has(key)) return true;
  if (principal.role === 'guest') return GUEST_ROUTES.has(key);
  // operator
  if (OWNER_ONLY_SERVER_ROUTES.has(key)) return false;
  if (isServerRoute(routeUrl)) return true;
  if (OPERATOR_READ_ROUTES.has(key) || OPERATOR_WORLD_ROUTES.has(key)) return true;
  return principal.servers === null && UNRESTRICTED_READ_ROUTES.has(key);
}

// whether a principal may see a server
export const seesServer = (principal: Principal | null, serverId: string): boolean =>
  principal !== null && (principal.servers === null || principal.servers.includes(serverId));

// The status of a server as this principal may see it: the diagnosis names mods, files and limits, which a guest does not get
export function statusFor(principal: Principal | null, status: RuntimeStatus): RuntimeStatus {
  if (principal?.role !== 'guest') return status;
  const { diagnosis: _hidden, ...rest } = status;
  return rest;
}

export function actorOf(principal: Principal | null): { actorKind: 'owner' | 'guest' | 'member' | 'anonymous'; actorName: string | null } {
  if (principal === null) return { actorKind: 'anonymous', actorName: null };
  return { actorKind: principal.kind, actorName: principal.name };
}

export const principalOfMember = (member: Member): Principal => ({ role: member.role, kind: 'member', userId: member.id, name: member.name, servers: member.servers });
