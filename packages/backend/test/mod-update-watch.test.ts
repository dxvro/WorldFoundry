import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ServerDto } from '../src/contract.js';
import type { AppEvent } from '../src/events/bus.js';
import { ModEnv } from './mod-env.js';

let env: ModEnv;
let events: AppEvent[];
beforeEach(async () => {
  env = await ModEnv.create();
  events = [];
  env.app.services.bus.subscribe((event) => events.push(event));
  await env.addServer('s1', { loader: 'fabric', mcVersion: '1.21.1', installState: 'installed' });
  await env.addServer('plain', { loader: 'vanilla', mcVersion: '1.21.1', installState: 'installed' });
  env.fake.addProject('A', 'Alpha');
  env.fake.addVersion({ id: 'a1', projectId: 'A', number: '1', date: '2024-01-01T00:00:00Z' });
  expect((await env.call('POST', '/api/servers/s1/mods', { projectId: 'A' })).status).toBe(201);
});
afterEach(async () => {
  await env.close();
});

const server = async (id: string): Promise<ServerDto> => (await env.call<{ server: ServerDto }>('GET', `/api/servers/${id}`)).body.server;

describe('automatic search for mod updates', () => {
  it('searches every server with mods, reports the answer and keeps it for the interface', async () => {
    expect((await server('s1')).modUpdates).toBeNull();
    env.fake.addVersion({ id: 'a2', projectId: 'A', number: '2', date: '2024-02-01T00:00:00Z' });
    await env.app.services.modWatch.checkAll();
    expect(events.filter((event) => event.type === 'mods.updates')).toEqual([expect.objectContaining({ serverId: 's1', ok: true, count: 1, projects: ['Alpha'] })]);
    expect((await server('s1')).modUpdates).toMatchObject({ count: 1, projects: ['Alpha'] });
    expect((await server('plain')).modUpdates).toBeNull();
  });

  it('forgets the updates once they are installed', async () => {
    env.fake.addVersion({ id: 'a2', projectId: 'A', number: '2', date: '2024-02-01T00:00:00Z' });
    await env.app.services.modWatch.checkAll();
    expect((await env.call('POST', '/api/servers/s1/mods/updates/apply', {})).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await server('s1')).modUpdates).toMatchObject({ count: 0, projects: [] });
  });

  it('keeps the last answer when Modrinth cannot be reached', async () => {
    env.fake.addVersion({ id: 'a2', projectId: 'A', number: '2', date: '2024-02-01T00:00:00Z' });
    await env.app.services.modWatch.checkAll();
    env.fake.down = true;
    await env.app.services.modWatch.checkAll();
    expect((await server('s1')).modUpdates).toMatchObject({ count: 1, projects: ['Alpha'] });
  });
});
