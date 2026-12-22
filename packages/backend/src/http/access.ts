import { posix } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ActivityLog } from '../activity/log.js';
import type { EventBus } from '../events/bus.js';
import type { Auth, AuthMethod } from './auth.js';
import { AppError } from './errors.js';
import { attemptOr429 } from './login-limiter.js';
import { actorOf, permits, seesServer, type Principal } from './permissions.js';
import { dropUpgradeAfterResponse } from './upgrade.js';

// Keys are "METHOD route-pattern" of the matched route, never the requested path, so percent-encoding or
// dot segments cannot turn a protected route into a public one. Every other matched route needs a login.
// The last four entries are the catch-all patterns of the static frontend.
export const PUBLIC_ROUTES: ReadonlySet<string> = new Set([
  'GET /api/health',
  'HEAD /api/health',
  'POST /api/auth/login',
  'GET /api/auth/status',
  'POST /api/auth/logout',
  // a friend with an invitation link has no account yet; the token in the body is checked
  'POST /api/auth/invites/check',
  'POST /api/auth/invites/accept',
  'GET /',
  'HEAD /',
  'GET /*',
  'HEAD /*',
]);

const CATCH_ALL_ROUTES: ReadonlySet<string> = new Set(['GET /*', 'HEAD /*']);

// Unmatched requests are answered 404, but anything that could be meant as an API path (after decoding
// and normalising) is treated as protected, so a probe cannot tell which API paths exist.
export function targetsApi(url: string): boolean {
  let path = url.split('?')[0] ?? '';
  try {
    path = decodeURIComponent(path);
  } catch {
    return true;
  }
  const normalized = posix.normalize(path.replaceAll('\\', '/')).toLowerCase();
  return normalized === '/api' || normalized.startsWith('/api/');
}

declare module 'fastify' {
  interface FastifyRequest {
    // who sent the request; null: nobody signed in (only public routes get that far)
    principal: Principal | null;
    // the id of the session cookie that authenticated the request; null for bearer token, no login or anonymous
    sessionId: string | null;
    // how the request was authenticated; null when anonymous
    authMethod: AuthMethod | null;
  }
}

const serverIdOf = (request: FastifyRequest): string | undefined => {
  const params = request.params as Record<string, unknown> | undefined;
  const value = params?.serverId;
  return typeof value === 'string' ? value : undefined;
};

// Finds out who sent a request, refuses what they may not do, and records every change
export function registerAccess(app: FastifyInstance, auth: Auth, { activity, bus }: { activity?: ActivityLog; bus?: EventBus }): void {
  app.decorateRequest('principal', null);
  app.decorateRequest('sessionId', null);
  app.decorateRequest('authMethod', null);
  app.addHook('onRequest', async (request, reply) => {
    const route = `${request.method} ${request.routeOptions.url ?? ''}`;
    const api = targetsApi(request.url);
    // static files and frontend pages are public and never inspect request.principal
    if (!api && (request.is404 || PUBLIC_ROUTES.has(route))) return;
    await auth.refreshIfStale();
    const token = auth.checkToken(request);
    if (token.reached) {
      bus?.emit({ type: 'auth.blocked', ip: request.ip, minutes: auth.limiter.blockMinutes });
      await activity?.record({ actorKind: 'anonymous', action: 'login.failed', detail: { ip: request.ip, step: 'token' } });
    }
    const identity = auth.authenticate(request, token);
    const principal = identity?.principal ?? null;
    request.principal = principal;
    request.sessionId = identity?.sessionId ?? null;
    request.authMethod = identity?.method ?? null;
    if (principal?.role === 'owner') return;
    // the static catch-all also matches /api/... paths that have no route of their own; those stay protected
    const isPublic = !request.is404 && PUBLIC_ROUTES.has(route) && !(CATCH_ALL_ROUTES.has(route) && api);
    if (isPublic) return;
    if (principal === null) {
      dropUpgradeAfterResponse(request, reply);
      if (token.retryAfter > 0) attemptOr429({ ok: false, retryAfter: token.retryAfter }, reply);
      throw new AppError(401, 'UNAUTHORIZED', 'Sign-in required. Please sign in.');
    }
    if (request.is404 || !permits(principal, request.method, request.routeOptions.url ?? '')) {
      dropUpgradeAfterResponse(request, reply);
      if (principal.role === 'guest') throw new AppError(403, 'GUEST_FORBIDDEN', 'Guests can only start, stop and restart servers.');
      throw new AppError(403, 'ACCOUNT_FORBIDDEN', 'Your account may not do this. Ask the owner of WorldFoundry.');
    }
    const serverId = serverIdOf(request);
    if (serverId !== undefined && !seesServer(principal, serverId)) {
      dropUpgradeAfterResponse(request, reply);
      throw new AppError(403, 'SERVER_FORBIDDEN', 'Your account has no access to this server.');
    }
  });

  // every change made through the API lands in the activity log, with who made it
  if (activity !== undefined) {
    app.addHook('onResponse', async (request, reply) => {
      if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') return;
      const route = request.routeOptions.url ?? '';
      if (!route.startsWith('/api/') || route.startsWith('/api/auth/') || reply.statusCode >= 400) return;
      await activity.record({
        ...actorOf(request.principal),
        action: `${request.method} ${route}`,
        serverId: serverIdOf(request) ?? null,
        detail: { status: reply.statusCode },
      });
    });
  }
}
