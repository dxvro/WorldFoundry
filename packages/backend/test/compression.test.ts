import http from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants, gunzipSync, gzipSync } from 'node:zlib';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { acceptsGzip, registerApiCompression } from '../src/http/compression.js';
import { applySecurityHeaders } from '../src/http/frontend.js';
import { ServerEnv, scratchDir } from './server-env.js';

const TOKEN = 'a-secret-token-for-compression';
const INDEX = `<!doctype html><html><head><title>WorldFoundry</title></head><body><div id="root"></div><!-- ${'worldfoundry '.repeat(120)} --></body></html>`;
const SCRIPT = `const banner = ${JSON.stringify('worldfoundry bundle payload '.repeat(100))};\nconsole.log(banner);\n`;
const PLAIN_ONLY = `const plain = ${JSON.stringify('static asset without compressed siblings '.repeat(100))};\nconsole.log(plain);\n`;

interface RawResponse {
  status: number;
  body: Buffer;
  headers: http.IncomingHttpHeaders;
}

function rawRequest(port: number, requestPath: string, headers: Record<string, string> = {}, method = 'GET'): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: requestPath, method, agent: false, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function writeCompressedSiblings(file: string, content: string): Promise<void> {
  const buf = Buffer.from(content, 'utf8');
  await writeFile(`${file}.br`, brotliCompressSync(buf, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11 } }));
  await writeFile(`${file}.gz`, gzipSync(buf, { level: 9 }));
}

async function makeDist(withCompressed: boolean): Promise<string> {
  const root = await scratchDir('compression-dist-');
  const dist = path.join(root, 'dist');
  await mkdir(path.join(dist, 'assets'), { recursive: true });
  const indexFile = path.join(dist, 'index.html');
  const scriptFile = path.join(dist, 'assets', 'app-abc123.js');
  await writeFile(indexFile, INDEX);
  await writeFile(scriptFile, SCRIPT);
  await writeFile(path.join(dist, 'assets', 'plain-only.js'), PLAIN_ONLY);
  if (withCompressed) {
    await writeCompressedSiblings(indexFile, INDEX);
    await writeCompressedSiblings(scriptFile, SCRIPT);
  }
  return dist;
}

async function listening(options: Parameters<typeof ServerEnv.create>[0]): Promise<{ env: ServerEnv; port: number }> {
  const env = await ServerEnv.create(options);
  await env.app.listen({ host: '127.0.0.1', port: 0 });
  return { env, port: (env.app.server.address() as { port: number }).port };
}

describe('pre-compressed static frontend', () => {
  let env: ServerEnv;
  let port: number;
  beforeEach(async () => {
    ({ env, port } = await listening({ frontendDir: await makeDist(true) }));
  });
  afterEach(async () => {
    await env.close();
  });

  it('serves br, gzip, plain and gzip;q=0 with original Content-Type, Cache-Control and Vary', async () => {
    const br = await rawRequest(port, '/assets/app-abc123.js', { 'Accept-Encoding': 'br, gzip' });
    expect(br.status).toBe(200);
    expect(br.headers['content-encoding']).toBe('br');
    expect(br.headers['content-type']).toMatch(/javascript/);
    expect(br.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(br.headers['vary']).toMatch(/^accept-encoding$/i);
    expect(br.headers['content-security-policy']).toBeUndefined();
    expect(brotliDecompressSync(br.body).toString('utf8')).toBe(SCRIPT);

    const gz = await rawRequest(port, '/assets/app-abc123.js', { 'Accept-Encoding': 'gzip' });
    expect(gz.status).toBe(200);
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(gz.headers['content-type']).toMatch(/javascript/);
    expect(gz.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(gz.headers['vary']).toMatch(/^accept-encoding$/i);
    expect(gunzipSync(gz.body).toString('utf8')).toBe(SCRIPT);

    const none = await rawRequest(port, '/assets/app-abc123.js');
    expect(none.status).toBe(200);
    expect(none.headers['content-encoding']).toBeUndefined();
    expect(none.headers['content-type']).toMatch(/javascript/);
    expect(none.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(none.headers['vary']).toMatch(/^accept-encoding$/i);
    expect(none.body.toString('utf8')).toBe(SCRIPT);

    const refused = await rawRequest(port, '/assets/app-abc123.js', { 'Accept-Encoding': 'gzip;q=0' });
    expect(refused.status).toBe(200);
    expect(refused.headers['content-encoding']).toBeUndefined();
    expect(refused.headers['vary']).toMatch(/^accept-encoding$/i);
    expect(refused.body.toString('utf8')).toBe(SCRIPT);
  });

  it('falls back to the plain file with Vary when no compressed siblings exist', async () => {
    const cases: ReadonlyArray<Record<string, string>> = [
      { 'Accept-Encoding': 'br, gzip' },
      { 'Accept-Encoding': 'gzip' },
      {},
      { 'Accept-Encoding': 'gzip;q=0' },
    ];
    for (const headers of cases) {
      const res = await rawRequest(port, '/assets/plain-only.js', headers);
      expect(res.status).toBe(200);
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.headers['content-type']).toMatch(/javascript/);
      expect(res.headers['cache-control']).toBe('public, max-age=31536000, immutable');
      expect(res.headers['vary']).toMatch(/^accept-encoding$/i);
      expect(res.body.toString('utf8')).toBe(PLAIN_ONLY);
    }
  });

  it('serves SPA page fallbacks pre-compressed while keeping HTML CSP and no-cache', async () => {
    const br = await rawRequest(port, '/servers/abc/mods', { 'Accept-Encoding': 'br, gzip' });
    expect(br.status).toBe(200);
    expect(br.headers['content-encoding']).toBe('br');
    expect(br.headers['content-type']).toContain('text/html');
    expect(br.headers['cache-control']).toBe('no-cache');
    expect(br.headers['vary']).toMatch(/^accept-encoding$/i);
    expect(String(br.headers['content-security-policy'])).toContain("default-src 'self'");
    expect(String(br.headers['content-security-policy'])).toContain(`ws://127.0.0.1:${port}`);
    expect(brotliDecompressSync(br.body).toString('utf8')).toBe(INDEX);

    const gz = await rawRequest(port, '/servers/abc/mods', { 'Accept-Encoding': 'gzip' });
    expect(gz.status).toBe(200);
    expect(gz.headers['content-encoding']).toBe('gzip');
    expect(gz.headers['content-type']).toContain('text/html');
    expect(String(gz.headers['content-security-policy'])).toContain("default-src 'self'");
    expect(gunzipSync(gz.body).toString('utf8')).toBe(INDEX);

    const plainCases: ReadonlyArray<Record<string, string>> = [{}, { 'Accept-Encoding': 'gzip;q=0' }];
    for (const headers of plainCases) {
      const plain = await rawRequest(port, '/servers/abc/mods', headers);
      expect(plain.status).toBe(200);
      expect(plain.headers['content-encoding']).toBeUndefined();
      expect(plain.headers['content-type']).toContain('text/html');
      expect(plain.headers['vary']).toMatch(/^accept-encoding$/i);
      expect(String(plain.headers['content-security-policy'])).toContain("default-src 'self'");
      expect(plain.body.toString('utf8')).toBe(INDEX);
    }
  });

  it('keeps 404, HEAD, ETag and 304 working and hides .br/.gz sidecars when requested directly', async () => {
    const missing = await rawRequest(port, '/assets/missing.js', { 'Accept-Encoding': 'br, gzip' });
    expect(missing.status).toBe(404);
    expect(missing.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(missing.body.toString('utf8'))).toMatchObject({ error: { code: 'NOT_FOUND' } });

    const headAsset = await rawRequest(port, '/assets/app-abc123.js', { 'Accept-Encoding': 'br' }, 'HEAD');
    expect(headAsset.status).toBe(200);
    expect(headAsset.headers['content-encoding']).toBe('br');
    expect(headAsset.headers['content-type']).toMatch(/javascript/);
    expect(headAsset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(headAsset.body.length).toBe(0);

    const headPage = await rawRequest(port, '/servers/abc', { 'Accept-Encoding': 'br' }, 'HEAD');
    expect(headPage.status).toBe(200);
    expect(headPage.headers['content-encoding']).toBe('br');
    expect(headPage.headers['content-type']).toContain('text/html');
    expect(String(headPage.headers['content-security-policy'])).toContain("default-src 'self'");
    expect(headPage.body.length).toBe(0);

    const firstBr = await rawRequest(port, '/assets/app-abc123.js', { 'Accept-Encoding': 'br' });
    expect(firstBr.headers['etag']).toBeDefined();
    const brEtag = firstBr.headers['etag'] ?? '';
    const notModBr = await rawRequest(port, '/assets/app-abc123.js', { 'Accept-Encoding': 'br', 'If-None-Match': brEtag });
    expect(notModBr.status).toBe(304);
    expect(notModBr.body.length).toBe(0);

    const firstPlain = await rawRequest(port, '/assets/app-abc123.js');
    expect(firstPlain.headers['etag']).toBeDefined();
    const plainEtag = firstPlain.headers['etag'] ?? '';
    expect(plainEtag).not.toBe(brEtag);
    const notModPlain = await rawRequest(port, '/assets/app-abc123.js', { 'If-None-Match': plainEtag });
    expect(notModPlain.status).toBe(304);
    expect(notModPlain.body.length).toBe(0);

    for (const sidecar of ['/assets/app-abc123.js.br', '/assets/app-abc123.js.gz', '/index.html.br', '/index.html.gz']) {
      const res = await rawRequest(port, sidecar, { 'Accept-Encoding': 'br, gzip' });
      expect([sidecar, res.status]).toEqual([sidecar, 404]);
      expect(res.headers['content-encoding']).toBeUndefined();
    }
  });
});

describe('static frontend without any pre-compressed files', () => {
  let env: ServerEnv;
  let port: number;
  beforeEach(async () => {
    ({ env, port } = await listening({ frontendDir: await makeDist(false) }));
  });
  afterEach(async () => {
    await env.close();
  });

  it('serves plain files cleanly when dist contains no .br or .gz siblings', async () => {
    const html = await rawRequest(port, '/', { 'Accept-Encoding': 'br, gzip' });
    expect(html.status).toBe(200);
    expect(html.headers['content-encoding']).toBeUndefined();
    expect(html.headers['content-type']).toContain('text/html');
    expect(html.headers['cache-control']).toBe('no-cache');
    expect(html.headers['vary']).toMatch(/^accept-encoding$/i);
    expect(String(html.headers['content-security-policy'])).toContain("default-src 'self'");
    expect(html.body.toString('utf8')).toBe(INDEX);

    const js = await rawRequest(port, '/assets/app-abc123.js', { 'Accept-Encoding': 'br, gzip' });
    expect(js.status).toBe(200);
    expect(js.headers['content-encoding']).toBeUndefined();
    expect(js.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(js.headers['vary']).toMatch(/^accept-encoding$/i);
    expect(js.body.toString('utf8')).toBe(SCRIPT);
  });
});

describe('API gzip compression', () => {
  let env: ServerEnv;
  let port: number;
  beforeEach(async () => {
    ({ env, port } = await listening({ authToken: TOKEN }));
  });
  afterEach(async () => {
    await env.close();
  });

  it('compresses large JSON API answers when gzip is accepted and skips small answers and gzip;q=0', async () => {
    const auth = { Authorization: `Bearer ${TOKEN}` };
    const plain = await rawRequest(port, '/api/openapi.json', auth);
    expect(plain.status).toBe(200);
    expect(plain.body.length).toBeGreaterThanOrEqual(2048);
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.headers['vary']).toMatch(/^accept-encoding$/i);

    const compressed = await rawRequest(port, '/api/openapi.json', { ...auth, 'Accept-Encoding': 'br, gzip' });
    expect(compressed.status).toBe(200);
    expect(compressed.headers['content-encoding']).toBe('gzip');
    expect(compressed.headers['vary']).toMatch(/^accept-encoding$/i);
    expect(compressed.headers['content-type']).toContain('application/json');
    expect(Number(compressed.headers['content-length'])).toBe(compressed.body.length);
    expect(compressed.body.length).toBeLessThan(plain.body.length);
    expect(gunzipSync(compressed.body).toString('utf8')).toBe(plain.body.toString('utf8'));
    // security headers must stay intact alongside compression
    expect(compressed.headers['x-content-type-options']).toBe('nosniff');
    expect(compressed.headers['x-frame-options']).toBe('DENY');
    expect(compressed.headers['cache-control']).toBe('no-store');
    expect(compressed.headers['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'");

    const refused = await rawRequest(port, '/api/openapi.json', { ...auth, 'Accept-Encoding': 'gzip;q=0' });
    expect(refused.status).toBe(200);
    expect(refused.headers['content-encoding']).toBeUndefined();
    expect(refused.body.toString('utf8')).toBe(plain.body.toString('utf8'));

    const brOnly = await rawRequest(port, '/api/openapi.json', { ...auth, 'Accept-Encoding': 'br' });
    expect(brOnly.status).toBe(200);
    expect(brOnly.headers['content-encoding']).toBeUndefined();

    const head = await rawRequest(port, '/api/openapi.json', { ...auth, 'Accept-Encoding': 'gzip' }, 'HEAD');
    expect(head.status).toBe(200);
    expect(head.headers['content-encoding']).toBeUndefined();
    expect(head.body.length).toBe(0);

    // small API answer (< 2 KB) stays uncompressed even when gzip is accepted
    const small = await rawRequest(port, '/api/health', { 'Accept-Encoding': 'gzip' });
    expect(small.status).toBe(200);
    expect(small.body.length).toBeLessThan(2048);
    expect(small.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(small.body.toString('utf8'))).toMatchObject({ status: 'ok' });
  });

  it('leaves /api/auth responses completely untouched even when larger than 2 KB', async () => {
    const longAgent = `WorldFoundryTest/${'a'.repeat(240)}`;
    for (let i = 0; i < 12; i++) {
      const login = await env.call('POST', '/api/auth/login', { token: TOKEN }, { 'user-agent': `${longAgent}-${i}` });
      expect(login.status).toBe(200);
    }

    const res = await rawRequest(port, '/api/auth/sessions', {
      Authorization: `Bearer ${TOKEN}`,
      'Accept-Encoding': 'gzip',
    });
    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThanOrEqual(2048);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.headers['vary']).toBeUndefined();
    const parsed = JSON.parse(res.body.toString('utf8')) as { sessions: unknown[] };
    expect(parsed.sessions).toHaveLength(12);
  });

  it('does not touch streams, buffers, downloads, 204/304 or already encoded answers', async () => {
    const app = Fastify();
    applySecurityHeaders(app);
    registerApiCompression(app);
    const largeObj = { data: 'compressible-json-payload-'.repeat(200) };
    const largeText = JSON.stringify(largeObj);

    app.get('/api/buffer', async (_req, reply) => reply.type('application/json').send(Buffer.from(largeText, 'utf8')));
    app.get('/api/stream', async (_req, reply) => reply.type('application/json').send(Readable.from([largeText])));
    app.get('/api/download', async (_req, reply) =>
      reply.type('application/json').header('Content-Disposition', 'attachment; filename="data.json"').send(largeText),
    );
    app.get('/api/encoded', async (_req, reply) =>
      reply.type('application/json').header('Content-Encoding', 'identity').send(largeText),
    );
    app.get('/api/empty', async (_req, reply) => reply.code(204).send());
    app.get('/api/unchanged', async (_req, reply) => reply.code(304).send());
    app.get('/api/vary-origin', async (_req, reply) => reply.header('Vary', 'Origin').send(largeObj));

    try {
      for (const url of ['/api/buffer', '/api/stream', '/api/download']) {
        const res = await app.inject({ method: 'GET', url, headers: { 'accept-encoding': 'gzip' } });
        expect([url, res.statusCode]).toEqual([url, 200]);
        expect(res.headers['content-encoding'], url).toBeUndefined();
        expect(res.body, url).toBe(largeText);
      }
      const encoded = await app.inject({ method: 'GET', url: '/api/encoded', headers: { 'accept-encoding': 'gzip' } });
      expect(encoded.headers['content-encoding']).toBe('identity');
      expect(encoded.body).toBe(largeText);

      const empty = await app.inject({ method: 'GET', url: '/api/empty', headers: { 'accept-encoding': 'gzip' } });
      expect(empty.statusCode).toBe(204);
      expect(empty.headers['content-encoding']).toBeUndefined();

      const unchanged = await app.inject({ method: 'GET', url: '/api/unchanged', headers: { 'accept-encoding': 'gzip' } });
      expect(unchanged.statusCode).toBe(304);
      expect(unchanged.headers['content-encoding']).toBeUndefined();

      const varied = await app.inject({ method: 'GET', url: '/api/vary-origin', headers: { 'accept-encoding': 'gzip' } });
      expect(varied.headers['content-encoding']).toBe('gzip');
      expect(varied.headers['vary']).toBe('Origin, Accept-Encoding');
      expect(gunzipSync(varied.rawPayload).toString('utf8')).toBe(largeText);
    } finally {
      await app.close();
    }
  });
});

describe('acceptsGzip', () => {
  it('handles q-values, wildcards, case and invalid tokens per RFC 9110', () => {
    expect(acceptsGzip(undefined)).toBe(false);
    expect(acceptsGzip('')).toBe(false);
    expect(acceptsGzip('gzip')).toBe(true);
    expect(acceptsGzip('GZIP')).toBe(true);
    expect(acceptsGzip('br, gzip, deflate')).toBe(true);
    expect(acceptsGzip('gzip;q=0.5')).toBe(true);
    expect(acceptsGzip('x-gzip')).toBe(true);
    expect(acceptsGzip('*')).toBe(true);
    expect(acceptsGzip('gzip;q=0')).toBe(false);
    expect(acceptsGzip('gzip; q=0.000')).toBe(false);
    expect(acceptsGzip('gzip;q=0, *')).toBe(false);
    expect(acceptsGzip('*, gzip;q=0')).toBe(false);
    expect(acceptsGzip('*;q=0')).toBe(false);
    expect(acceptsGzip('br, deflate')).toBe(false);
    expect(acceptsGzip('identity')).toBe(false);
    expect(acceptsGzip('notgzip')).toBe(false);
    expect(acceptsGzip('gzip;q=bad')).toBe(false);
  });
});
