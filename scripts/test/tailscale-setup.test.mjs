// Tests of the privileged Tailscale helper (installer/linux/tailscale-setup.mjs): which requests it accepts, how it takes
// them and answers, and the setup the owner starts in a terminal. It runs on Linux only.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fsp, { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, processRequest, runAttached, runCommand, serve, setup, takeRequest, validateRequest, LOGIN_URL } from '../../installer/linux/tailscale-setup.mjs';

const options = { skip: process.platform === 'win32' ? 'Linux only' : false };
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ID = '0b7f7c8e-1111-4222-8333-444455556666';
const ok = (stdout = '') => ({ code: 0, stdout, stderr: '', missing: false });

async function workspace(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wf-tshelper-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'request'));
  await mkdir(path.join(root, 'work'));
  const w = { root, commands: [], logs: [] };
  w.ctx = createContext({
    root,
    log: (message) => w.logs.push(message),
    sleep: async () => undefined,
    fetch: async () => assert.fail('a request loads nothing'),
    attach: async () => assert.fail('a request starts no setup'),
    run: async (command, args) => {
      w.commands.push([command, ...args].join(' '));
      return ok('done');
    },
  });
  w.request = (body) => writeFile(path.join(root, 'request', 'tailscale.json'), typeof body === 'string' ? body : JSON.stringify({ schema: 1, id: ID, ...body }));
  w.answer = async () => JSON.parse(await readFile(path.join(root, 'tailscale-status.json'), 'utf8'));
  return w;
}

const SIGNED_IN = {
  HaveNodeKey: true,
  AuthURL: '',
  TailscaleIPs: ['100.1.2.3'],
  Self: { HostName: 'foundry', DNSName: 'foundry.tail1.ts.net.', UserID: 7 },
  User: { 7: { LoginName: 'alex@example.org' } },
  CurrentTailnet: { Name: 'example.org' },
};
const OPEN = { AuthURL: 'https://login.tailscale.com/a/x' };

// The setup in the terminal with a fake system: `state` is what the Tailscale service answers (missing: not installed,
// null: it does not run)
async function terminal(t, { state = 'NeedsLogin', afterInstall = 'NeedsLogin', afterStart = 'NeedsLogin', script = '#!/bin/sh\necho hi\n', codes = {}, onAttach, extra = {}, whois, onRestart } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wf-tssetup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const controller = new AbortController();
  const w = { dir, controller, state, commands: [], restarts: 0, extra, fetched: [], said: [], warned: [] };
  w.ctx = createContext({
    root: '/does/not/exist',
    tempParent: dir,
    signal: controller.signal,
    say: (message) => w.said.push(message),
    warn: (message) => w.warned.push(message),
    sleep: async () => undefined,
    fetch: async (url, init) => {
      w.fetched.push([url, init.redirect]);
      return script instanceof Error ? Promise.reject(script) : new Response(script);
    },
    run: async (command, args) => {
      const line = [command, ...args].join(' ');
      if (line === 'systemctl restart tailscaled') {
        w.restarts++;
        // the service forgets the sign-in, without a node key it asks for no new one
        if (onRestart === undefined) w.extra = {};
        else return { ...ok(), code: onRestart(w) ?? 0 };
        return ok();
      }
      if (line === 'tailscale whois --json 100.1.2.3') return ok(JSON.stringify(whois ?? {}));
      assert.equal(line, 'tailscale status --json --peers=false');
      if (w.state === 'missing') return { code: null, stdout: '', stderr: 'ENOENT', missing: true };
      return w.state === null ? { ...ok(), code: 1 } : ok(JSON.stringify({ BackendState: w.state, ...w.extra }));
    },
    attach: async (command, args, { signal }) => {
      assert.equal(signal, controller.signal);
      w.commands.push([command, ...args.map((arg) => path.basename(arg))].join(' '));
      if (command === 'sh') {
        w.script = await readFile(args[0], 'utf8');
        w.modes = [(await stat(path.dirname(args[0]))).mode & 0o777, (await stat(args[0])).mode & 0o777];
      }
      await onAttach?.(command, w);
      if (signal.aborted) return { code: null, missing: false };
      const code = codes[command] ?? 0;
      if (code === 0 && command === 'sh') w.state = afterInstall;
      if (code === 0 && command === 'systemctl') w.state = afterStart;
      if (code === 0 && command === 'tailscale') [w.state, w.extra] = ['Running', SIGNED_IN];
      return { code, missing: false };
    },
  });
  return w;
}

test('Tailscale helper: accepts the two fixed requests only', () => {
  const base = { schema: 1, id: ID };
  assert.deepEqual(validateRequest({ ...base, action: 'funnel-on', httpsPort: 443, targetPort: 3000 }), { id: ID, action: 'funnel-on', httpsPort: 443, targetPort: 3000 });
  assert.deepEqual(validateRequest({ ...base, action: 'funnel-off', httpsPort: 10000 }), { id: ID, action: 'funnel-off', httpsPort: 10000 });
  for (const bad of [
    null,
    [],
    {},
    { ...base, action: 'up' },
    { ...base, action: 'setup' },
    { ...base, action: 'setup', httpsPort: 443 },
    { ...base, action: 'funnel-off', httpsPort: 443, args: ['--ssh'] },
    { ...base, action: 'funnel-on', httpsPort: 22, targetPort: 3000 },
    { ...base, action: 'funnel-on', httpsPort: '443', targetPort: 3000 },
    { ...base, action: 'funnel-on', httpsPort: 443 },
    { ...base, action: 'funnel-on', httpsPort: 443, targetPort: '3000 --x' },
    { ...base, action: 'funnel-on', httpsPort: 443, targetPort: 70000 },
    { ...base, action: 'funnel-off', httpsPort: 443, targetPort: 1 },
    { ...base, id: '../../etc', action: 'funnel-off', httpsPort: 443 },
    { ...base, schema: 2, action: 'funnel-off', httpsPort: 443 },
  ])
    assert.equal(validateRequest(bad), null, JSON.stringify(bad));
});

test('Tailscale helper: follows no link and drops what is no request', options, async (t) => {
  const w = await workspace(t);
  const file = path.join(w.root, 'request', 'tailscale.json');
  assert.equal(await takeRequest(w.ctx), undefined);
  const secret = path.join(w.root, 'secret');
  await writeFile(secret, JSON.stringify({ schema: 1, id: ID, action: 'funnel-off', httpsPort: 443 }));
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

test('Tailscale helper: a folder with content in place of the request is set aside, never taken into a folder of root', options, async (t) => {
  const w = await workspace(t);
  const request = path.join(w.root, 'request');
  await mkdir(path.join(request, 'tailscale.json'));
  await writeFile(path.join(request, 'tailscale.json', 'inside'), 'x');
  assert.equal(await serve(w.ctx), 0);
  assert.deepEqual(await readdir(path.join(w.root, 'work')), []);
  assert.deepEqual((await readdir(w.root)).sort(), ['request', 'work']);
  const [aside, ...rest] = await readdir(request);
  assert.deepEqual(rest, []);
  assert.match(aside, /^\.unusable-[0-9a-f]{16}$/);
  assert.equal(await readFile(path.join(request, aside, 'inside'), 'utf8'), 'x', 'nothing in it is deleted');
  assert.ok(w.logs.some((line) => line.includes(aside)), 'the journal names it');
  // the next request works
  await w.request({ action: 'funnel-off', httpsPort: 443 });
  assert.equal(await processRequest(w.ctx), true);
  assert.equal((await w.answer()).state, 'done');
  assert.deepEqual(await readdir(path.join(w.root, 'work')), []);
});

test('Tailscale helper: a named pipe in place of the request does not stop it', options, async (t) => {
  const w = await workspace(t);
  execFileSync('mkfifo', [path.join(w.root, 'request', 'tailscale.json')]);
  assert.equal(await takeRequest(w.ctx), null);
  assert.deepEqual(await readdir(path.join(w.root, 'request')), []);
});

// Replaces a function of node:fs/promises, also for the script under test
function patch(t, name, replacement) {
  const original = fsp[name];
  const restore = () => {
    fsp[name] = original;
    syncBuiltinESMExports();
  };
  t.after(restore);
  fsp[name] = replacement(original);
  syncBuiltinESMExports();
  return restore;
}

test('Tailscale helper: a request that arrives while another one is read is not lost', options, async (t) => {
  const w = await workspace(t);
  const file = path.join(w.root, 'request', 'tailscale.json');
  await w.request({ action: 'funnel-off', httpsPort: 443 });
  const restore = patch(t, 'open', (open) => async (...args) => {
    const handle = await open(...args);
    if (args[0] === file) {
      restore();
      await writeFile(`${file}.tmp`, JSON.stringify({ schema: 1, id: ID, action: 'funnel-on', httpsPort: 443, targetPort: 3000 }));
      await fsp.rename(`${file}.tmp`, file);
    }
    return handle;
  });
  assert.equal((await takeRequest(w.ctx)).action, 'funnel-off');
  assert.equal((await takeRequest(w.ctx)).action, 'funnel-on');
  assert.equal(await takeRequest(w.ctx), undefined);
});

test('Tailscale helper: a request that cannot be taken away is not carried out, and the next try waits', options, async (t) => {
  const w = await workspace(t);
  const waits = [];
  w.ctx.sleep = async (ms) => waits.push(ms);
  await w.request({ action: 'funnel-off', httpsPort: 443 });
  const refuse = () => async () => Promise.reject(Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' }));
  for (const name of ['unlink', 'rmdir', 'rename']) patch(t, name, refuse);
  assert.equal(await serve(w.ctx), 1);
  assert.deepEqual(w.commands, []);
  assert.deepEqual(waits, [60_000]);
  assert.ok(w.logs.some((line) => /tailscale\.json.*EROFS/.test(line)));
});

test('Tailscale helper: a request to set Tailscale up is dropped without an answer', options, async (t) => {
  const w = await workspace(t);
  // what version 0.14.0 of the application sent
  await w.request({ action: 'setup' });
  assert.equal(await serve(w.ctx), 0);
  assert.deepEqual(w.commands, []);
  assert.deepEqual(await readdir(path.join(w.root, 'request')), []);
  assert.ok(!existsSync(path.join(w.root, 'tailscale-status.json')));
  assert.deepEqual(w.logs, ['An invalid request was dropped.']);
});

test('Tailscale helper: switches the public link, and never gives WorldFoundry rights over Tailscale', options, async (t) => {
  const w = await workspace(t);
  await w.request({ action: 'funnel-on', httpsPort: 8443, targetPort: 3000 });
  assert.equal(await processRequest(w.ctx), true);
  const { updatedAt, ...answer } = await w.answer();
  assert.equal(typeof updatedAt, 'number');
  assert.deepEqual(answer, { schema: 1, id: ID, state: 'done', code: 0, stdout: 'done', stderr: '' });
  assert.equal((await stat(path.join(w.root, 'tailscale-status.json'))).mode & 0o777, 0o640);
  await w.request({ action: 'funnel-off', httpsPort: 8443 });
  await processRequest(w.ctx);
  assert.equal(await processRequest(w.ctx), false);
  assert.deepEqual(w.commands, ['tailscale funnel --bg --https=8443 http://127.0.0.1:3000', 'tailscale funnel --https=8443 off']);
  const source = await readFile(path.join(ROOT, 'installer', 'linux', 'tailscale-setup.mjs'), 'utf8');
  assert.doesNotMatch(source, /--operator/);
});

test('Tailscale setup: installs with the official script, starts the service and connects', options, async (t) => {
  const w = await terminal(t, { state: 'missing', afterInstall: null });
  assert.equal(await setup(w.ctx), 0);
  assert.deepEqual(w.fetched, [['https://tailscale.com/install.sh', 'error']]);
  assert.equal(w.script, '#!/bin/sh\necho hi\n');
  assert.deepEqual(w.modes, [0o700, 0o600]);
  assert.deepEqual(w.commands, ['sh install.sh', 'systemctl enable --now tailscaled', 'tailscale up']);
  assert.match(w.said.join('\n'), /Tailscale is connected on this machine/);
  assert.match(w.said.join('\n'), /Machine: {2}foundry\.tail1\.ts\.net\n {2}Account: {2}alex@example\.org\n {2}Network: {2}example\.org\n\nNot yours\? Run sudo tailscale logout, then start again\./);
  assert.equal(w.restarts, 0);
  assert.deepEqual(w.warned, []);
  assert.deepEqual(await readdir(w.dir), [], 'nothing is left behind');
  // a request that comes in meanwhile clears its own folder away: the script never lies there
  const real = createContext();
  assert.equal(real.tempParent, '/run');
  assert.equal(path.dirname(real.workRoot), '/var/lib/worldfoundry-update');
});

test('Tailscale setup: changes nothing when this machine is signed in already', options, async (t) => {
  for (const [state, text] of [['Running', /already connected/], ['Starting', /already signed in/], ['NeedsMachineAuth', /waits for approval/]]) {
    const w = await terminal(t, { state, extra: SIGNED_IN });
    assert.equal(await setup(w.ctx), 0, state);
    assert.deepEqual([w.commands, w.fetched], [[], []]);
    assert.match(w.said.join('\n'), text);
    assert.match(w.said.join('\n'), /Account: {2}alex@example\.org/);
    assert.equal(w.restarts, 0);
  }
  // signed in before, only its service was stopped
  const w = await terminal(t, { state: null, afterStart: 'Running' });
  assert.equal(await setup(w.ctx), 0);
  assert.deepEqual(w.commands, ['systemctl enable --now tailscaled']);
});

test('Tailscale setup: says what failed and goes no further', options, async (t) => {
  for (const [settings, commands, message] of [
    [{ state: 'missing', script: Object.assign(new TypeError('fetch failed'), { cause: new Error('getaddrinfo ENOTFOUND') }) }, [], /could not be loaded.*ENOTFOUND/],
    [{ state: 'missing', script: '<html>' }, [], /did not answer with the installation script/],
    [{ state: 'missing', codes: { sh: 100 } }, ['sh install.sh'], /could not be installed/],
    [{ state: 'missing', afterInstall: 'missing' }, ['sh install.sh'], /"tailscale" was not found/],
    [{ state: null, codes: { systemctl: 1 } }, ['systemctl enable --now tailscaled'], /did not start/],
    [{ state: null, afterStart: null }, ['systemctl enable --now tailscaled'], /did not start/],
    [{ codes: { tailscale: 1 } }, ['tailscale up'], /did not connect/],
  ]) {
    const w = await terminal(t, settings);
    assert.equal(await setup(w.ctx), 1);
    assert.deepEqual(w.commands, commands);
    assert.match(w.warned.join('\n'), message);
    assert.equal(w.restarts, commands.includes('tailscale up') ? 1 : 0);
    assert.deepEqual(await readdir(w.dir), []);
  }
});

test('Tailscale setup: ends at any step when it is stopped, and cleans up', options, async (t) => {
  for (const [settings, stopAt, commands] of [
    [{ state: 'missing' }, 'sh', ['sh install.sh']],
    [{ state: null }, 'systemctl', ['systemctl enable --now tailscaled']],
    [{}, 'tailscale', ['tailscale up']],
  ]) {
    const w = await terminal(t, { ...settings, onAttach: (command, { controller }) => (command === stopAt ? controller.abort('SIGINT') : undefined) });
    assert.equal(await setup(w.ctx), 130, stopAt);
    assert.deepEqual(w.commands, commands);
    assert.match(w.warned.join('\n'), /Stopped before Tailscale was connected/);
    assert.equal(w.restarts, stopAt === 'tailscale' ? 1 : 0);
    assert.deepEqual(await readdir(w.dir), []);
  }
});

test('Tailscale setup: shows the account without control characters, also when an older version leaves it out', options, async (t) => {
  const hostile = { ...SIGNED_IN, User: { 7: { LoginName: 'ev\u001b[2Jil\u202e@example.org\r\n' } }, CurrentTailnet: { Name: '\u009b1mnet' } };
  const w = await terminal(t, { state: 'Running', extra: hostile });
  assert.equal(await setup(w.ctx), 0);
  assert.match(w.said.join('\n'), /Account: {2}ev\[2Jil@example\.org\n {2}Network: {2}1mnet\n/);

  const older = await terminal(t, { state: 'Running', extra: { ...SIGNED_IN, User: null }, whois: { UserProfile: { LoginName: 'alex@example.org' } } });
  await setup(older.ctx);
  assert.match(older.said.join('\n'), /Account: {2}alex@example\.org/);
  const unknown = await terminal(t, { state: 'Running' });
  assert.equal(await setup(unknown.ctx), 0);
  assert.match(unknown.said.join('\n'), /Account: {2}unknown/);
});

test('Tailscale setup: withdraws a sign-in nobody finished', options, async (t) => {
  const stop = (change = () => undefined) => ({
    onAttach: (command, w) => {
      if (command !== 'tailscale') return;
      w.extra = OPEN;
      change(w);
      w.controller.abort('SIGHUP');
    },
  });
  const all = (w) => [...w.said, ...w.warned].join('\n');

  const done = await terminal(t, stop());
  assert.equal(await setup(done.ctx), 129);
  assert.equal(done.restarts, 1);
  assert.match(all(done), /was withdrawn/);
  assert.doesNotMatch(all(done), /still works/);

  // the restart did not help, or nobody knows
  const open = await terminal(t, { ...stop(), onRestart: () => undefined });
  await setup(open.ctx);
  assert.match(all(open), /The address for signing in still works\..*sudo systemctl stop tailscaled/);
  const silent = await terminal(t, { ...stop(), onRestart: (w) => void (w.state = null) });
  await setup(silent.ctx);
  // no address yet, but the service that is fetching one could not be restarted
  const early = await terminal(t, { ...stop((w) => (w.extra = {})), onRestart: () => 1 });
  await setup(early.ctx);
  for (const w of [silent, early]) assert.match(all(w), /could not be made sure.*sudo systemctl stop tailscaled/);
  for (const w of [open, silent, early]) assert.doesNotMatch(all(w), /was withdrawn/);

  const unsettled = await terminal(t, { ...stop(), onRestart: (w) => void ([w.state, w.extra] = ['NoState', {}]) });
  await setup(unsettled.ctx);
  // a node key that is not valid: the restarted service asks for a new address by itself
  const invalid = await terminal(t, { ...stop(), onRestart: (w) => void (w.extra = { HaveNodeKey: true }) });
  await setup(invalid.ctx);
  for (const w of [unsettled, invalid]) {
    assert.equal(w.restarts, 1);
    assert.match(all(w), /could not be made sure/);
    assert.doesNotMatch(all(w), /was withdrawn/);
  }

  // a new node key alone does not mean signed in
  const keyed = await terminal(t, stop((w) => (w.extra = { ...OPEN, HaveNodeKey: true })));
  assert.equal(await setup(keyed.ctx), 129);
  assert.equal(keyed.restarts, 1);
  assert.match(all(keyed), /Withdrawing the address[^]*was withdrawn/);
  assert.doesNotMatch(all(keyed), /is signed in on this machine/);

  // signed in before (its sign-in has expired): the service is left alone
  const before = await terminal(t, { extra: { HaveNodeKey: true }, ...stop() });
  await setup(before.ctx);
  assert.equal(before.restarts, 0);
  assert.match(all(before), /still works/);

  // somebody was faster than Ctrl+C: the owner sees who
  const late = await terminal(t, stop((w) => ([w.state, w.extra] = ['Running', SIGNED_IN])));
  assert.equal(await setup(late.ctx), 129);
  assert.equal(late.restarts, 0);
  assert.match(all(late), /is signed in on this machine[^]*Account: {2}alex@example\.org[^]*Not yours\?/);
  assert.doesNotMatch(all(late), /before Tailscale was connected|was withdrawn/);
});

test('Tailscale setup: reacts to a stop while it asks for the status or waits for the service', options, async (t) => {
  // the first look, the look after the installation: the service is not started any more
  for (const [settings, stopAt, commands] of [
    [{ state: null }, 1, []],
    [{ state: 'missing', afterInstall: null }, 2, ['sh install.sh']],
  ]) {
    const w = await terminal(t, settings);
    const { run } = w.ctx;
    let looks = 0;
    w.ctx.run = async (...args) => {
      const result = await run(...args);
      if (++looks === stopAt) w.controller.abort('SIGINT');
      return result;
    };
    assert.equal(await setup(w.ctx), 130);
    assert.deepEqual(w.commands, commands);
  }
  // a service that does not get ready
  for (const settings of [{ state: null, afterStart: 'NoState' }, { state: 'NoState' }]) {
    const w = await terminal(t, settings);
    let waits = 0;
    w.ctx.sleep = async () => {
      if (++waits === 2) w.controller.abort('SIGINT');
    };
    assert.equal(await setup(w.ctx), 130);
    assert.equal(waits, 2);
    assert.ok(!w.commands.includes('tailscale up'));
  }
});

test('Tailscale setup: Ctrl+C ends the waiting program too', options, async () => {
  // the real signal handling and a real program, which shows its output directly and waits like `tailscale up`
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { runAttached, setupInTerminal } from ${JSON.stringify(new URL('../../installer/linux/tailscale-setup.mjs', import.meta.url).href)};
      process.exitCode = await setupInTerminal({
        run: async () => ({ code: 0, stdout: '{"BackendState":"NeedsLogin"}', stderr: '', missing: false }),
        attach: (command, args, options) => runAttached('sh', ['-c', 'trap "echo ended; exit 1" INT; echo https://login.tailscale.com/a/x; while :; do sleep 0.1; done'], options),
      });`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let output = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => (output += chunk));
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    output += chunk;
    if (chunk.includes('https://login.tailscale.com/a/x')) child.kill('SIGINT');
  });
  const guard = setTimeout(() => child.kill('SIGKILL'), 30_000);
  const code = await new Promise((resolve) => child.on('close', resolve));
  clearTimeout(guard);
  assert.equal(code, 130, output);
  assert.match(output, /ended/);
  assert.match(output, /Stopped before Tailscale was connected/);
});

test('Tailscale setup: a program that ignores Ctrl+C is ended, a package manager may finish', options, async () => {
  const stopped = async (script, settings) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort('SIGINT'), 500);
    const started = Date.now();
    const result = await runAttached('sh', ['-c', script], { signal: controller.signal, ...settings });
    return { ...result, ms: Date.now() - started };
  };
  const ignoring = await stopped('trap "" INT; sleep 60', { killAfterMs: 200 });
  assert.equal(ignoring.code, null);
  assert.ok(ignoring.ms < 20_000);
  // the shell ends at once, what it started still works for a while
  const finishing = await stopped(`sh -c 'trap "" INT; sleep 2'; true`, {});
  assert.ok(finishing.ms >= 1900, `${finishing.ms} ms`);
  assert.equal((await runAttached('/does/not/exist', [])).missing, true);
});

test('Tailscale setup: the script and the command take no further arguments', options, async (t) => {
  const script = path.join(ROOT, 'installer', 'linux', 'tailscale-setup.mjs');
  for (const args of [['setup', '--ssh'], ['up'], ['--operator=x']]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Unknown arguments/);
  }

  // the command with a program folder of its own, and an `id` that says root
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wf-tscommand-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const install = path.join(dir, 'install');
  await mkdir(path.join(install, 'node'), { recursive: true });
  await mkdir(path.join(install, 'app', 'backend', 'dist'), { recursive: true });
  await mkdir(path.join(dir, 'bin'));
  await writeFile(path.join(install, 'app', 'backend', 'dist', 'cli.js'), '');
  const executable = async (file, text) => {
    await writeFile(file, `#!/bin/sh\n${text}\n`);
    await chmod(file, 0o755);
  };
  await executable(path.join(install, 'node', 'node'), 'echo "args: $*"; env');
  await executable(path.join(dir, 'bin', 'id'), 'echo 0');
  await executable(path.join(dir, 'bin', 'runuser'), 'echo "runuser $*"');
  const command = path.join(dir, 'worldfoundry');
  await writeFile(command, (await readFile(path.join(ROOT, 'installer', 'linux', 'worldfoundry'), 'utf8')).replace('INSTALL_DIR=/opt/worldfoundry', `INSTALL_DIR='${install}'`));
  const call = (...args) => spawnSync('sh', [command, ...args], { encoding: 'utf8', env: { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, NODE_OPTIONS: '--require=/tmp/x.js' } });
  const direct = call('setup-tailscale');
  assert.equal(direct.status, 0);
  assert.match(direct.stdout, new RegExp(`^args: ${install}/tools/tailscale-setup\\.mjs setup$`, 'm'));
  assert.match(direct.stdout, /^HOME=\/root$/m);
  assert.doesNotMatch(direct.stdout, /NODE_OPTIONS|runuser/);
  const refused = call('setup-tailscale', '--ssh');
  assert.equal(refused.status, 2);
  assert.equal(refused.stdout, '');
  assert.match(refused.stderr, /no further arguments/);
  assert.match(call('reset-password', '--password-stdin').stdout, /^runuser -u worldfoundry -- env .*cli\.js reset-password --password-stdin$/m);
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
