import { posix } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import type { FastifyInstance, FastifyReply } from 'fastify';

const gzipAsync = promisify(gzip);

const MIN_COMPRESS_BYTES = 2048;
const GZIP_LEVEL = 5;

function parseQuality(params: readonly string[]): number {
  for (const raw of params) {
    const eq = raw.indexOf('=');
    if (eq < 0) continue;
    if (raw.slice(0, eq).trim().toLowerCase() !== 'q') continue;
    const value = raw.slice(eq + 1).trim();
    if (!/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(value)) return 0;
    return Number(value);
  }
  return 1;
}

// Parses Accept-Encoding per RFC 9110: respects q-values, explicit gzip;q=0 overrides a wildcard,
// and an absent header is treated as plain-only so callers that do not advertise gzip stay uncompressed.
export function acceptsGzip(header: string | readonly string[] | undefined): boolean {
  if (header === undefined) return false;
  const raw = typeof header === 'string' ? header : header.join(',');
  let gzipQ: number | null = null;
  let starQ: number | null = null;
  for (const part of raw.split(',')) {
    const segments = part.split(';');
    const coding = (segments[0] ?? '').trim().toLowerCase();
    if (coding === '') continue;
    const q = parseQuality(segments.slice(1));
    if (coding === 'gzip' || coding === 'x-gzip') {
      gzipQ = gzipQ === 0 || q === 0 ? 0 : Math.max(gzipQ ?? 0, q);
    } else if (coding === '*') {
      starQ = starQ === 0 || q === 0 ? 0 : Math.max(starQ ?? 0, q);
    }
  }
  if (gzipQ !== null) return gzipQ > 0;
  return starQ !== null && starQ > 0;
}

export function appendVary(reply: FastifyReply, field: string): void {
  const current = reply.getHeader('vary');
  if (current === undefined) {
    void reply.header('Vary', field);
    return;
  }
  const values = (Array.isArray(current) ? current.join(',') : String(current))
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  if (values.some((entry) => entry.toLowerCase() === field.toLowerCase())) return;
  void reply.header('Vary', [...values, field].join(', '));
}

function normalizedPath(url: string): string | null {
  let pathname = url.split('?')[0] ?? '';
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  return posix.normalize(pathname.replaceAll('\\', '/')).toLowerCase();
}

function isJsonContentType(header: number | string | string[] | undefined): boolean {
  if (typeof header !== 'string') return false;
  const mediaType = (header.split(';')[0] ?? '').trim().toLowerCase();
  return mediaType === 'application/json' || mediaType.endsWith('+json');
}

function isAttachment(header: number | string | string[] | undefined): boolean {
  if (header === undefined) return false;
  const text = Array.isArray(header) ? header.join(',') : String(header);
  return text.toLowerCase().includes('attachment');
}

// Compresses large JSON API answers on the fly. Streams, buffers, downloads, 204/304, HEAD, already
// encoded answers and anything under /api/auth (no compression next to secrets) are left untouched.
// Register after applySecurityHeaders so security headers are always attached first.
export function registerApiCompression(app: FastifyInstance): void {
  app.addHook('onSend', async (request, reply, payload) => {
    if (request.method === 'HEAD') return payload;
    if (reply.statusCode < 200 || reply.statusCode === 204 || reply.statusCode === 304) return payload;
    if (typeof payload !== 'string') return payload;
    const routeUrl = request.routeOptions.url;
    if (routeUrl === '/api/auth' || (routeUrl !== undefined && routeUrl.startsWith('/api/auth/'))) return payload;
    const pathname = normalizedPath(request.url);
    if (pathname === null) return payload;
    if (pathname !== '/api' && !pathname.startsWith('/api/')) return payload;
    if (pathname === '/api/auth' || pathname.startsWith('/api/auth/')) return payload;
    if (reply.getHeader('content-encoding') !== undefined) return payload;
    if (!isJsonContentType(reply.getHeader('content-type'))) return payload;
    if (isAttachment(reply.getHeader('content-disposition'))) return payload;
    const rawBytes = Buffer.byteLength(payload, 'utf8');
    if (rawBytes < MIN_COMPRESS_BYTES) return payload;
    appendVary(reply, 'Accept-Encoding');
    if (!acceptsGzip(request.headers['accept-encoding'])) return payload;
    const compressed = await gzipAsync(payload, { level: GZIP_LEVEL });
    if (compressed.length >= rawBytes) return payload;
    void reply.header('Content-Encoding', 'gzip');
    void reply.header('Content-Length', compressed.length);
    return compressed;
  });
}
