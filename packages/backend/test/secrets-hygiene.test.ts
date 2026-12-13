import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { realRclone } from '../src/backups/offsite.js';
import { servers } from '../src/db/schema.js';
import { API_CSP } from '../src/http/frontend.js';
import { serializeLaunchSpec } from '../src/installer/launch-spec.js';
import { serializeError } from '../src/lib/logger.js';
import { childEnv, stripSecretEnv } from '../src/process/child-env.js';
import { realSpawner } from '../src/process/spawner.js';
import { ICON_FILE } from '../src/servers/icon.js';
import { FakeModrinth } from './fake-modrinth.js';
import { createTestDb, testConfig } from './helpers.js';
import { DEFAULT_JAVA, ServerEnv, fakeJava, freePort, scratchDir } from './server-env.js';

const TOKEN = 'owner-secret-token-12345';

// Minimal 24-byte PNG header with 64x64 dimensions, accepted by readIcon
function makeIconPng(): Buffer {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(64, 16);
  buf.writeUInt32BE(64, 20);
  return buf;
}

function runAndReadStdout(command: string, args: readonly string[], cwd: string, env?: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = realSpawner.spawn({ command, args, cwd, ...(env === undefined ? {} : { env }) });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      out += chunk;
    });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`child exited with ${String(code)}`));
    });
  });
}

describe('child environment', () => {
  it('strips WorldFoundry secrets while keeping inherited and caller-supplied variables', () => {
    const base: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      AUTH_TOKEN: TOKEN,
      auth_token: TOKEN,
      JAVA_HOME: '/opt/jdk',
    };
    const env = childEnv({ WINEPREFIX: '/srv/pfx', HOME: '/srv/home', SteamAppId: '892970' }, base);
    expect(env['AUTH_TOKEN']).toBeUndefined();
    expect(env['auth_token']).toBeUndefined();
    expect(env['PATH']).toBe('/usr/bin');
    expect(env['JAVA_HOME']).toBe('/opt/jdk');
    expect(env['WINEPREFIX']).toBe('/srv/pfx');
    expect(env['HOME']).toBe('/srv/home');
    expect(env['SteamAppId']).toBe('892970');
    // base is not mutated by childEnv
    expect(base['AUTH_TOKEN']).toBe(TOKEN);

    const noExtra = childEnv(undefined, base);
    expect(noExtra['AUTH_TOKEN']).toBeUndefined();
    expect(noExtra['PATH']).toBe('/usr/bin');
  });

  it('removes AUTH_TOKEN in place with stripSecretEnv', () => {
    const env: NodeJS.ProcessEnv = { AUTH_TOKEN: TOKEN, HOST: '127.0.0.1', PORT: '3000' };
    stripSecretEnv(env);
    expect('AUTH_TOKEN' in env).toBe(false);
    expect(env['HOST']).toBe('127.0.0.1');
    expect(env['PORT']).toBe('3000');
  });

  it('never passes AUTH_TOKEN to spawned children and preserves explicit child variables', async () => {
    const previous = process.env['AUTH_TOKEN'];
    process.env['AUTH_TOKEN'] = TOKEN;
    const dir = await scratchDir('child-env-');
    try {
      const script = 'process.stdout.write(JSON.stringify({ auth: process.env.AUTH_TOKEN ?? null, wine: process.env.WINEPREFIX ?? null }))';
      const withExtra = JSON.parse(await runAndReadStdout(process.execPath, ['-e', script], dir, { WINEPREFIX: '/srv/wine-prefix' })) as {
        auth: string | null;
        wine: string | null;
      };
      expect(withExtra).toEqual({ auth: null, wine: '/srv/wine-prefix' });

      const withoutExtra = JSON.parse(await runAndReadStdout(process.execPath, ['-e', script], dir)) as {
        auth: string | null;
        wine: string | null;
      };
      expect(withoutExtra.auth).toBeNull();

      // rclone runner uses the same sanitized child environment
      const rcloneOut = await realRclone(process.execPath)(['-e', 'process.stdout.write(process.env.AUTH_TOKEN ?? "absent")']);
      expect(rcloneOut).toBe('absent');
    } finally {
      if (previous === undefined) delete process.env['AUTH_TOKEN'];
      else process.env['AUTH_TOKEN'] = previous;
    }
  });
});

describe('spawn error logging', () => {
  it('drops spawnargs and cmd from errors, nested causes and AggregateError', () => {
    const spawnErr = Object.assign(new Error('spawn /bin/game ENOENT'), {
      code: 'ENOENT',
      errno: -2,
      syscall: 'spawn /bin/game',
      path: '/bin/game',
      spawnargs: ['/bin/game', '-password', 'top-secret-pw'],
      cmd: '/bin/game -password top-secret-pw',
    });
    const wrapped = new Error('start failed', { cause: new Error('middle', { cause: spawnErr }) });
    const serialized = serializeError(wrapped);
    const json = JSON.stringify(serialized);
    expect(json).not.toContain('top-secret-pw');
    expect(json).not.toContain('spawnargs');
    expect(json).not.toContain('"cmd"');
    const inner = (serialized['cause'] as Record<string, unknown>)['cause'] as Record<string, unknown>;
    expect(inner['code']).toBe('ENOENT');
    expect(inner['path']).toBe('/bin/game');

    const aggregate = new AggregateError([spawnErr], 'multiple failures');
    const aggJson = JSON.stringify(serializeError(aggregate));
    expect(aggJson).not.toContain('top-secret-pw');
    expect(aggJson).not.toContain('spawnargs');

    // circular causes do not throw
    const a = new Error('cycle-a');
    const b = new Error('cycle-b', { cause: a });
    a.cause = b;
    expect(serializeError(a).message).toBe('cycle-a');
  });

  it('omits passwords in spawnargs from real pino log output when starting a server fails', async () => {
    const t = await createTestDb();
    const lines: string[] = [];
    const secret = 'SuperSecretGamePass99';
    const rconSecret = 'RconSecretPass88';
    const missingBin = path.join(t.dir, 'missing-game-server');
    const config = { ...testConfig(t.dir), logLevel: 'error' as const };
    await mkdir(config.serversDir, { recursive: true });
    let capturedSpawnArgs: string[] | undefined;

    const app = buildApp({
      db: t.db,
      config,
      modrinth: new FakeModrinth().api(),
      java: fakeJava(DEFAULT_JAVA),
      portProbe: async () => 'free',
      logStream: { write: (chunk) => lines.push(chunk) },
      spawner: {
        spawn: (request) => {
          const child = realSpawner.spawn({
            command: missingBin,
            args: ['-password', secret, '-rconPassword', rconSecret],
            cwd: request.cwd,
          });
          child.once('error', (err) => {
            capturedSpawnArgs = (err as { spawnargs?: string[] }).spawnargs;
          });
          return child;
        },
        killTree: (child) => realSpawner.killTree(child),
      },
      timings: { backupCheckMs: 0, offsiteCheckMs: 0, restartCheckMs: 0, modUpdateCheckMs: 0 },
    });

    try {
      await app.ready();
      const serverId = '11111111-1111-4111-8111-111111111111';
      const serverDir = path.join(config.serversDir, serverId);
      await mkdir(serverDir, { recursive: true });
      await writeFile(path.join(serverDir, 'server.jar'), 'jar');
      await t.db.insert(servers).values({
        id: serverId,
        name: 'SecretTest',
        loader: 'vanilla',
        mcVersion: '1.21.1',
        installState: 'installed',
        launchSpec: serializeLaunchSpec({ kind: 'jar', jar: 'server.jar' }),
        requiredJavaMajor: 21,
        eulaAccepted: true,
        port: await freePort(),
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      const res = await app.inject({ method: 'POST', url: `/api/servers/${serverId}/start` });
      expect(res.statusCode).toBe(500);
      // confirm Node actually attached the secret-bearing spawnargs to the error
      expect(capturedSpawnArgs).toEqual(['-password', secret, '-rconPassword', rconSecret]);

      // also log a nested cause carrying a real spawn error
      const rawSpawnError = await new Promise<Error>((resolve) => {
        const child = realSpawner.spawn({ command: missingBin, args: ['-password', secret], cwd: t.dir });
        child.once('error', resolve);
      });
      app.log.error({ err: new Error('wrapped failure', { cause: rawSpawnError }) }, 'Nested spawn error');

      const combined = lines.join('');
      expect(lines.length).toBeGreaterThanOrEqual(2);
      expect(combined).not.toContain(secret);
      expect(combined).not.toContain(rconSecret);

      const parsed = lines.map((line) => JSON.parse(line) as { msg?: string; err?: Record<string, unknown> });
      const startLog = parsed.find((entry) => entry.msg === 'The server process could not be started');
      expect(startLog?.err?.['code']).toBe('ENOENT');
      expect(startLog?.err?.['spawnargs']).toBeUndefined();

      const nestedLog = parsed.find((entry) => entry.msg === 'Nested spawn error');
      const nestedCause = nestedLog?.err?.['cause'] as Record<string, unknown> | undefined;
      expect(nestedCause?.['code']).toBe('ENOENT');
      expect(nestedCause?.['spawnargs']).toBeUndefined();
    } finally {
      await app.close();
      await t.cleanup();
    }
  });
});

describe('security headers', () => {
  let env: ServerEnv | null = null;

  afterEach(async () => {
    await env?.close();
    env = null;
  });

  it('sets security and caching headers on API and error responses without a frontend', async () => {
    env = await ServerEnv.create();
    expect(env.config.frontendDir).toBeUndefined();

    const health = await env.app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    expect(health.headers['x-content-type-options']).toBe('nosniff');
    expect(health.headers['referrer-policy']).toBe('no-referrer');
    expect(health.headers['x-frame-options']).toBe('DENY');
    expect(health.headers['cache-control']).toBe('no-store');
    expect(health.headers['content-security-policy']).toBe(API_CSP);

    // route-specific Cache-Control (server icon: no-cache) is preserved
    const server = await env.addServer();
    await writeFile(path.join(env.serverDir(server.id), ICON_FILE), makeIconPng());
    const icon = await env.app.inject({ method: 'GET', url: `/api/servers/${server.id}/icon` });
    expect(icon.statusCode).toBe(200);
    expect(icon.headers['cache-control']).toBe('no-cache');
    expect(icon.headers['content-security-policy']).toBe(API_CSP);
    expect(icon.headers['x-content-type-options']).toBe('nosniff');
    expect(icon.headers['referrer-policy']).toBe('no-referrer');
    expect(icon.headers['x-frame-options']).toBe('DENY');

    // unknown API and non-API 404 responses still carry the universal headers
    const api404 = await env.app.inject({ method: 'GET', url: '/api/nope' });
    expect(api404.statusCode).toBe(404);
    expect(api404.headers['cache-control']).toBe('no-store');
    expect(api404.headers['content-security-policy']).toBe(API_CSP);
    expect(api404.headers['x-frame-options']).toBe('DENY');

    const root404 = await env.app.inject({ method: 'GET', url: '/missing' });
    expect(root404.statusCode).toBe(404);
    expect(root404.headers['x-content-type-options']).toBe('nosniff');
    expect(root404.headers['referrer-policy']).toBe('no-referrer');
    expect(root404.headers['x-frame-options']).toBe('DENY');
  });

  it('keeps HTML CSP and static asset caching alongside API headers when a frontend is present', async () => {
    const root = await scratchDir('headers-frontend-');
    const dist = path.join(root, 'dist');
    await mkdir(path.join(dist, 'assets'), { recursive: true });
    await writeFile(path.join(dist, 'index.html'), '<!doctype html><html><body>ok</body></html>');
    await writeFile(path.join(dist, 'assets', 'app-abc123.js'), 'console.log(1);');

    env = await ServerEnv.create({ frontendDir: dist });

    const html = await env.app.inject({ method: 'GET', url: '/' });
    expect(html.statusCode).toBe(200);
    expect(html.headers['x-content-type-options']).toBe('nosniff');
    expect(html.headers['referrer-policy']).toBe('no-referrer');
    expect(html.headers['x-frame-options']).toBe('DENY');
    expect(html.headers['cache-control']).toBe('no-cache');
    expect(String(html.headers['content-security-policy'])).toContain("default-src 'self'");
    expect(String(html.headers['content-security-policy'])).toContain("frame-ancestors 'none'");

    const asset = await env.app.inject({ method: 'GET', url: '/assets/app-abc123.js' });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers['x-content-type-options']).toBe('nosniff');
    expect(asset.headers['referrer-policy']).toBe('no-referrer');
    expect(asset.headers['x-frame-options']).toBe('DENY');
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    expect(asset.headers['content-security-policy']).toBeUndefined();

    const api = await env.app.inject({ method: 'GET', url: '/api/health' });
    expect(api.statusCode).toBe(200);
    expect(api.headers['x-content-type-options']).toBe('nosniff');
    expect(api.headers['referrer-policy']).toBe('no-referrer');
    expect(api.headers['x-frame-options']).toBe('DENY');
    expect(api.headers['cache-control']).toBe('no-store');
    expect(api.headers['content-security-policy']).toBe(API_CSP);

    const server = await env.addServer();
    await writeFile(path.join(env.serverDir(server.id), ICON_FILE), makeIconPng());
    const icon = await env.app.inject({ method: 'GET', url: `/api/servers/${server.id}/icon` });
    expect(icon.statusCode).toBe(200);
    expect(icon.headers['cache-control']).toBe('no-cache');
    expect(icon.headers['content-security-policy']).toBe(API_CSP);
  });
});
