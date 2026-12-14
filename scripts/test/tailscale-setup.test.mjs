// Tests of the privileged Tailscale helper (installer/linux/tailscale-setup.mjs): which requests it accepts, how it takes
// them, the steps of the setup and the answer. It runs on Linux only.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, processRequest, runCommand, takeRequest, validateRequest, LOGIN_URL } from '../../installer/linux/tailscale-setup.mjs';

const options = { skip: process.platform === 'win32' ? 'Linux only' : false };
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ID = '0b7f7c8e-1111-4222-8333-444455556666';
const ok = (stdout = '') => ({ code: 0, stdout, stderr: '', missing: false });
const LOGIN = '\nTo authenticate, visit:\n\n\thttps://login.tailscale.com/a/abc123\n\n';

async function workspace(t, { installed = true, daemon = true, up = ok(), script = '#!/bin/sh\necho hi\n', installCode = 0 } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wf-tshelper-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'request'));
  await mkdir(path.join(root, 'work'));
  const w = { root, commands: [], steps: [], fetched: [], state: { installed, daemon } };
  w.ctx = createContext({
    root,
    sleep: async () => undefined,
    fetch: async (url, init) => {
      w.fetched.push([url, init.redirect]);
      return script instanceof Error ? Promise.reject(script) : new Response(script);
    },
    run: async (command, args) => {
      w.commands.push([command, ...args].join(' ').replace(/\/\S*tailscale-install-\w+\//, ''));
      if (command === 'sh') {
        w.script = await readFile(args[0], 'utf8');
        w.state.installed = installCode === 0;
        return { ...ok(), code: installCode, stderr: installCode === 0 ? '' : 'E: Could not get lock\n' };
      }
      if (command === 'systemctl') {
        w.state.daemon = w.state.daemon || w.startable !== false;
        return ok();
      }
      if (!w.state.installed) return { code: null, stdout: '', stderr: 'ENOENT', missing: true };
      if (args[0] === 'status') return w.state.daemon ? ok('{"BackendState":"NeedsLogin"}') : { ...ok(), code: 1 };
      return args[0] === 'up' ? up : ok('done');
    },
  });
  w.request = (body) => writeFile(path.join(root, 'request', 'tailscale.json'), typeof body === 'string' ? body : JSON.stringify({ schema: 1, id: ID, ...body }));
  w.answer = async () => JSON.parse(await readFile(path.join(root, 'tailscale-status.json'), 'utf8'));
  return w;
}

test('Tailscale helper: accepts the three fixed requests only', () => {
  const base = { schema: 1, id: ID };
  assert.deepEqual(validateRequest({ ...base, action: 'setup' }), { id: ID, action: 'setup' });
  assert.deepEqual(validateRequest({ ...base, action: 'funnel-on', httpsPort: 443, targetPort: 3000 }), { id: ID, action: 'funnel-on', httpsPort: 443, targetPort: 3000 });
  assert.deepEqual(validateRequest({ ...base, action: 'funnel-off', httpsPort: 10000 }), { id: ID, action: 'funnel-off', httpsPort: 10000 });
  for (const bad of [
    null,
    [],
    {},
    { ...base, action: 'up' },
    { ...base, action: 'setup', args: ['--ssh'] },
    { ...base, action: 'setup', httpsPort: 443 },
    { ...base, action: 'funnel-on', httpsPort: 22, targetPort: 3000 },
    { ...base, action: 'funnel-on', httpsPort: '443', targetPort: 3000 },
    { ...base, action: 'funnel-on', httpsPort: 443 },
    { ...base, action: 'funnel-on', httpsPort: 443, targetPort: '3000 --x' },
    { ...base, action: 'funnel-on', httpsPort: 443, targetPort: 70000 },
    { ...base, action: 'funnel-off', httpsPort: 443, targetPort: 1 },
    { ...base, id: '../../etc', action: 'setup' },
    { ...base, schema: 2, action: 'setup' },
  ])
    assert.equal(validateRequest(bad), null, JSON.stringify(bad));
});

test('Tailscale helper: follows no link and drops what is no request', options, async (t) => {
  const w = await workspace(t);
  const file = path.join(w.root, 'request', 'tailscale.json');
  assert.equal(await takeRequest(w.ctx), undefined);
  const secret = path.join(w.root, 'secret');
  await writeFile(secret, JSON.stringify({ schema: 1, id: ID, action: 'setup' }));
  await symlink(secret, file);
  assert.equal(await takeRequest(w.ctx), null);
  assert.ok(existsSync(secret), 'the target of the link stays');
  await w.request('x'.repeat(5000));
  assert.equal(await takeRequest(w.ctx), null);
  await w.request('{');
  assert.equal(await processRequest(w.ctx), true);
  await mkdir(file);
  assert.equal(await takeRequest(w.ctx), null);
  assert.deepEqual(await readdir(path.join(w.root, 'request')), []);
  assert.deepEqual(await readdir(path.join(w.root, 'work')), []);
  assert.deepEqual(w.commands, []);
  assert.ok(!existsSync(path.join(w.root, 'tailscale-status.json')));
});

test('Tailscale helper: installs with the official script, connects and answers with the address for signing in', options, async (t) => {
  const w = await workspace(t, { installed: false, daemon: false, up: { code: null, stdout: '', stderr: LOGIN, missing: false } });
  await w.request({ action: 'setup' });
  assert.equal(await processRequest(w.ctx), true);
  assert.deepEqual(w.fetched, [['https://tailscale.com/install.sh', 'error']]);
  assert.equal(w.script, '#!/bin/sh\necho hi\n');
  assert.deepEqual(
    w.commands.filter((command) => !command.startsWith('tailscale status')),
    ['sh install.sh', 'systemctl enable --now tailscaled', 'tailscale up'],
  );
  const answer = await w.answer();
  assert.equal(answer.id, ID);
  assert.equal(answer.state, 'done');
  assert.equal(LOGIN_URL.exec(answer.stderr)[0], 'https://login.tailscale.com/a/abc123');
  assert.equal((await stat(path.join(w.root, 'tailscale-status.json'))).mode & 0o777, 0o640);
  assert.deepEqual(await readdir(path.join(w.root, 'work')), []);
  assert.equal(await processRequest(w.ctx), false);
});

test('Tailscale helper: does not install again, and never gives WorldFoundry rights over Tailscale', options, async (t) => {
  const w = await workspace(t);
  await w.request({ action: 'setup' });
  await processRequest(w.ctx);
  assert.deepEqual(w.fetched, []);
  assert.deepEqual(w.commands, ['tailscale status --json --peers=false', 'tailscale up']);
  await w.request({ action: 'funnel-on', httpsPort: 8443, targetPort: 3000 });
  await processRequest(w.ctx);
  await w.request({ action: 'funnel-off', httpsPort: 8443 });
  await processRequest(w.ctx);
  assert.deepEqual(w.commands.slice(2), ['tailscale funnel --bg --https=8443 http://127.0.0.1:3000', 'tailscale funnel --https=8443 off']);
  const source = await readFile(path.join(ROOT, 'installer', 'linux', 'tailscale-setup.mjs'), 'utf8');
  assert.doesNotMatch(source, /--operator/);
});

test('Tailscale helper: names the step that failed', options, async (t) => {
  for (const [settings, error, message] of [
    [{ installed: false, script: Object.assign(new TypeError('fetch failed'), { cause: new Error('getaddrinfo ENOTFOUND') }) }, 'DOWNLOAD', /ENOTFOUND/],
    [{ installed: false, script: '<html>' }, 'DOWNLOAD', /did not answer with the installation script/],
    [{ installed: false, installCode: 100 }, 'INSTALL', /Could not get lock/],
    [{ up: { code: 1, stdout: '', stderr: 'Error: changing settings\n', missing: false } }, 'CONNECT', /changing settings/],
  ]) {
    const w = await workspace(t, settings);
    await w.request({ action: 'setup' });
    await processRequest(w.ctx);
    const answer = await w.answer();
    assert.equal(answer.state, 'failed');
    assert.equal(answer.error, error);
    assert.match(answer.message, message);
  }
  const w = await workspace(t, { daemon: false });
  w.startable = false;
  await w.request({ action: 'setup' });
  await processRequest(w.ctx);
  assert.equal((await w.answer()).error, 'START');
});

test('Tailscale helper: ends a program at the awaited text or after its time', options, async () => {
  const started = Date.now();
  const waiting = await runCommand('sh', ['-c', 'echo https://login.tailscale.com/a/x; sleep 60'], { timeoutMs: 30_000, until: LOGIN_URL });
  assert.equal(waiting.code, null);
  assert.equal((await runCommand('sh', ['-c', 'sleep 60'], { timeoutMs: 200 })).code, null);
  assert.equal((await runCommand('/does/not/exist', [], { timeoutMs: 1000 })).missing, true);
  assert.ok(Date.now() - started < 20_000);
});

test('Tailscale helper: the units and the package', async () => {
  const read = async (...parts) => (await readFile(path.join(ROOT, ...parts), 'utf8')).replace(/\r\n/g, '\n');
  const service = await read('installer', 'linux', 'worldfoundry-tailscale.service');
  assert.match(service, /^Type=oneshot$/m);
  assert.match(service, /^StartLimitIntervalSec=0$/m);
  assert.match(service, /^ExecStart=\/opt\/worldfoundry\/node\/node \/opt\/worldfoundry\/tools\/tailscale-setup\.mjs$/m);
  assert.match(await read('installer', 'linux', 'worldfoundry-tailscale.path'), /^PathExists=\/var\/lib\/worldfoundry-update\/request\/tailscale\.json$/m);
  assert.match(await read('installer', 'linux', 'install.sh'), /systemctl enable --now worldfoundry-tailscale\.path/);
  assert.match(await read('installer', 'linux', 'uninstall.sh'), /systemctl disable --now worldfoundry-tailscale\.path/);
  assert.match(await read('scripts', 'package.mjs'), /'tools', 'tailscale-setup\.mjs'/);
});
