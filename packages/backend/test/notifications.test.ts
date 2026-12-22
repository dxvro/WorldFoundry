import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NotificationTargetView } from '../src/contract.js';
import type { Diagnosis } from '../src/diagnosis/types.js';
import { appSettings, servers } from '../src/db/schema.js';
import { EventBus } from '../src/events/bus.js';
import {
  buildPlayerNotice,
  escapeDiscordText,
  KEY_NOTIFICATIONS,
  maskWebhookUrl,
  MAX_NOTIFICATION_TARGETS,
  NotifyService,
  parseRetryAfterMs,
  requestFor,
  sanitizeUntrustedText,
} from '../src/notify/service.js';
import { offlineStatus } from '../src/process/types.js';
import { SecretBox, SecretSettings } from '../src/settings/secrets.js';
import { createTestDb, serverRow, type TestDb } from './helpers.js';
import { scratchDir, ServerEnv, waitFor } from './server-env.js';

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: string;
  redirect: RequestInit['redirect'];
}

const flush = async (rounds = 6): Promise<void> => {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

async function waitImmediate(check: () => boolean, limitMs = 5000): Promise<void> {
  const deadline = performance.now() + limitMs;
  while (!check()) {
    if (performance.now() > deadline) throw new Error('Timed out waiting for async notification work');
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  await flush();
}

let env: ServerEnv | null = null;
let testDb: TestDb | null = null;
let directNotify: NotifyService | null = null;

afterEach(async () => {
  directNotify?.stop();
  directNotify = null;
  vi.useRealTimers();
  if (env !== null) {
    await env.close();
    env = null;
  }
  if (testDb !== null) {
    await testDb.cleanup();
    testDb = null;
  }
});

async function setupEnv(status = 204): Promise<{ env: ServerEnv; sent: Sent[] }> {
  const sent: Sent[] = [];
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: String(init?.body),
      redirect: init?.redirect,
    });
    return new Response(null, { status });
  }) as typeof fetch;
  env = await ServerEnv.create({ notifyFetch: fake });
  return { env, sent };
}

describe('formatting, masking and escaping', () => {
  it('words a notice for Discord, ntfy and plain JSON', () => {
    const notice = { event: 'crash' as const, serverId: 's1', serverName: 'Main', text: 'Server "Main" crashed.' };
    expect(JSON.parse(requestFor('discord', notice, 't').body)).toEqual({
      username: 'WorldFoundry',
      content: 'Server "Main" crashed.',
      allowed_mentions: { parse: [] },
    });
    expect(requestFor('ntfy', notice, 't')).toEqual({
      headers: { 'Content-Type': 'text/plain; charset=utf-8', Title: 'WorldFoundry', Tags: 'warning' },
      body: 'Server "Main" crashed.',
    });
    expect(JSON.parse(requestFor('json', notice, '2026-01-01T00:00:00.000Z').body)).toEqual({
      source: 'worldfoundry',
      event: 'crash',
      serverId: 's1',
      serverName: 'Main',
      text: 'Server "Main" crashed.',
      time: '2026-01-01T00:00:00.000Z',
    });

    const online = { event: 'serverStarted' as const, serverId: 's1', serverName: 'Main', text: 'Server "Main" is online.' };
    expect(requestFor('ntfy', online, 't').headers['Tags']).toBe('information_source');
  });

  it('masks webhook URLs to host and masked hint without ever revealing full paths, credentials or query tokens', () => {
    const discord = maskWebhookUrl('https://discord.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrStUvWxYz123456');
    expect(discord).toEqual({ host: 'discord.com', hint: 'https://discord.com/…/…3456' });
    expect(discord.hint).not.toContain('123456789012345678');
    expect(discord.hint).not.toContain('AbCdEfGh');

    const shortNtfy = maskWebhookUrl('https://ntfy.sh/secret');
    expect(shortNtfy).toEqual({ host: 'ntfy.sh', hint: 'https://ntfy.sh/…' });
    expect(shortNtfy.hint).not.toContain('secret');

    const longNtfy = maskWebhookUrl('https://ntfy.sh/my-very-secret-topic');
    expect(longNtfy).toEqual({ host: 'ntfy.sh', hint: 'https://ntfy.sh/…opic' });
    expect(longNtfy.hint).not.toContain('my-very-secret');

    const withCreds = maskWebhookUrl('https://alice:topsecret@hooks.example:8443/v1/hook?token=xyz999#frag');
    expect(withCreds.host).toBe('hooks.example:8443');
    expect(withCreds.hint).toBe('https://hooks.example:8443/…?…');
    expect(withCreds.hint).not.toContain('alice');
    expect(withCreds.hint).not.toContain('topsecret');
    expect(withCreds.hint).not.toContain('xyz999');
    expect(withCreds.hint).not.toContain('frag');

    expect(maskWebhookUrl('https://hooks.example/')).toEqual({ host: 'hooks.example', hint: 'https://hooks.example/…' });
  });

  it('sanitizes and escapes untrusted player names against mention and markup injection', () => {
    expect(sanitizeUntrustedText('  Alex\r\n\tBob\u202e  ')).toBe('Alex Bob');
    expect(escapeDiscordText('@everyone **admin** [click](https://evil.test) <@123> _x_')).toBe(
      '\\@everyone \\*\\*admin\\*\\* \\[click\\]\\(https\\://evil.test\\) \\<\\@123\\> \\_x\\_',
    );

    const notice = buildPlayerNotice('s1', 'Main', ['@everyone [bad](https://evil.test)\nfake'], ['**Troll**']);
    const discordPayload = JSON.parse(requestFor('discord', notice, 't').body) as { content: string; allowed_mentions: { parse: string[] } };
    expect(discordPayload.allowed_mentions).toEqual({ parse: [] });
    expect(discordPayload.content).not.toContain('\n');
    expect(discordPayload.content).toContain('\\@everyone \\[bad\\]\\(https\\://evil.test\\) fake');
    expect(discordPayload.content).toContain('\\*\\*Troll\\*\\*');

    const ntfyPayload = requestFor('ntfy', notice, 't');
    expect(ntfyPayload.body).not.toContain('\n');
    expect(ntfyPayload.body).toContain('@everyone [bad](https://evil.test) fake joined');
  });

  it('parses Retry-After seconds and HTTP-dates and caps them at 10 minutes', () => {
    const now = Date.parse('2026-06-01T12:00:00Z');
    expect(parseRetryAfterMs('45', now)).toBe(45_000);
    expect(parseRetryAfterMs('900', now)).toBe(600_000);
    expect(parseRetryAfterMs('Mon, 01 Jun 2026 12:02:00 GMT', now)).toBe(120_000);
    expect(parseRetryAfterMs('Mon, 01 Jun 2026 13:00:00 GMT', now)).toBe(600_000);
    expect(parseRetryAfterMs('Mon, 01 Jun 2026 11:59:00 GMT', now)).toBeNull();
    expect(parseRetryAfterMs('0', now)).toBeNull();
    expect(parseRetryAfterMs('nonsense', now)).toBeNull();
    expect(parseRetryAfterMs(null, now)).toBeNull();
  });
});

describe('multi-target API, masking, permissions and test sends', () => {
  it('manages targets with masked URLs, preserves URL when omitted on update, enforces the limit of 10 and tests per target', async () => {
    const { env: e, sent } = await setupEnv();
    expect((await e.call<{ targets: NotificationTargetView[] }>('GET', '/api/system/notifications')).body).toEqual({ targets: [] });
    expect((await e.call('POST', '/api/system/notifications/targets', { name: 'Bad', url: 'ftp://x' })).status).toBe(400);

    const secretUrl = 'https://ntfy.example/my-super-secret-topic';
    const created = await e.call<{ target: NotificationTargetView }>('POST', '/api/system/notifications/targets', {
      name: 'Ops ntfy',
      format: 'ntfy',
      url: secretUrl,
      events: { update: false },
    });
    expect(created.status).toBe(201);
    const target = created.body.target;
    expect(target.name).toBe('Ops ntfy');
    expect(target.format).toBe('ntfy');
    expect(target.urlHost).toBe('ntfy.example');
    expect(target.urlHint).toBe('https://ntfy.example/…opic');
    expect(JSON.stringify(created.body)).not.toContain('my-super-secret');
    expect(target.enabled).toBe(true);
    expect(target.servers).toBeNull();
    expect(target.events.update).toBe(false);
    expect(target.events.crash).toBe(true);
    // new optional events default to off
    expect(target.events.serverStarted).toBe(false);
    expect(target.events.serverStopped).toBe(false);
    expect(target.events.playerJoined).toBe(false);
    expect(target.events.playerLeft).toBe(false);

    // PATCH without url keeps the stored URL
    const patched = await e.call<{ target: NotificationTargetView }>('PATCH', `/api/system/notifications/targets/${target.id}`, {
      name: 'Ops Primary',
      events: { serverStarted: true },
    });
    expect(patched.status).toBe(200);
    expect(patched.body.target.name).toBe('Ops Primary');
    expect(patched.body.target.urlHint).toBe('https://ntfy.example/…opic');
    expect(patched.body.target.events.serverStarted).toBe(true);
    expect(JSON.stringify(patched.body)).not.toContain('my-super-secret');

    // test message goes to the preserved full URL with redirect: 'error' and records lastResult
    const tested = await e.call<{ sent: true; lastResult: { ok: boolean; error: string | null; at: number } }>(
      'POST',
      `/api/system/notifications/targets/${target.id}/test`,
    );
    expect(tested.status).toBe(200);
    expect(tested.body.sent).toBe(true);
    expect(tested.body.lastResult.ok).toBe(true);
    expect(tested.body.lastResult.error).toBeNull();
    expect(sent).toEqual([
      expect.objectContaining({
        url: secretUrl,
        redirect: 'error',
        body: 'Test message from WorldFoundry. Notifications work.',
      }),
    ]);

    const listed = await e.call<{ targets: NotificationTargetView[] }>('GET', '/api/system/notifications');
    expect(listed.body.targets[0]?.lastResult?.ok).toBe(true);
    expect(JSON.stringify(listed.body)).not.toContain('my-super-secret');

    // fill up to MAX_NOTIFICATION_TARGETS and confirm the 11th is rejected
    for (let i = 2; i <= MAX_NOTIFICATION_TARGETS; i++) {
      const res = await e.call('POST', '/api/system/notifications/targets', { name: `Target ${i}`, url: `https://hooks.example/t${i}` });
      expect(res.status).toBe(201);
    }
    const overflow = await e.call('POST', '/api/system/notifications/targets', { name: 'Too many', url: 'https://hooks.example/t11' });
    expect(overflow.status).toBe(409);
    expect(overflow.body).toMatchObject({ error: { code: 'NOTIFY_TARGET_LIMIT', params: { max: 10 } } });

    // delete one target and verify 404 for unknown id
    expect((await e.call('DELETE', `/api/system/notifications/targets/${target.id}`)).status).toBe(204);
    expect((await e.call('DELETE', `/api/system/notifications/targets/${target.id}`)).body).toMatchObject({ error: { code: 'NOTIFY_TARGET_NOT_FOUND' } });
    expect((await e.call('POST', `/api/system/notifications/targets/${target.id}/test`)).body).toMatchObject({ error: { code: 'NOTIFY_TARGET_NOT_FOUND' } });
  });

  it('records lastResult without the URL when a test message fails', async () => {
    const { env: e } = await setupEnv(500);
    const created = await e.call<{ target: NotificationTargetView }>('POST', '/api/system/notifications/targets', {
      name: 'Broken',
      url: 'https://hooks.example/very-secret-webhook-token',
    });
    const id = created.body.target.id;
    const failed = await e.call('POST', `/api/system/notifications/targets/${id}/test`);
    expect(failed.status).toBe(502);
    expect(failed.body).toMatchObject({ error: { code: 'NOTIFY_FAILED', message: 'The webhook answered with status 500.' } });
    expect(JSON.stringify(failed.body)).not.toContain('very-secret-webhook-token');

    const listed = await e.call<{ targets: NotificationTargetView[] }>('GET', '/api/system/notifications');
    expect(listed.body.targets[0]?.lastResult).toMatchObject({ ok: false, error: 'The webhook answered with status 500.' });
    expect(JSON.stringify(listed.body)).not.toContain('very-secret-webhook-token');
  });

  it('keeps all notification routes owner-only', async () => {
    const appEnv = await ServerEnv.create({ authToken: 'owner-secret-token' });
    env = appEnv;
    const owner = { authorization: 'Bearer owner-secret-token' };
    await appEnv.call('POST', '/api/auth/users', { name: 'Op', password: 'operator-pass-1', role: 'operator', servers: null }, owner);
    await appEnv.call('POST', '/api/auth/users', { name: 'Gu', password: 'guest-pass-1', role: 'guest', servers: null }, owner);
    const login = async (username: string, password: string): Promise<Record<string, string>> => {
      const res = await appEnv.call('POST', '/api/auth/login', { username, password });
      const header = res.headers['set-cookie'];
      return { cookie: (Array.isArray(header) ? String(header[0]) : String(header)).split(';')[0] ?? '' };
    };
    const op = await login('Op', 'operator-pass-1');
    const guest = await login('Gu', 'guest-pass-1');
    const created = await appEnv.call<{ target: NotificationTargetView }>('POST', '/api/system/notifications/targets', {
      name: 'Main',
      url: 'https://hooks.example/secret',
    }, owner);
    const id = created.body.target.id;

    for (const headers of [op, guest]) {
      expect((await appEnv.call('GET', '/api/system/notifications', undefined, headers)).status).toBe(403);
      expect((await appEnv.call('POST', '/api/system/notifications/targets', { name: 'X', url: 'https://hooks.example/x' }, headers)).status).toBe(403);
      expect((await appEnv.call('PATCH', `/api/system/notifications/targets/${id}`, { enabled: false }, headers)).status).toBe(403);
      expect((await appEnv.call('DELETE', `/api/system/notifications/targets/${id}`, undefined, headers)).status).toBe(403);
      expect((await appEnv.call('POST', `/api/system/notifications/targets/${id}/test`, undefined, headers)).status).toBe(403);
    }
  });
});

describe('legacy single-webhook migration on read', () => {
  it('migrates an existing encrypted single webhook on read with same URL, same events and new optional events off', async () => {
    testDb = await createTestDb();
    const box = SecretBox.inDataDir(testDb.dir);
    const secretSettings = new SecretSettings(testDb.db, box);
    const legacyUrl = 'https://ntfy.example/legacy-secret-topic';
    await secretSettings.set(
      KEY_NOTIFICATIONS,
      JSON.stringify({
        url: legacyUrl,
        format: 'ntfy',
        events: { crash: true, crashGaveUp: false, backupFailed: true, backupCopyFailed: true, diskLow: false, loginBlocked: true, update: false, modUpdates: true },
      }),
    );

    const sent: Sent[] = [];
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string>, body: String(init?.body), redirect: init?.redirect });
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    const bus = new EventBus();
    directNotify = new NotifyService({ db: testDb.db, bus, secrets: box, fetch: fake });
    const targets = await directNotify.list();
    expect(targets).toHaveLength(1);
    const migrated = targets[0]!;
    expect(migrated.format).toBe('ntfy');
    expect(migrated.enabled).toBe(true);
    expect(migrated.servers).toBeNull();
    expect(migrated.urlHost).toBe('ntfy.example');
    expect(migrated.urlHint).toBe('https://ntfy.example/…opic');
    expect(migrated.events).toEqual({
      crash: true,
      crashGaveUp: false,
      backupFailed: true,
      backupCopyFailed: true,
      backupBroken: true,
      diskLow: false,
      loginBlocked: true,
      update: false,
      modUpdates: true,
      serverStarted: false,
      serverStopped: false,
      playerJoined: false,
      playerLeft: false,
    });

    // verify the migrated URL itself was preserved intact and stored encrypted
    await directNotify.test(migrated.id);
    expect(sent[0]?.url).toBe(legacyUrl);
    const row = (await testDb.db.select().from(appSettings).where(eq(appSettings.key, KEY_NOTIFICATIONS)))[0];
    expect(row?.value).toMatch(/^enc:v1:/);
    expect(row?.value).not.toContain('legacy-secret-topic');
  });

  it('migrates a legacy setting with null url to an empty target list', async () => {
    testDb = await createTestDb();
    const box = SecretBox.inDataDir(testDb.dir);
    await new SecretSettings(testDb.db, box).set(KEY_NOTIFICATIONS, JSON.stringify({ url: null, format: 'discord', events: { crash: true } }));
    directNotify = new NotifyService({ db: testDb.db, bus: new EventBus(), secrets: box });
    expect(await directNotify.list()).toEqual([]);
  });

  it('leaves the legacy encrypted value untouched when the secret key is missing and migrates once the key returns', async () => {
    testDb = await createTestDb();
    const originalBox = SecretBox.inDataDir(testDb.dir);
    const legacyUrl = 'https://discord.com/api/webhooks/99/original-secret-token';
    await new SecretSettings(testDb.db, originalBox).set(
      KEY_NOTIFICATIONS,
      JSON.stringify({ url: legacyUrl, format: 'discord', events: { crash: true, update: false } }),
    );
    const storedBefore = (await testDb.db.select().from(appSettings).where(eq(appSettings.key, KEY_NOTIFICATIONS)))[0]?.value;
    expect(storedBefore).toMatch(/^enc:v1:/);

    // different / missing key file
    const wrongBox = SecretBox.inDataDir(await scratchDir('notify-wrong-key-'));
    const unreadable = new NotifyService({ db: testDb.db, bus: new EventBus(), secrets: wrongBox });
    expect(await unreadable.list()).toEqual([]);
    const storedAfterWrongKey = (await testDb.db.select().from(appSettings).where(eq(appSettings.key, KEY_NOTIFICATIONS)))[0]?.value;
    expect(storedAfterWrongKey).toBe(storedBefore);

    // once the original key file is back, migration succeeds without loss
    const sent: string[] = [];
    directNotify = new NotifyService({
      db: testDb.db,
      bus: new EventBus(),
      secrets: originalBox,
      fetch: (async (input: string | URL | Request) => {
        sent.push(String(input));
        return new Response(null, { status: 204 });
      }),
    });
    const restored = await directNotify.list();
    expect(restored).toHaveLength(1);
    expect(restored[0]?.events.update).toBe(false);
    expect(restored[0]?.events.serverStarted).toBe(false);
    await directNotify.test(restored[0]!.id);
    expect(sent).toEqual([legacyUrl]);
  });
});

describe('alert delivery and server filter', () => {
  it('reports crashes, backups, disk low, blocked sign-ins and mod updates with per-target event filters', async () => {
    const { env: e, sent } = await setupEnv();
    const server = await e.addServer({ name: 'Survival' });
    await e.call('POST', '/api/system/notifications/targets', {
      name: 'JSON Hook',
      format: 'json',
      url: 'https://hooks.example/x',
      events: { backupFailed: false },
    });
    const crash = { type: 'server.crashed' as const, serverId: server.id, exitCode: 1, lastLines: [], lastLinesRefs: [] };
    e.services.bus.emit(crash);
    e.services.bus.emit(crash);
    e.services.bus.emit({ type: 'backup.changed', serverId: server.id, backupId: 'b', kind: 'auto', status: 'failed', error: 'disk full', errorRef: null });
    e.services.bus.emit({ type: 'server.crash-restart', serverId: server.id, attempt: null, max: 3, delaySeconds: null });
    e.services.bus.emit({ type: 'backup.copy-failed', serverId: server.id, backupId: 'b', error: 'The backup target is not available.' });
    e.services.bus.emit({ type: 'system.disk-low', freeBytes: 2 * 1024 ** 3, totalBytes: 100 * 1024 ** 3 });
    e.services.bus.emit({ type: 'auth.blocked', ip: '203.0.113.7', minutes: 5 });
    const found = (projects: string[]) => ({ type: 'mods.updates' as const, serverId: server.id, ok: true, count: projects.length, projects, error: null, errorRef: null });
    e.services.bus.emit(found(['Sodium', 'Lithium']));
    e.services.bus.emit(found(['Lithium', 'Sodium']));
    e.services.bus.emit(found([]));

    await waitFor(() => sent.length >= 6 || undefined);
    await new Promise((resolve) => setTimeout(resolve, 80));
    const events = sent.map((entry) => JSON.parse(entry.body) as { event: string; text: string });
    expect(events).toHaveLength(6);
    expect(events.map((entry) => entry.event).sort()).toEqual(['backupCopyFailed', 'crash', 'crashGaveUp', 'diskLow', 'loginBlocked', 'modUpdates']);
    expect(events.find((entry) => entry.event === 'crash')?.text).toBe('Server "Survival" crashed (exit code 1).');
    expect(events.find((entry) => entry.event === 'modUpdates')?.text).toBe('2 mod update(s) for "Survival": Sodium, Lithium. They can be installed on the Mods page.');
  });

  it('adds what was wrong as a second line of a crash, with the name of a mod kept harmless in Discord', async () => {
    const { env: e, sent } = await setupEnv();
    const server = await e.addServer({ name: 'Survival' });
    for (const format of ['json', 'discord']) await e.call('POST', '/api/system/notifications/targets', { name: format, format, url: `https://hooks.example/${format}` });
    const diagnosis: Diagnosis = {
      at: 2,
      startedAt: 1,
      exitCode: 1,
      signal: null,
      phase: 'running',
      causes: [{ code: 'mod-crashed', params: { mod: '**Bold** @everyone' }, confidence: 'likely', action: { code: 'open-mods', target: 'bold' } }],
    };
    e.services.bus.emit({ type: 'server.crashed', serverId: server.id, exitCode: 1, lastLines: [], lastLinesRefs: [], diagnosis });
    await waitFor(() => sent.length >= 2 || undefined);
    const body = (format: string): { text: string; content: string } => JSON.parse(sent.find((entry) => entry.url.endsWith(format))?.body ?? '{}') as { text: string; content: string };
    expect(body('json').text).toBe('Server "Survival" crashed (exit code 1).\nProbably: The mod "**Bold** @everyone" failed.');
    expect(body('discord').content).toBe(`Server "Survival" crashed (exit code 1).\n${escapeDiscordText('Probably: The mod "**Bold** @everyone" failed.')}`);
    expect(body('discord').content).not.toContain('**Bold**');
  });

  it('filters by server and never turns a restriction into "all" when its server is deleted', async () => {
    const { env: e, sent } = await setupEnv();
    const alpha = await e.addServer({ name: 'Alpha' });
    const beta = await e.addServer({ name: 'Beta' });

    const created = await e.call<{ target: NotificationTargetView }>('POST', '/api/system/notifications/targets', {
      name: 'Alpha Only',
      format: 'json',
      url: 'https://hooks.example/alpha',
      servers: [alpha.id],
    });
    const targetId = created.body.target.id;

    // beta crash is ignored; alpha crash is delivered
    e.services.bus.emit({ type: 'server.crashed', serverId: beta.id, exitCode: 1, lastLines: [], lastLinesRefs: [] });
    e.services.bus.emit({ type: 'server.crashed', serverId: alpha.id, exitCode: 2, lastLines: [], lastLinesRefs: [] });
    await waitFor(() => sent.length >= 1 || undefined);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(sent.map((entry) => (JSON.parse(entry.body) as { serverId: string }).serverId)).toEqual([alpha.id]);

    // deleting alpha removes it from the restriction -> [] (NOT null!)
    expect((await e.call('DELETE', `/api/servers/${alpha.id}?confirm=true`)).status).toBe(200);
    const afterDelete = await e.call<{ targets: NotificationTargetView[] }>('GET', '/api/system/notifications');
    expect(afterDelete.body.targets.find((t) => t.id === targetId)?.servers).toEqual([]);

    // beta and a newly created gamma server still do not trigger the restricted target
    const gamma = await e.addServer({ name: 'Gamma' });
    e.services.bus.emit({ type: 'server.crashed', serverId: beta.id, exitCode: 3, lastLines: [], lastLinesRefs: [] });
    e.services.bus.emit({ type: 'server.crashed', serverId: gamma.id, exitCode: 4, lastLines: [], lastLinesRefs: [] });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sent).toHaveLength(1);
  });
});

describe('retry backoff with a fake clock', () => {
  it('retries 5xx and network errors at most 3 more times (10s, 1m, 5m) and updates lastResult', async () => {
    testDb = await createTestDb();
    await testDb.db.insert(servers).values(serverRow('s1', { name: 'Main' }));
    const bus = new EventBus();
    const attemptTimes: number[] = [];
    const responses: Array<() => Promise<Response>> = [
      async () => new Response(null, { status: 503 }),
      async () => {
        throw new TypeError('fetch failed');
      },
      async () => new Response(null, { status: 500 }),
      async () => new Response(null, { status: 502 }),
      async () => new Response(null, { status: 204 }),
    ];
    let call = 0;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(Date.parse('2026-06-01T12:00:00Z'));

    directNotify = new NotifyService({
      db: testDb.db,
      bus,
      fetch: (async () => {
        attemptTimes.push(Date.now());
        const next = responses[call++];
        return next === undefined ? new Response(null, { status: 204 }) : next();
      }),
    });
    const target = await directNotify.create({ name: 'Flaky', format: 'json', url: 'https://hooks.example/flaky' });
    directNotify.start();

    const start = Date.now();
    bus.emit({ type: 'server.crashed', serverId: 's1', exitCode: 1, lastLines: [], lastLinesRefs: [] });
    await waitImmediate(() => attemptTimes.length === 1);
    expect(attemptTimes).toEqual([start]);
    expect((await directNotify.list())[0]?.lastResult).toEqual({ at: start, ok: false, error: 'The webhook answered with status 503.' });

    // retry 1 at 10 s
    await vi.advanceTimersByTimeAsync(9_999);
    expect(attemptTimes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await waitImmediate(() => attemptTimes.length === 2);
    expect(attemptTimes).toEqual([start, start + 10_000]);
    expect((await directNotify.list())[0]?.lastResult).toEqual({ at: start + 10_000, ok: false, error: 'The webhook address could not be reached.' });

    // retry 2 at +60 s
    await vi.advanceTimersByTimeAsync(59_999);
    expect(attemptTimes).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await waitImmediate(() => attemptTimes.length === 3);
    expect(attemptTimes).toEqual([start, start + 10_000, start + 70_000]);

    // retry 3 at +300 s
    await vi.advanceTimersByTimeAsync(299_999);
    expect(attemptTimes).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    await waitImmediate(() => attemptTimes.length === 4);
    expect(attemptTimes).toEqual([start, start + 10_000, start + 70_000, start + 370_000]);

    // exhausted after 1 initial + 3 retries: no further attempts
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await flush();
    expect(attemptTimes).toHaveLength(4);
    expect(target.id).toBeTruthy();
  });

  it('respects Retry-After on 429 up to 10 minutes, retries timeouts, and does not retry other 4xx', async () => {
    testDb = await createTestDb();
    await testDb.db.insert(servers).values(serverRow('s1', { name: 'Main' }));
    const bus = new EventBus();
    const attemptTimes: number[] = [];
    let step = 0;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(Date.parse('2026-06-01T12:00:00Z'));

    directNotify = new NotifyService({
      db: testDb.db,
      bus,
      fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
        attemptTimes.push(Date.now());
        step += 1;
        if (step === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
        if (step === 2) return new Response(null, { status: 429, headers: { 'Retry-After': '900' } });
        if (step === 3) {
          // hang until our 10 s timeout aborts the signal
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason instanceof Error ? init.signal.reason : new Error('aborted')));
          });
        }
        return new Response(null, { status: 204 });
      }),
    });
    const target = await directNotify.create({ name: 'RateLimited', format: 'json', url: 'https://hooks.example/rl' });
    directNotify.start();

    const t0 = Date.now();
    bus.emit({ type: 'server.crashed', serverId: 's1', exitCode: 1, lastLines: [], lastLinesRefs: [] });
    await waitImmediate(() => attemptTimes.length === 1);
    expect(attemptTimes).toEqual([t0]);

    // 429 with Retry-After: 120 -> waits 120 s
    await vi.advanceTimersByTimeAsync(119_999);
    expect(attemptTimes).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await waitImmediate(() => attemptTimes.length === 2);
    expect(attemptTimes).toEqual([t0, t0 + 120_000]);

    // 429 with Retry-After: 900 -> capped at 10 min (600 s)
    await vi.advanceTimersByTimeAsync(599_999);
    expect(attemptTimes).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await waitImmediate(() => attemptTimes.length === 3);
    expect(attemptTimes).toEqual([t0, t0 + 120_000, t0 + 720_000]);

    // attempt 3 hangs and times out at 10 s -> triggers retry 3 after 300 s
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect((await directNotify.list()).find((t) => t.id === target.id)?.lastResult).toEqual({
      at: t0 + 730_000,
      ok: false,
      error: 'The webhook timed out.',
    });
    await vi.advanceTimersByTimeAsync(300_000);
    await waitImmediate(() => attemptTimes.length === 4);
    expect(attemptTimes).toHaveLength(4);
    expect((await directNotify.list()).find((t) => t.id === target.id)?.lastResult).toEqual({
      at: t0 + 1_030_000,
      ok: true,
      error: null,
    });

    // other 4xx (400 / 404) are NOT retried
    const fourXxCalls: number[] = [];
    directNotify.stop();
    directNotify = new NotifyService({
      db: testDb.db,
      bus,
      fetch: (async () => {
        fourXxCalls.push(Date.now());
        return new Response(null, { status: 404 });
      }),
    });
    directNotify.start();
    bus.emit({ type: 'auth.blocked', ip: '198.51.100.1', minutes: 5 });
    await waitImmediate(() => fourXxCalls.length === 1);
    expect(fourXxCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await flush();
    expect(fourXxCalls).toHaveLength(1);
    expect((await directNotify.list())[0]?.lastResult?.error).toBe('The webhook answered with status 404.');
  });
});

describe('bounded queue, target isolation, disable/remove and shutdown', () => {
  it('bounds the queue per target by dropping the oldest, keeps order, isolates slow targets, and drops queues on disable/remove/shutdown', async () => {
    testDb = await createTestDb();
    await testDb.db
      .insert(servers)
      .values([1, 2, 3, 4, 5, 6].map((n) => serverRow(`s${n}`, { name: `S${n}` })));
    const bus = new EventBus();

    const slowDelivered: string[] = [];
    const fastDelivered: string[] = [];
    const slowGate = { blocked: false, release: (): void => undefined };

    directNotify = new NotifyService({
      db: testDb.db,
      bus,
      maxQueueSize: 3,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body)) as { text: string };
        if (url.includes('/slow')) {
          if (!slowGate.blocked) {
            slowGate.blocked = true;
            await new Promise<void>((resolve) => {
              slowGate.release = resolve;
            });
          }
          slowDelivered.push(body.text);
          return new Response(null, { status: 204 });
        }
        fastDelivered.push(body.text);
        return new Response(null, { status: 204 });
      }),
    });

    const slowTarget = await directNotify.create({
      name: 'Slow',
      format: 'json',
      url: 'https://hooks.example/slow',
      events: { serverStarted: true, serverStopped: true },
    });
    const fastTarget = await directNotify.create({
      name: 'Fast',
      format: 'json',
      url: 'https://hooks.example/fast',
      events: { serverStarted: true, serverStopped: true },
    });
    directNotify.start();

    // emit 6 distinct notices while Slow's 1st delivery (S1) is blocked
    // S2..S6 enter the waiting queue of size 3 -> S2 and S3 (oldest) are dropped, S4 S5 S6 kept in order
    for (let i = 1; i <= 6; i++) {
      bus.emit({ type: 'server.stopped', serverId: `s${i}`, exitCode: 0 });
      await waitFor(() => fastDelivered.length === i || undefined);
    }

    // Fast target was never delayed by Slow target
    expect(fastDelivered).toEqual([1, 2, 3, 4, 5, 6].map((n) => `Server "S${n}" stopped.`));
    expect(slowDelivered).toEqual([]);

    // release Slow target's 1st delivery: remaining queued items arrive in exact FIFO order
    slowGate.release();
    await waitFor(() => slowDelivered.length === 4 || undefined);
    expect(slowDelivered).toEqual([
      'Server "S1" stopped.',
      'Server "S4" stopped.',
      'Server "S5" stopped.',
      'Server "S6" stopped.',
    ]);

    // disabling a target drops its queued deliveries and aborts in-flight work
    const disableGate = { started: false, aborted: false, release: (): void => undefined };
    directNotify.stop();
    const afterDisable: string[] = [];
    directNotify = new NotifyService({
      db: testDb.db,
      bus,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/slow')) {
          await new Promise<void>((resolve, reject) => {
            disableGate.started = true;
            disableGate.release = resolve;
            init?.signal?.addEventListener('abort', () => {
              disableGate.aborted = true;
              reject(new Error('aborted'));
            });
          });
          afterDisable.push(url);
        }
        return new Response(null, { status: 204 });
      }),
    });
    directNotify.start();

    bus.emit({ type: 'server.stopped', serverId: 's1', exitCode: 0 });
    bus.emit({ type: 'server.stopped', serverId: 's2', exitCode: 0 });
    await waitFor(() => disableGate.started || undefined);
    await directNotify.update(slowTarget.id, { enabled: false });
    disableGate.release();
    await flush();
    expect(disableGate.aborted).toBe(true);
    expect(afterDisable).toEqual([]);

    // removing a target drops it cleanly
    await directNotify.remove(fastTarget.id);
    expect((await directNotify.list()).map((t) => t.id)).toEqual([slowTarget.id]);
  });

  it('cancels pending retry and player bundle timers on shutdown (stop)', async () => {
    testDb = await createTestDb();
    await testDb.db.insert(servers).values(serverRow('s1', { name: 'Main' }));
    const bus = new EventBus();
    let calls = 0;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    directNotify = new NotifyService({
      db: testDb.db,
      bus,
      fetch: (async () => {
        calls += 1;
        return new Response(null, { status: 503 });
      }),
    });
    await directNotify.create({
      name: 'Hook',
      format: 'json',
      url: 'https://hooks.example/shutdown',
      events: { crash: true, playerJoined: true },
    });
    directNotify.start();

    bus.emit({ type: 'server.crashed', serverId: 's1', exitCode: 1, lastLines: [], lastLinesRefs: [] });
    bus.emit({ type: 'server.status', serverId: 's1', status: { ...offlineStatus(), state: 'online', players: ['Alex'] } });
    await waitImmediate(() => calls === 1);
    expect(calls).toBe(1);

    // stop cancels both the 10 s retry timer and the 30 s player bundle timer
    directNotify.stop();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await flush();
    expect(calls).toBe(1);
  });
});

describe('new optional events and 30 s player bundling', () => {
  it('reports serverStarted and serverStopped on manual stop, but not on app shutdown or crash', async () => {
    const { env: e, sent } = await setupEnv();
    const server = await e.addServer({ name: 'Lifecycle' });
    await e.call('POST', '/api/system/notifications/targets', {
      name: 'Lifecycle Hook',
      format: 'json',
      url: 'https://hooks.example/life',
      events: { serverStarted: true, serverStopped: true, crash: false },
    });

    await e.call('POST', `/api/servers/${server.id}/start`);
    await e.waitState(server.id, 'online');
    await waitFor(() => sent.length >= 1 || undefined);
    expect(JSON.parse(sent[0]!.body)).toMatchObject({ event: 'serverStarted', serverId: server.id, text: 'Server "Lifecycle" is online.' });

    // manual stop triggers serverStopped
    await e.call('POST', `/api/servers/${server.id}/stop`);
    await e.waitState(server.id, 'offline');
    await waitFor(() => sent.length >= 2 || undefined);
    expect(JSON.parse(sent[1]!.body)).toMatchObject({ event: 'serverStopped', serverId: server.id, text: 'Server "Lifecycle" stopped.' });

    // start again, then app shutdown (manager.shutdown) must NOT report serverStopped
    await e.call('POST', `/api/servers/${server.id}/start`);
    await e.waitState(server.id, 'online');
    await waitFor(() => sent.length >= 3 || undefined);
    await e.services.manager.shutdown(5000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sent).toHaveLength(3);
  });

  it('bundles player joins and leaves per server within 30 s, respects per-target filters and escapes untrusted names', async () => {
    testDb = await createTestDb();
    await testDb.db.insert(servers).values([serverRow('s1', { name: 'Survival' }), serverRow('s2', { name: 'Creative' })]);
    const bus = new EventBus();
    const sent: Sent[] = [];

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(Date.parse('2026-06-01T12:00:00Z'));

    directNotify = new NotifyService({
      db: testDb.db,
      bus,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        sent.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string>, body: String(init?.body), redirect: init?.redirect });
        return new Response(null, { status: 204 });
      }),
    });

    await directNotify.create({
      name: 'Discord Both',
      format: 'discord',
      url: 'https://discord.com/api/webhooks/1/tokentokentoken',
      events: { playerJoined: true, playerLeft: true },
    });
    await directNotify.create({
      name: 'JSON Joins Only',
      format: 'json',
      url: 'https://hooks.example/joins-only',
      events: { playerJoined: true, playerLeft: false },
    });
    directNotify.start();

    const emitStatus = (serverId: string, state: 'online' | 'stopping' | 'offline', players: string[]): void => {
      bus.emit({ type: 'server.status', serverId, status: { ...offlineStatus(), state, players } });
    };

    emitStatus('s1', 'online', []);
    emitStatus('s2', 'online', []);
    emitStatus('s1', 'online', ['Alex']);
    await vi.advanceTimersByTimeAsync(10_000);
    emitStatus('s1', 'online', ['Alex', '@everyone [evil](https://x.test)']);
    emitStatus('s2', 'online', ['Cara']);
    await vi.advanceTimersByTimeAsync(10_000);
    emitStatus('s1', 'online', ['@everyone [evil](https://x.test)']); // Alex left

    // before 30 s for s1: nothing sent yet
    await vi.advanceTimersByTimeAsync(9_999);
    await flush();
    expect(sent).toHaveLength(0);

    // at 30 s for s1: ONE bundled message per target (Discord gets joins+leaves escaped; JSON gets joins only)
    await vi.advanceTimersByTimeAsync(1);
    await waitImmediate(() => sent.length === 2);
    expect(sent).toHaveLength(2);
    const discordMsg = sent.find((entry) => entry.url.includes('discord.com'));
    const jsonMsg = sent.find((entry) => entry.url.includes('joins-only'));
    expect(discordMsg).toBeDefined();
    expect(jsonMsg).toBeDefined();

    const discordBody = JSON.parse(discordMsg!.body) as { content: string; allowed_mentions: { parse: string[] } };
    expect(discordBody.allowed_mentions).toEqual({ parse: [] });
    expect(discordBody.content).toContain('Alex, \\@everyone \\[evil\\]\\(https\\://x.test\\) joined; Alex left.');

    const jsonBody = JSON.parse(jsonMsg!.body) as { event: string; text: string };
    expect(jsonBody.event).toBe('playerJoined');
    expect(jsonBody.text).toBe('Alex, @everyone [evil](https://x.test) joined "Survival".');
    expect(jsonBody.text).not.toContain('left');

    // 10 s later, s2's own 30 s bundle flushes independently
    await vi.advanceTimersByTimeAsync(10_000);
    await waitImmediate(() => sent.length === 4);
    expect(sent).toHaveLength(4);

    // stopping the server clears tracked players without firing spurious playerLeft
    emitStatus('s1', 'stopping', []);
    emitStatus('s1', 'offline', []);
    await vi.advanceTimersByTimeAsync(60_000);
    await flush();
    expect(sent).toHaveLength(4);
  });
});
