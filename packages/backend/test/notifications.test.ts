import { afterEach, describe, expect, it } from 'vitest';
import { requestFor } from '../src/notify/service.js';
import { ServerEnv, waitFor } from './server-env.js';

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: string;
}

let env: ServerEnv;
afterEach(async () => {
  await env?.close();
});

async function setup(status = 204): Promise<Sent[]> {
  const sent: Sent[] = [];
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string>, body: String(init?.body) });
    return new Response(null, { status });
  }) as typeof fetch;
  env = await ServerEnv.create({ notifyFetch: fake });
  return sent;
}

describe('notifications', () => {
  it('words a notice for Discord, ntfy and plain JSON', () => {
    const notice = { event: 'crash' as const, serverId: 's1', serverName: 'Main', text: 'Server "Main" crashed.' };
    expect(JSON.parse(requestFor('discord', notice, 't').body)).toEqual({ username: 'WorldFoundry', content: 'Server "Main" crashed.', allowed_mentions: { parse: [] } });
    expect(requestFor('ntfy', notice, 't')).toEqual({ headers: { 'Content-Type': 'text/plain; charset=utf-8', Title: 'WorldFoundry', Tags: 'warning' }, body: 'Server "Main" crashed.' });
    expect(JSON.parse(requestFor('json', notice, '2026-01-01T00:00:00.000Z').body)).toEqual({ source: 'worldfoundry', event: 'crash', serverId: 's1', serverName: 'Main', text: 'Server "Main" crashed.', time: '2026-01-01T00:00:00.000Z' });
  });

  it('is off until an address is saved, checks it, and sends a test message', async () => {
    const sent = await setup();
    expect((await env.call('GET', '/api/system/notifications')).body).toEqual({ settings: { url: null, format: 'discord', events: { crash: true, crashGaveUp: true, backupFailed: true, update: true, modUpdates: true } } });
    expect((await env.call('POST', '/api/system/notifications/test')).body).toMatchObject({ error: { code: 'NOTIFY_NOT_CONFIGURED' } });
    expect((await env.call('PUT', '/api/system/notifications', { url: 'ftp://x' })).status).toBe(400);
    const saved = await env.call('PUT', '/api/system/notifications', { url: 'https://ntfy.example/topic', format: 'ntfy', events: { update: false } });
    expect(saved.body).toEqual({ settings: { url: 'https://ntfy.example/topic', format: 'ntfy', events: { crash: true, crashGaveUp: true, backupFailed: true, update: false, modUpdates: true } } });
    expect((await env.call('POST', '/api/system/notifications/test')).status).toBe(200);
    expect(sent).toEqual([expect.objectContaining({ url: 'https://ntfy.example/topic', body: 'Test message from WorldFoundry. Notifications work.' })]);
  });

  it('reports a crash and a failed backup with the server name, once a minute at most, and only the chosen events', async () => {
    const sent = await setup();
    const server = await env.addServer({ name: 'Survival' });
    await env.call('PUT', '/api/system/notifications', { url: 'https://hooks.example/x', format: 'json', events: { backupFailed: false } });
    const crash = { type: 'server.crashed' as const, serverId: server.id, exitCode: 1, lastLines: [], lastLinesRefs: [] };
    env.services.bus.emit(crash);
    env.services.bus.emit(crash);
    env.services.bus.emit({ type: 'backup.changed', serverId: server.id, backupId: 'b', kind: 'auto', status: 'failed', error: 'disk full', errorRef: null });
    env.services.bus.emit({ type: 'server.crash-restart', serverId: server.id, attempt: null, max: 3, delaySeconds: null });
    await waitFor(() => sent.length >= 2 || undefined);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sent.map((entry) => JSON.parse(entry.body) as { event: string; text: string })).toEqual([
      expect.objectContaining({ event: 'crash', text: 'Server "Survival" crashed (exit code 1).' }),
      expect.objectContaining({ event: 'crashGaveUp', text: 'Server "Survival" crashed 3 times in a row and stays down. Please look at its console.' }),
    ]);
  });

  it('reports mod updates once per new list, not after every search', async () => {
    const sent = await setup();
    const server = await env.addServer({ name: 'Modded' });
    await env.call('PUT', '/api/system/notifications', { url: 'https://hooks.example/x', format: 'json' });
    const found = (projects: string[]) => ({ type: 'mods.updates' as const, serverId: server.id, ok: true, count: projects.length, projects, error: null, errorRef: null });
    env.services.bus.emit(found(['Sodium', 'Lithium']));
    await waitFor(() => sent.length >= 1 || undefined);
    env.services.bus.emit(found(['Lithium', 'Sodium']));
    env.services.bus.emit(found([]));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sent.map((entry) => (JSON.parse(entry.body) as { event: string; text: string }).text)).toEqual(['2 mod update(s) for "Modded": Sodium, Lithium. They can be installed on the Mods page.']);
  });

  it('says why a test message failed', async () => {
    await setup(500);
    await env.call('PUT', '/api/system/notifications', { url: 'https://hooks.example/x' });
    expect((await env.call('POST', '/api/system/notifications/test')).body).toMatchObject({ error: { code: 'NOTIFY_FAILED', message: 'The webhook answered with status 500.' } });
  });
});
