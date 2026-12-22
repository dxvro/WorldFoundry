import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { targetsApi } from './access.js';
import { notFoundHandler } from './errors.js';
import { IMAGE_HOSTS } from '../lib/images.js';

const SPA_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD']);
const COMPRESSIBLE_STATIC_EXTS: ReadonlySet<string> = new Set(['.js', '.css', '.html', '.svg', '.json', '.webmanifest']);

// setHeaders receives the path of the file actually sent, which ends in .br or .gz when pre-compressed.
function stripCompressionExt(filePath: string): string {
  const lower = filePath.toLowerCase();
  return lower.endsWith('.br') || lower.endsWith('.gz') ? lower.slice(0, -3) : lower;
}

// Pre-compressed sidecars are internal build artifacts, never public URLs of their own.
function isPrecompressedSidecarPath(url: string): boolean {
  let pathname = url.split('?')[0] ?? '';
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // malformed percent-encoding: still check the raw path
  }
  const lower = pathname.toLowerCase();
  return lower.endsWith('.br') || lower.endsWith('.gz');
}

const HINT_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>WorldFoundry: web interface missing</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;background:#12151b;color:#e6e9ef}code{background:#232833;padding:.1em .4em;border-radius:4px}</style>
</head>
<body>
<h1>The web interface has not been built yet</h1>
<p>The server is running and the API is available at <code>/api</code>. The interface is missing because it has not been built yet.</p>
<p>Please run <code>npm run build</code> in the project folder and then restart the server (<code>npm start</code>).</p>
</body>
</html>
`;

// A path that names a file (has an extension) must never fall back to index.html; a missing script or image
// has to stay a 404 instead of arriving as HTML.
function isPageRequest(request: FastifyRequest): boolean {
  if (!SPA_METHODS.has(request.method) || targetsApi(request.url)) return false;
  const pathname = request.url.split('?')[0] ?? '';
  return !(pathname.split('/').pop() ?? '').includes('.');
}

export function isFrontendBuilt(dir: string): boolean {
  return existsSync(path.join(dir, 'index.html'));
}

// CSP for HTML responses. connect-src names the request's own host explicitly because not every browser
// counts ws:// and wss:// as 'self'; the Host header was validated by the host guard before this runs.
export function contentSecurityPolicy(host: string | undefined): string {
  const socketHosts = host === undefined ? '' : ` ws://${host} wss://${host}`;
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    // mod pictures: Modrinth (Minecraft), ficsit.app (Satisfactory), Steam Workshop (Project Zomboid, ARK)
    `img-src 'self' ${IMAGE_HOSTS.join(' ')}`,
    "font-src 'self'",
    `connect-src 'self'${socketHosts}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export const API_CSP = "default-src 'none'; frame-ancestors 'none'";

// Browser features the interface never uses. The clipboard is left out: the copy buttons write to it.
const PERMISSIONS_POLICY = ['accelerometer', 'camera', 'display-capture', 'geolocation', 'gyroscope', 'hid', 'magnetometer', 'microphone', 'midi', 'payment', 'screen-wake-lock', 'serial', 'usb', 'xr-spatial-tracking']
  .map((feature) => `${feature}=()`)
  .join(', ');

// 180 days, for this host name only
const HSTS = `max-age=${180 * 24 * 3600}`;

// hsts: only on request (HSTS in the configuration). Browsers apply it to every port of the host name, and WorldFoundry
// is often reached under one name both ways, for example the Tailscale name with the public link and with port 3000.
export function applySecurityHeaders(app: FastifyInstance, options: { hsts?: boolean } = {}): void {
  app.addHook('onSend', async (request, reply, payload) => {
    void reply.header('X-Content-Type-Options', 'nosniff');
    void reply.header('Referrer-Policy', 'no-referrer');
    void reply.header('X-Frame-Options', 'DENY');
    void reply.header('Permissions-Policy', PERMISSIONS_POLICY);
    // browsers ignore the first one on plain HTTP
    void reply.header('Cross-Origin-Opener-Policy', 'same-origin');
    void reply.header('Cross-Origin-Resource-Policy', 'same-origin');
    if (options.hsts === true && request.protocol === 'https') void reply.header('Strict-Transport-Security', HSTS);
    if (targetsApi(request.url)) {
      if (reply.getHeader('cache-control') === undefined) void reply.header('Cache-Control', 'no-store');
      void reply.header('Content-Security-Policy', API_CSP);
      return payload;
    }
    const type = reply.getHeader('content-type');
    if (typeof type === 'string' && type.toLowerCase().startsWith('text/html')) {
      void reply.header('Content-Security-Policy', contentSecurityPolicy(request.headers.host));
    }
    return payload;
  });
}

export interface FrontendRegistration {
  notFound: (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply>;
}

// Serves the built frontend. The catch-all route is public (see PUBLIC_ROUTES) but the auth hook still
// treats anything that decodes to /api/... as protected, so only real files and page routes are open.
export function registerFrontend(app: FastifyInstance, dir: string): FrontendRegistration {
  if (!isFrontendBuilt(dir)) {
    app.log.warn(`The web interface was not found (${dir}). Please run "npm run build".`);
    const hint = (_request: FastifyRequest, reply: FastifyReply): FastifyReply =>
      reply.type('text/html; charset=utf-8').header('Cache-Control', 'no-store').send(HINT_PAGE);
    app.get('/', hint);
    return {
      notFound: async (request, reply) => {
        if (isPageRequest(request)) return hint(request, reply);
        notFoundHandler(request, reply);
        return reply;
      },
    };
  }
  app.addHook('preHandler', async (request, reply) => {
    if (targetsApi(request.url) || !isPrecompressedSidecarPath(request.url)) return;
    notFoundHandler(request, reply);
    return reply;
  });
  void app.register(fastifyStatic, {
    root: dir,
    index: 'index.html',
    dotfiles: 'ignore',
    redirect: false,
    cacheControl: false,
    preCompressed: true,
    setHeaders: (reply, filePath) => {
      const immutable = filePath.split(path.sep).join('/').includes('/assets/');
      void reply.header('Cache-Control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache');
      const ext = path.extname(stripCompressionExt(filePath));
      if (ext === '.webmanifest') void reply.header('Content-Type', 'application/manifest+json; charset=utf-8');
      if (COMPRESSIBLE_STATIC_EXTS.has(ext)) void reply.header('Vary', 'Accept-Encoding');
    },
  });
  return {
    notFound: async (request, reply) => {
      if (isPageRequest(request)) return reply.sendFile('index.html');
      notFoundHandler(request, reply);
      return reply;
    },
  };
}
