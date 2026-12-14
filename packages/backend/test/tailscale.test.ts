import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ActivityPage, AuthStatus, InviteCreated, SessionView, TailscaleState } from '../src/contract.js';
import { TotpStore, stepAt, totpCode } from '../src/auth/totp.js';
import { HelperError, fileHelper, findTailscaleHelper, type HelperRequest, type TailscaleHelper } from '../src/network/tailscale-helper.js';
import { KEY_PUBLIC_LINK, TailscaleService, realTailscale, tailscaleCandidates } from '../src/network/tailscale.js';
import { SettingsStore } from '../src/settings/store.js';
import { FakeTailscale } from './fake-tailscale.js';
import { ServerEnv, type EnvOptions } from './server-env.js';

const TOKEN = 'machine-token-123';
const owner = { authorization: `Bearer ${TOKEN}` };
const PASSWORD = 'owner-password-1';
const NAME = 'foundry.tail1234.ts.net';
const totpAt = (secret: string, ms: number): string => totpCode(secret, stepAt(ms));
// only Linux knows the right to change Tailscale as an account of its own; elsewhere no command is named
const OPERATOR = process.platform === 'win32' || process.platform === 'darwin' ? null : 'tester';
const LINK = '/api/system/tailscale/public-link';
const cookieOf = (headers: Record<string, unknown>): string => String([headers['set-cookie']].flat()[0]).split(';')[0] ?? '';
// how a visitor's request arrives through Tailscale's proxy on this machine
const visitor = (ip = '203.0.113.7', host = NAME): Record<string, string> => ({ host, 'x-forwarded-host': host, 'x-forwarded-proto': 'https', 'x-forwarded-for': ip, 'tailscale-funnel-request': '?1' });

describe('tailscale', () => {
  let env: ServerEnv;
  let ts: FakeTailscale;
  afterEach(async () => {
    await env?.close();
  });

  const create = async (options: EnvOptions = {}): Promise<void> => {
    env = await ServerEnv.create({ authToken: TOKEN, ...options, config: { host: '0.0.0.0', ...options.config }, tailscale: { run: ts.run, ...options.tailscale } });
  };
  const twoStep = async (): Promise<string> => {
    await env.call('POST', '/api/auth/password', { currentPassword: TOKEN, newPassword: PASSWORD }, owner);
    const setup = await env.call<{ secret: string }>('POST', '/api/auth/totp/setup', { currentPassword: PASSWORD }, owner);
    expect((await env.call('POST', '/api/auth/totp/enable', { code: totpAt(setup.body.secret, Date.now()) }, owner)).status).toBe(200);
    return setup.body.secret;
  };
  const open = async (options: EnvOptions = {}): Promise<TailscaleState> => {
    ts = new FakeTailscale();
    await create(options);
    await twoStep();
    const { status, body } = await env.call<TailscaleState>('PUT', LINK, { enabled: true }, owner);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.publicLink.on).toBe(true);
    return body;
  };
  const state = async (): Promise<TailscaleState> => (await env.call<TailscaleState>('GET', '/api/system/tailscale', undefined, owner)).body;
  const health = async (headers: Record<string, string>): Promise<number> => (await env.call('GET', '/api/health', undefined, headers)).status;

  it('tells every state of the program apart', async () => {
    ts = new FakeTailscale();
    await create();
    expect(await state()).toEqual({
      status: 'running',
      version: '1.106.5',
      dnsName: NAME,
      urls: [`http://${NAME}:3999`, 'http://100.101.102.103:3999'],
      operatorUser: OPERATOR,
      port: 3999,
      setup: { available: false, step: null, loginUrl: null, error: null },
      publicLink: { on: false, url: null, missing: ['password', 'two-step'], approvalUrl: null },
    });
    for (const [backend, status] of [['NeedsLogin', 'signed-out'], ['NeedsMachineAuth', 'needs-approval'], ['Stopped', 'off'], ['Starting', 'starting'], ['NoState', 'starting']] as const) {
      ts.backendState = backend;
      expect(await state(), backend).toMatchObject({ status, urls: [] });
    }
    ts.daemon = false;
    expect((await state()).status).toBe('stopped');
    ts.installed = false;
    expect(await state()).toMatchObject({ status: 'missing', dnsName: null });
  });

  it('shows only addresses WorldFoundry listens on', async () => {
    ts = new FakeTailscale();
    await create({ config: { host: '127.0.0.1' } });
    expect((await state()).urls).toEqual([]);
  });

  it('lets friends of a shared machine open it by its name, and no other name', async () => {
    ts = new FakeTailscale();
    await create();
    expect(await health({ host: `${NAME}:3999` })).toBe(403);
    await env.services.tailscale.check();
    expect(await health({ host: `${NAME}:3999` })).toBe(200);
    expect(await health({ host: 'foundry:3999' })).toBe(200);
    expect(await health({ host: 'other.tail1234.ts.net' })).toBe(403);
    // a forwarding the owner made by hand opens nothing by itself
    expect(await health(visitor())).toBe(403);
  });

  it('opens the public link only with a password and two-step login', async () => {
    ts = new FakeTailscale();
    await create();
    expect((await env.call('PUT', LINK, { enabled: true }, owner)).body).toMatchObject({ error: { code: 'PUBLIC_LINK_NEEDS_LOGIN' } });
    expect(ts.changes).toEqual([]);
    await twoStep();
    const { body } = await env.call<TailscaleState>('PUT', LINK, { enabled: true }, owner);
    expect(body.publicLink).toEqual({ on: true, url: `https://${NAME}`, missing: [], approvalUrl: null });
    expect(ts.changes).toEqual(['funnel --bg --https=443 http://127.0.0.1:3999']);
    expect(await health(visitor())).toBe(200);
  });

  it('takes the address and the protocol of the visitor from Tailscale only while the link is open', async () => {
    await open();
    const { body } = await env.call<InviteCreated>('POST', '/api/auth/invites', { name: 'Alex', role: 'guest' }, owner);
    const origin = { ...visitor(), origin: `https://${NAME}` };
    const accepted = await env.call<AuthStatus>('POST', '/api/auth/invites/accept', { token: body.token, password: 'friend-password-1' }, origin);
    expect(accepted.status).toBe(200);
    expect(String(accepted.headers['set-cookie'])).toContain('Secure');
    const { body: list } = await env.call<{ sessions: SessionView[] }>('GET', '/api/auth/sessions', undefined, owner);
    expect(list.sessions.find((session) => session.name === 'Alex')?.ip).toBe('203.0.113.7');
    expect(env.services.tailscale.trustsProxy('127.0.0.1')).toBe(true);
    expect(env.services.tailscale.trustsProxy('::ffff:127.0.0.1')).toBe(true);
    expect(env.services.tailscale.trustsProxy('192.168.1.5')).toBe(false);

    // every visitor has an attempt limit of their own
    for (let attempt = 0; attempt < 5; attempt++) await env.call('POST', '/api/auth/login', { password: 'wrong' }, visitor('203.0.113.8'));
    expect((await env.call('POST', '/api/auth/login', { password: 'wrong' }, visitor('203.0.113.8'))).status).toBe(429);
    expect((await env.call('POST', '/api/auth/login', { password: 'wrong' }, visitor('203.0.113.9'))).status).toBe(401);

    await env.call('PUT', LINK, { enabled: false }, owner);
    expect(env.services.tailscale.trustsProxy('127.0.0.1')).toBe(false);
  });

  it('does not let visitors choose another host or use the access token', async () => {
    await open();
    for (const host of ['localhost', '127.0.0.1', '192.168.1.5:3999', 'evil.example']) expect(await health(visitor('203.0.113.7', host)), host).toBe(403);
    expect((await env.call('GET', '/api/servers', undefined, { ...visitor(), ...owner })).status).toBe(401);
    expect((await env.call('GET', '/api/servers', undefined, owner)).status).toBe(200);
  });

  it('closes at once when two-step login is switched off, and tells Tailscale with the next check', async () => {
    ts = new FakeTailscale();
    await create();
    const secret = await twoStep();
    await env.call('PUT', LINK, { enabled: true }, owner);
    const off = await env.call('POST', '/api/auth/totp/disable', { currentPassword: PASSWORD, code: totpAt(secret, Date.now() + 30_000) }, owner);
    expect(off.status).toBe(200);
    expect(await health(visitor())).toBe(403);
    expect((await state()).publicLink).toMatchObject({ on: false, url: null, missing: ['two-step'] });
    ts.operator = false;
    await env.services.tailscale.check();
    expect(ts.serve?.AllowFunnel).toEqual({ [`${NAME}:443`]: true });
    ts.operator = true;
    await env.services.tailscale.check();
    expect(ts.serve?.AllowFunnel).toEqual({});
    const log = await env.call<ActivityPage>('GET', '/api/activity', undefined, owner);
    expect(log.body.entries.filter((entry) => entry.action === 'public-link.closed')).toHaveLength(1);
  });

  it('lets nobody in under a name of ALLOWED_HOSTS while the link is closed but still forwarded', async () => {
    await open({ config: { allowedHosts: ['craft.example.org'] } });
    expect(await health(visitor('203.0.113.7', 'craft.example.org'))).toBe(403);
    ts.operator = false;
    await env.call('PUT', LINK, { enabled: false }, owner);
    expect(ts.serve?.AllowFunnel).toEqual({ [`${NAME}:443`]: true });
    expect(await health(visitor('203.0.113.7', 'craft.example.org'))).toBe(403);
    expect(await health(visitor())).toBe(403);
    expect(await health({ host: 'craft.example.org' })).toBe(200);
  });

  it('never takes the access token or a missing login from the internet, also through a forwarding of the owner', async () => {
    ts = new FakeTailscale();
    await create({ config: { allowedHosts: [NAME] } });
    expect(await health(visitor())).toBe(200);
    expect((await env.call('GET', '/api/servers', undefined, { ...visitor(), ...owner })).status).toBe(401);
    await env.close();
    env = await ServerEnv.create({ config: { host: '0.0.0.0', allowedHosts: [NAME] }, tailscale: { run: ts.run } });
    expect((await env.call('GET', '/api/servers')).status).toBe(200);
    expect((await env.call('GET', '/api/servers', undefined, visitor())).status).toBe(401);
  });

  it('closes when two-step login is switched off by the reset command', async () => {
    await open();
    expect(await health(visitor())).toBe(200);
    // what `worldfoundry reset-password` does in a process of its own
    await new TotpStore(env.t.db, null).save(null);
    expect(await health(visitor())).toBe(403);
    await env.services.tailscale.check();
    expect(ts.serve?.Web).toEqual({});
  });

  it('keeps a private forwarding the owner made out of the public link', async () => {
    await open();
    ts.serve = { ...ts.serve, AllowFunnel: {} };
    await env.call('PUT', LINK, { enabled: false }, owner);
    expect(Object.keys(ts.serve?.Web ?? {})).toEqual([`${NAME}:443`]);
    const again = await env.call<TailscaleState>('PUT', LINK, { enabled: true }, owner);
    expect(again.body.publicLink.url).toBe(`https://${NAME}:8443`);
  });

  it('leaves forwardings of the owner alone', async () => {
    ts = new FakeTailscale();
    ts.occupy(443);
    ts.serve = { ...ts.serve, Foreground: { session: { TCP: { '8443': {} } } } };
    await create();
    await twoStep();
    const { body } = await env.call<TailscaleState>('PUT', LINK, { enabled: true }, owner);
    expect(body.publicLink.url).toBe(`https://${NAME}:10000`);
    await env.call('PUT', LINK, { enabled: false }, owner);
    expect(Object.keys(ts.serve?.Web ?? {})).toEqual([`${NAME}:443`]);
    ts.occupy(10000);
    expect((await env.call('PUT', LINK, { enabled: true }, owner)).body).toMatchObject({ error: { code: 'PUBLIC_LINK_PORTS_TAKEN' } });
  });

  it('refuses visitors although Tailscale could not be told to stop, and tries again', async () => {
    await open();
    ts.operator = false;
    expect((await env.call('PUT', LINK, { enabled: false }, owner)).body).toMatchObject({
      error: { code: 'TAILSCALE_OPERATOR', ...(OPERATOR === null ? {} : { details: { command: `sudo tailscale set --operator=${OPERATOR}` } }) },
    });
    expect(await health(visitor())).toBe(403);
    expect((await state()).publicLink.on).toBe(false);
    ts.operator = true;
    await env.services.tailscale.check();
    expect(ts.serve?.Web).toEqual({});
    expect(await new SettingsStore(env.t.db).get(KEY_PUBLIC_LINK)).toBeNull();
  });

  it('names what is missing when it cannot be opened', async () => {
    ts = new FakeTailscale();
    await create();
    await twoStep();
    const attempt = async (): Promise<{ error?: { code: string } } & Partial<TailscaleState>> => (await env.call<{ error?: { code: string } } & Partial<TailscaleState>>('PUT', LINK, { enabled: true }, owner)).body;
    ts.approved = false;
    expect((await attempt()).publicLink).toMatchObject({ on: false, approvalUrl: 'https://login.tailscale.com/f/funnel?node=abc123' });
    expect((await state()).publicLink.approvalUrl).toBeNull();
    ts.approved = true;
    ts.operator = false;
    expect((await attempt()).error?.code).toBe('TAILSCALE_OPERATOR');
    ts.operator = true;
    ts.version = '1.72.1-t123';
    expect((await attempt()).error?.code).toBe('TAILSCALE_OUTDATED');
    ts.backendState = 'Stopped';
    expect((await attempt()).error?.code).toBe('TAILSCALE_NOT_RUNNING');
    expect(await health(visitor())).toBe(403);
  });

  it('cannot be opened when WorldFoundry listens on one address only', async () => {
    ts = new FakeTailscale();
    await create({ config: { host: '192.168.1.5' } });
    await twoStep();
    expect((await env.call('PUT', LINK, { enabled: true }, owner)).body).toMatchObject({ error: { code: 'PUBLIC_LINK_ADDRESS' } });
  });

  it('follows a changed port, and a link taken back with the program itself', async () => {
    await open();
    env.services.network.setActive('0.0.0.0', 4100);
    await env.services.tailscale.check();
    expect(ts.serve?.Web).toEqual({ [`${NAME}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:4100' } } } });
    expect((await state()).publicLink.on).toBe(true);
    ts.release(443);
    await env.services.tailscale.check();
    expect((await state()).publicLink.on).toBe(false);
  });

  it('stays closed while its setting cannot be read, and opens once it can', async () => {
    await open();
    const settings = new SettingsStore(env.t.db);
    let broken = true;
    const read = settings.getJson.bind(settings);
    settings.getJson = async <T>(key: string): Promise<T | null> => {
      if (broken) throw new Error('database is locked');
      return read<T>(key);
    };
    const next = new TailscaleService({ settings, run: ts.run, lock: env.services.lock, listening: () => ({ host: '0.0.0.0', port: 3999 }), login: () => ({ enabled: true, password: true, twoStep: true }) });
    await next.load();
    expect(next.linkOpen).toBe(false);
    broken = false;
    await next.check();
    expect(next.linkOpen).toBe(true);
  });

  it('is open again after a restart, also while Tailscale is still starting', async () => {
    await open();
    ts.daemon = false;
    const next = new TailscaleService({
      settings: new SettingsStore(env.t.db),
      run: ts.run,
      lock: env.services.lock,
      listening: () => ({ host: '0.0.0.0', port: 3999 }),
      login: () => ({ enabled: true, password: true, twoStep: true }),
    });
    expect(next.linkOpen).toBe(false);
    await next.load();
    await next.check();
    expect(next.linkOpen).toBe(true);
    expect(next.hostNames()).toEqual([NAME, 'foundry']);
  });
});

describe('setting Tailscale up', () => {
  const SETUP = '/api/system/tailscale/setup';
  let env: ServerEnv;
  let ts: FakeTailscale;
  let asked: HelperRequest[];
  afterEach(async () => {
    await env.close();
  });
  const state = async (): Promise<TailscaleState> => (await env.call<TailscaleState>('GET', '/api/system/tailscale', undefined, owner)).body;
  const create = async (run: TailscaleHelper['run'], authToken: string | null = TOKEN): Promise<void> => {
    ts = new FakeTailscale();
    asked = [];
    const helper: TailscaleHelper = {
      run: async (request, options) => {
        asked.push(request);
        return run(request, options);
      },
    };
    env = await ServerEnv.create({ ...(authToken === null ? {} : { authToken }), config: { host: '0.0.0.0' }, tailscale: { run: ts.run, helper } });
  };

  it('installs and connects in the background and names the address for signing in', async () => {
    let finish = (): void => undefined;
    const waiting = new Promise<void>((resolve) => (finish = resolve));
    await create(async (_request, { onStep }) => {
      onStep?.('install');
      await waiting;
      ts.installed = true;
      ts.backendState = 'NeedsLogin';
      return { code: null, stdout: '', stderr: '\nTo authenticate, visit:\n\n\thttps://login.tailscale.com/a/abc123\n\n' };
    });
    ts.installed = false;
    expect((await state()).setup).toEqual({ available: true, step: null, loginUrl: null, error: null });
    expect((await env.call('POST', SETUP, {}, owner)).status).toBe(400);
    expect((await env.call('POST', SETUP, { confirm: true }, owner)).status).toBe(202);
    await expect.poll(async () => (await state()).setup.step).toBe('install');
    // a second click does not start a second installation
    expect((await env.call('POST', SETUP, { confirm: true }, owner)).status).toBe(202);
    finish();
    await expect.poll(async () => (await state()).setup).toEqual({ available: true, step: null, loginUrl: 'https://login.tailscale.com/a/abc123', error: null });
    expect(asked).toEqual([{ action: 'setup' }]);
    ts.backendState = 'Running';
    expect(await state()).toMatchObject({ status: 'running', setup: { loginUrl: null } });
    await expect.poll(async () => (await env.call<ActivityPage>('GET', '/api/activity', undefined, owner)).body.entries.map((entry) => entry.action)).toContain('tailscale.setup');
  });

  it('tells which step failed, and can be tried again', async () => {
    await create(async () => {
      throw new HelperError('INSTALL', 'E: Could not get lock');
    });
    await env.call('POST', SETUP, { confirm: true }, owner);
    await expect.poll(async () => (await state()).setup).toEqual({ available: true, step: null, loginUrl: null, error: { code: 'INSTALL', detail: 'E: Could not get lock' } });
    await env.call('POST', SETUP, { confirm: true }, owner);
    await expect.poll(() => asked.length).toBe(2);
  });

  it('needs a login, and an installation that can do it', async () => {
    await create(async () => ({ code: 0, stdout: '', stderr: '' }), null);
    expect((await env.call('POST', SETUP, { confirm: true })).body).toMatchObject({ error: { code: 'TAILSCALE_SETUP_NEEDS_LOGIN' } });
    expect(asked).toEqual([]);
    await env.close();
    env = await ServerEnv.create({ authToken: TOKEN });
    expect((await env.call('POST', SETUP, { confirm: true }, owner)).body).toMatchObject({ error: { code: 'TAILSCALE_SETUP_UNAVAILABLE' } });
  });

  it('switches the public link through the helper when the account may not change Tailscale', async () => {
    await create(async (request) => {
      if (request.action === 'setup') throw new Error('not asked for');
      ts.operator = true;
      const result = await ts.run(request.action === 'funnel-on' ? ['funnel', '--bg', `--https=${request.httpsPort}`, `http://127.0.0.1:${request.targetPort}`] : ['funnel', `--https=${request.httpsPort}`, 'off'], { timeoutMs: 1000 });
      ts.operator = false;
      return result;
    });
    ts.operator = false;
    await env.call('POST', '/api/auth/password', { currentPassword: TOKEN, newPassword: PASSWORD }, owner);
    const secret = (await env.call<{ secret: string }>('POST', '/api/auth/totp/setup', { currentPassword: PASSWORD }, owner)).body.secret;
    await env.call('POST', '/api/auth/totp/enable', { code: totpAt(secret, Date.now()) }, owner);
    const on = await env.call<TailscaleState>('PUT', LINK, { enabled: true }, owner);
    expect(on.body.publicLink).toMatchObject({ on: true, url: `https://${NAME}` });
    expect((await env.call<TailscaleState>('PUT', LINK, { enabled: false }, owner)).body.publicLink.on).toBe(false);
    expect(ts.serve?.Web).toEqual({});
    expect(asked).toEqual([{ action: 'funnel-on', httpsPort: 443, targetPort: 3999 }, { action: 'funnel-off', httpsPort: 443 }]);
  });
});

describe('the files shared with the helper', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'wf-tailscale-'));
    await mkdir(path.join(dir, 'request'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const request = path.join('request', 'tailscale.json');

  it('takes the answer to its own request only', async () => {
    const steps: string[] = [];
    const answer = fileHelper(dir, { pollMs: 10 }).run({ action: 'funnel-off', httpsPort: 8443 }, { timeoutMs: 10_000, onStep: (step) => steps.push(step) });
    await expect.poll(() => existsSync(path.join(dir, request))).toBe(true);
    const sent = JSON.parse(await readFile(path.join(dir, request), 'utf8')) as { id: string };
    expect(sent).toEqual({ schema: 1, id: expect.any(String), action: 'funnel-off', httpsPort: 8443 });
    const reply = (body: object): Promise<void> => writeFile(path.join(dir, 'tailscale-status.json'), JSON.stringify({ schema: 1, updatedAt: 1, ...body }));
    await reply({ id: 'another', state: 'done', code: 1, stdout: '', stderr: 'old' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await reply({ id: sent.id, state: 'running', step: 'start' });
    await expect.poll(() => steps).toEqual(['start']);
    await reply({ id: sent.id, state: 'done', code: 0, stdout: 'ok', stderr: '' });
    expect(await answer).toEqual({ code: 0, stdout: 'ok', stderr: '' });
  });

  it('takes the request back when nobody answers', async () => {
    await expect(fileHelper(dir, { pollMs: 10, pickupMs: 50 }).run({ action: 'setup' }, { timeoutMs: 10_000 })).rejects.toMatchObject({ code: 'SILENT' });
    expect(existsSync(path.join(dir, request))).toBe(false);
  });

  it('is offered only where install.sh put the helper', async () => {
    expect(findTailscaleHelper(dir, dir, 'linux')).toBeNull();
    await mkdir(path.join(dir, 'tools'));
    await writeFile(path.join(dir, 'tools', 'tailscale-setup.mjs'), '');
    expect(findTailscaleHelper(dir, dir, 'linux')).not.toBeNull();
    expect(findTailscaleHelper(dir, dir, 'win32')).toBeNull();
    expect(findTailscaleHelper(undefined, dir, 'linux')).toBeNull();
  });
});

describe('the tailscale program', () => {
  const node = (script: string): string[] => ['-e', script];
  const run = realTailscale([process.execPath]);

  it('is looked for in the usual places', async () => {
    expect(tailscaleCandidates('/opt/ts', 'win32')).toEqual(['/opt/ts']);
    expect(tailscaleCandidates(undefined, 'win32', { ProgramFiles: 'D:\\Programs' })).toEqual(['tailscale', 'D:\\Programs\\Tailscale\\tailscale.exe']);
    expect(await realTailscale(['/does/not/exist'])(['status'], { timeoutMs: 1000 })).toMatchObject({ code: null, missing: true });
    expect(await realTailscale(['/does/not/exist', process.execPath])(node('console.log(1)'), { timeoutMs: 10_000 })).toMatchObject({ code: 0, stdout: '1\n', missing: false });
  });

  it('ends when the awaited text appears or the time is over', async () => {
    const started = Date.now();
    const waiting = await run(node("console.log('go to https://x.example/a'); setInterval(() => {}, 1000)"), { timeoutMs: 20_000, until: /(https:\S+)\s/ });
    expect(waiting).toMatchObject({ code: null, stdout: 'go to https://x.example/a\n' });
    expect(await run(node('setInterval(() => {}, 1000)'), { timeoutMs: 300 })).toMatchObject({ code: null, missing: false });
    expect(Date.now() - started).toBeLessThan(15_000);
  });
});
