import { afterEach, describe, expect, it } from 'vitest';
import { BODY_SCHEMAS } from '../src/http/openapi.js';
import { ServerEnv } from './server-env.js';

interface Doc {
  openapi: string;
  info: { version: string };
  paths: Record<string, Record<string, { operationId: string; tags: string[]; parameters?: Array<{ name: string; in: string }>; requestBody?: { content: Record<string, { schema: { properties?: Record<string, unknown> } }> }; security?: unknown[]; 'x-worldfoundry-roles'?: string[] }>>;
}

let env: ServerEnv | null = null;
afterEach(async () => {
  await env?.close();
  env = null;
});

describe('OpenAPI description', () => {
  it('lists the routes the application registers, with path parameters and the known request bodies', async () => {
    env = await ServerEnv.create();
    const res = await env.call<Doc>('GET', '/api/openapi.json');
    expect(res.status).toBe(200);
    const doc = res.body;
    expect(doc.openapi).toBe('3.1.0');
    expect(Object.keys(doc.paths).length).toBeGreaterThan(80);

    const patch = doc.paths['/api/servers/{serverId}']?.patch;
    expect(patch?.parameters).toEqual([{ name: 'serverId', in: 'path', required: true, schema: { type: 'string' } }]);
    expect(Object.keys(patch?.requestBody?.content['application/json']?.schema.properties ?? {})).toEqual(expect.arrayContaining(['name', 'memoryLimitMb', 'cpuLimitPercent']));
    expect(patch?.tags).toEqual(['servers']);
    // public routes need no login, the rest does
    expect(doc.paths['/api/health']?.get?.security).toEqual([]);
    expect(doc.paths['/api/servers']?.get?.security).toBeUndefined();
    expect(doc.paths['/api/openapi.json']?.get).toBeDefined();
    // who may call what
    expect(doc.paths['/api/servers/{serverId}/start']?.post?.['x-worldfoundry-roles']).toEqual(['owner', 'operator', 'guest']);
    expect(doc.paths['/api/servers/{serverId}']?.patch?.['x-worldfoundry-roles']).toEqual(['owner', 'operator']);
    expect(doc.paths['/api/servers/{serverId}']?.delete?.['x-worldfoundry-roles']).toEqual(['owner']);
    expect(doc.paths['/api/health']?.get?.['x-worldfoundry-roles']).toEqual(['public']);
    expect(doc.paths['/api/auth/users']?.post?.requestBody).toBeDefined();

    // every schema of the table belongs to a real route, so the table cannot point at a renamed one
    for (const key of Object.keys(BODY_SCHEMAS)) {
      const [method, url] = key.split(' ') as [string, string];
      const path = url.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
      expect(doc.paths[path]?.[method.toLowerCase()]?.requestBody, key).toBeDefined();
    }
    const ids = Object.values(doc.paths).flatMap((ops) => Object.values(ops).map((op) => op.operationId));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('needs a login like the rest of the API', async () => {
    env = await ServerEnv.create({ authToken: 'a-long-enough-test-token-123' });
    expect((await env.call('GET', '/api/openapi.json')).status).toBe(401);
  });
});
