#!/usr/bin/env node
// WorldFoundry - privileged Tailscale helper for Linux (Node built-ins only, a single file).
//
// It runs as root, in one of two ways:
//
// 1. Without an argument (worldfoundry-tailscale.service, triggered by worldfoundry-tailscale.path). The application runs
//    without rights and can only ASK for one of two fixed things:
//
//      funnel-on   forward one Funnel port to the web interface on 127.0.0.1
//      funnel-off  take such a forwarding back
//
//      <update-root>/request/tailscale.json    writable by the application, hence also by everything that runs as its user
//      <update-root>/tailscale-status.json     written by this script only; readable by the application's group
//      <update-root>/tailscale-work/           root only, made anew for every request
//
//    Nothing is ever moved out of request/: a folder from there would still belong to the application's user, who could
//    change it while root works in it. The request is read and removed in place.
//
// 2. With the argument "setup" (`sudo worldfoundry setup-tailscale`), started by the owner in a terminal: installs
//    Tailscale with the official script of tailscale.com if it is missing, starts its service and connects this machine.
//    No request can ask for this: whoever may ask could join the machine to a Tailscale network of their own. This way
//    touches none of the files above, so it can run at the same time as a request.
//
// WorldFoundry deliberately does NOT become the "operator" of Tailscale: an operator may change every setting, also
// switch on Tailscale SSH, and a harmful mod runs as the same user as WorldFoundry. Nothing from a request reaches a
// command except two checked port numbers.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants as fsc } from 'node:fs';
import { chmod, chown, lstat, mkdir, mkdtemp, open, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PROTOCOL = 1;
export const REQUEST_NAME = 'tailscale.json';
export const STATUS_NAME = 'tailscale-status.json';
export const SCRIPT_URL = 'https://tailscale.com/install.sh';
export const FUNNEL_PORTS = [443, 8443, 10000];
const MAX_REQUEST = 4 * 1024;
const MAX_SCRIPT = 1024 * 1024;
const MAX_OUTPUT = 256 * 1024;
const RETRY_MS = 60_000;
// how long `systemctl` and `tailscale up` may take to end after Ctrl+C
const END_MS = 5_000;
// how long a package manager may take for that
const GROUP_MS = 10 * 60_000;
const COMMAND = 'sudo worldfoundry setup-tailscale';
const ID = /^[0-9a-f-]{36}$/;
// where the owner allows Funnel; complete once something follows it
export const LOGIN_URL = /https:\/\/login\.tailscale\.com\/[A-Za-z0-9\-._~/?#&=%]+(?=\s)/;
// a fixed environment: nothing is taken over from whoever started this
const ENV = { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', HOME: '/root', LANG: 'C', DEBIAN_FRONTEND: 'noninteractive' };

// Runs a program in a process group of its own and returns { code, stdout, stderr }; code null: not started, stopped
// after the time limit or as soon as `until` appeared in its output
export function runCommand(command, args, { timeoutMs, until } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(command, args, { shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: ENV, cwd: '/' });
    const stop = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(stop, timeoutMs);
    const check = () => {
      if (until !== undefined && (until.test(stdout) || until.test(stderr))) stop();
    };
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout = (stdout + chunk).slice(-MAX_OUTPUT);
      check();
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-MAX_OUTPUT);
      check();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}${error.message}`, missing: error.code === 'ENOENT' });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, missing: false });
    });
  });
}

// Runs a program whose output goes straight to the terminal and returns { code, missing }. It gets a session of its own,
// so Ctrl+C reaches it only through `signal`: as SIGINT for the whole group, which a package manager answers by finishing
// the package it is working on; the shell that started it is gone by then, so the whole group is waited for. killAfterMs:
// for programs that may be ended hard when they do not react.
export function runAttached(command, args, { signal, killAfterMs } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { shell: false, detached: true, stdio: ['ignore', 'inherit', 'inherit'], env: ENV, cwd: '/' });
    let timer;
    const send = (name) => {
      try {
        return child.pid !== undefined && process.kill(-child.pid, name);
      } catch {
        // already gone
        return false;
      }
    };
    const stop = () => {
      send('SIGINT');
      if (killAfterMs !== undefined) timer = setTimeout(() => send('SIGKILL'), killAfterMs);
    };
    const end = (result) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      resolve(result);
    };
    child.on('error', (error) => end({ code: null, missing: error.code === 'ENOENT' }));
    child.on('exit', async (code) => {
      const giveUp = Date.now() + GROUP_MS;
      while (signal?.aborted && send(0) && Date.now() < giveUp) await new Promise((next) => setTimeout(next, 100));
      end({ code, missing: false });
    });
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop);
  });
}

export function createContext(overrides = {}) {
  const root = overrides.root ?? '/var/lib/worldfoundry-update';
  return {
    root,
    requestDir: path.join(root, 'request'),
    workRoot: path.join(root, 'tailscale-work'),
    run: overrides.run ?? runCommand,
    fetch: overrides.fetch ?? globalThis.fetch,
    now: overrides.now ?? Date.now,
    sleep: overrides.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    log: overrides.log ?? (() => undefined),
    // for the setup in the terminal only
    tempParent: overrides.tempParent ?? '/run',
    attach: overrides.attach ?? runAttached,
    say: overrides.say ?? ((message) => process.stdout.write(`${message}\n`)),
    warn: overrides.warn ?? ((message) => process.stderr.write(`${message}\n`)),
    signal: overrides.signal ?? new AbortController().signal,
  };
}

const isPort = (value) => Number.isInteger(value) && value >= 1 && value <= 65535;

// Only known fields with known values; everything else is refused
export function validateRequest(raw) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const { schema, id, action, httpsPort, targetPort, ...rest } = raw;
  if (schema !== PROTOCOL || typeof id !== 'string' || !ID.test(id) || Object.keys(rest).length > 0) return null;
  if (!FUNNEL_PORTS.includes(httpsPort)) return null;
  if (action === 'funnel-on') return isPort(targetPort) ? { id, action, httpsPort, targetPort } : null;
  return action === 'funnel-off' && targetPort === undefined ? { id, action, httpsPort } : null;
}

// Frees the name of the request. Nothing is followed and nothing deleted recursively: a folder with content is only set
// aside in the same folder, where it can do no more than before. Whoever puts such folders there can fill the folder
// anyway; WorldFoundry clears them away with its next update.
async function removeEntry(ctx, file) {
  let failure;
  for (const remove of [unlink, rmdir]) {
    try {
      await remove(file);
      return;
    } catch (error) {
      if (error.code === 'ENOENT') return;
      failure = error;
    }
  }
  const aside = path.join(ctx.requestDir, `.unusable-${randomBytes(8).toString('hex')}`);
  try {
    await rename(file, aside);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw new Error(`${file} cannot be removed: ${error.message}`, { cause: error });
  }
  ctx.log(`${file} could not be removed (${failure.code}) and was set aside as ${aside}. It was not put there by WorldFoundry.`);
}

async function readRequest(handle) {
  const info = await handle.stat();
  if (!info.isFile() || info.size > MAX_REQUEST) return null;
  // the application may still write to it: never read more than the limit
  const buffer = Buffer.alloc(MAX_REQUEST);
  const { bytesRead } = await handle.read(buffer, 0, MAX_REQUEST, 0);
  return validateRequest(JSON.parse(buffer.subarray(0, bytesRead).toString('utf8')));
}

// Reads the request once and removes it. Returns undefined without a request, null for an unusable one. Throws when it
// cannot be removed: it would be carried out again and again.
export async function takeRequest(ctx) {
  const file = path.join(ctx.requestDir, REQUEST_NAME);
  let handle;
  try {
    // NONBLOCK: a named pipe in its place must not stop this script
    handle = await open(file, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0) | (fsc.O_NONBLOCK ?? 0));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    await removeEntry(ctx, file);
    return null;
  }
  try {
    const request = await readRequest(handle).catch(() => null);
    const [opened, current] = [await handle.stat(), await lstat(file).catch(() => null)];
    // the application took it back
    if (current === null) return undefined;
    // replaced by a newer request meanwhile: that one stays for the next round
    if (current.ino === opened.ino && current.dev === opened.dev) await removeEntry(ctx, file);
    return request;
  } finally {
    await handle.close();
  }
}

// Readable by root and the group of the application only: it can carry the address where the owner allows Funnel
export async function writeStatus(ctx, status) {
  const temp = path.join(ctx.workRoot, `.tailscale-status.${process.pid}.tmp`);
  await writeFile(temp, `${JSON.stringify({ schema: PROTOCOL, ...status, updatedAt: ctx.now() })}\n`, { mode: 0o600 });
  await chown(temp, process.getuid?.() ?? 0, (await stat(ctx.requestDir)).gid);
  await chmod(temp, 0o640);
  await rename(temp, path.join(ctx.root, STATUS_NAME));
}

export async function processRequest(ctx) {
  const request = await takeRequest(ctx);
  if (request === undefined) return false;
  if (request === null) {
    ctx.log('An invalid request was dropped.');
    return true;
  }
  const { id, action } = request;
  ctx.log(`Request ${id}: ${action}`);
  // systemd runs this script once at a time, so what lies there is left over from a run that was ended
  await rm(ctx.workRoot, { recursive: true, force: true });
  await mkdir(ctx.workRoot, { mode: 0o700 });
  try {
    await writeStatus(ctx, { id, state: 'running' });
    const args = action === 'funnel-on' ? ['funnel', '--bg', `--https=${request.httpsPort}`, `http://127.0.0.1:${request.targetPort}`] : ['funnel', `--https=${request.httpsPort}`, 'off'];
    const result = await ctx.run('tailscale', args, { timeoutMs: 30_000, until: LOGIN_URL });
    await writeStatus(ctx, { id, state: 'done', code: result.code, stdout: result.stdout.slice(-8000), stderr: result.stderr.slice(-8000) });
  } catch (error) {
    ctx.log(`Request ${id} failed: ${error.message}`);
    await writeStatus(ctx, { id, state: 'failed', error: 'INTERNAL', message: String(error.message).slice(0, 2000) });
  }
  return true;
}

// Handles requests until there is none left; returns the exit code. systemd starts the unit again as long as the request
// lies there (it has no start limit), so after an error it waits instead of filling the journal.
export async function serve(ctx) {
  try {
    while (await processRequest(ctx));
    return 0;
  } catch (error) {
    ctx.log(`Error: ${error.message}. The next try follows in ${RETRY_MS / 1000} seconds.`);
    await ctx.sleep(RETRY_MS);
    return 1;
  }
}

// Names from the network of somebody else reach the terminal of root: without control and formatting characters
const plain = (value) => (typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').slice(0, 200) : '');

// What the Tailscale service says about itself. `state` is its BackendState (NeedsLogin, Running, ...), 'missing' without
// the program and null without an answer.
async function readStatus(ctx) {
  const result = await ctx.run('tailscale', ['status', '--json', '--peers=false'], { timeoutMs: 8_000 });
  if (result.missing) return { state: 'missing' };
  let json;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    json = null;
  }
  if (typeof json?.BackendState !== 'string') return { state: null };
  const { Self: self, User: users, CurrentTailnet: tailnet, TailscaleIPs: addresses } = json;
  return {
    state: json.BackendState,
    // signed in at some time, even if that has expired
    hasKey: json.HaveNodeKey === true,
    // an address for signing in is open; every user of this machine can read it
    pending: plain(json.AuthURL) !== '',
    machine: plain(self?.DNSName).replace(/\.$/, '') || plain(self?.HostName),
    account: plain(users?.[self?.UserID]?.LoginName),
    tailnet: plain(tailnet?.Name),
    address: Array.isArray(addresses) ? addresses.find((entry) => isIP(entry) !== 0) : undefined,
  };
}

// NoState: it does not know yet whether it is signed in; Starting: signed in, but the names may still be missing.
// signal: ends the waiting; withdrawing an address goes on after Ctrl+C and passes none.
async function settledStatus(ctx, { attempts = 10, signal } = {}) {
  let status = await readStatus(ctx);
  for (let attempt = 1; attempt < attempts && [null, 'NoState', 'Starting'].includes(status.state); attempt++) {
    signal?.throwIfAborted();
    await ctx.sleep(1000);
    signal?.throwIfAborted();
    status = await readStatus(ctx);
  }
  return status;
}

const SIGNED_IN = ['Running', 'Starting', 'NeedsMachineAuth'];

// Whoever opened the address decided the network, so the owner sees which one it is
async function showOwner(ctx, status) {
  let { account } = status;
  if (account === '' && status.address !== undefined) {
    // older versions leave the account out of the status without peers
    const result = await ctx.run('tailscale', ['whois', '--json', status.address], { timeoutMs: 8_000 });
    try {
      account = plain(JSON.parse(result.stdout).UserProfile?.LoginName);
    } catch {
      // stays unknown
    }
  }
  const known = (text) => text || 'unknown (see: tailscale status)';
  ctx.say(`\n  Machine:  ${known(status.machine)}\n  Account:  ${known(account)}\n  Network:  ${known(status.tailnet)}\n\nNot yours? Run sudo tailscale logout, then start again.`);
}

async function downloadScript(ctx) {
  let text;
  try {
    // no redirects: the script comes from this address or not at all
    const response = await ctx.fetch(SCRIPT_URL, { redirect: 'error', signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(60_000)]) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    text = await response.text();
  } catch (error) {
    throw new Error(`The installation script could not be loaded from ${SCRIPT_URL} (${error.cause?.message ?? error.message}). Is this machine connected to the internet?`, { cause: error });
  }
  if (text.length > MAX_SCRIPT || !text.startsWith('#!/bin/sh')) throw new Error(`${SCRIPT_URL} did not answer with the installation script.`);
  return text;
}

async function install(ctx) {
  ctx.say(`Installing Tailscale with its official script ${SCRIPT_URL}. This can take a few minutes.\n`);
  const script = await downloadScript(ctx);
  // readable and writable by root only, and never the folder a request clears away
  const dir = await mkdtemp(path.join(ctx.tempParent, 'worldfoundry-tailscale-'));
  try {
    const file = path.join(dir, 'install.sh');
    await writeFile(file, script, { mode: 0o600 });
    ctx.signal.throwIfAborted();
    const { code } = await ctx.attach('sh', [file], { signal: ctx.signal });
    ctx.signal.throwIfAborted();
    if (code !== 0) throw new Error('Tailscale could not be installed; the reason stands above. If the system is installing updates right now, try again in a few minutes.');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function startService(ctx) {
  ctx.say('Starting the service of Tailscale.');
  const { code } = await ctx.attach('systemctl', ['enable', '--now', 'tailscaled'], { signal: ctx.signal, killAfterMs: END_MS });
  ctx.signal.throwIfAborted();
  const status = code === 0 ? await settledStatus(ctx, { attempts: 20, signal: ctx.signal }) : { state: null };
  ctx.signal.throwIfAborted();
  if (status.state === null) throw new Error('The service of Tailscale did not start. See: systemctl status tailscaled');
  return status;
}

const ALREADY = {
  Running: 'Tailscale is already connected on this machine. There is nothing left to do.',
  Starting: 'Tailscale is already signed in on this machine and is connecting. There is nothing left to do.',
  NeedsMachineAuth: 'Tailscale is already signed in, but this machine waits for approval: https://login.tailscale.com/admin/machines',
};

// Ends a sign-in nobody finished. The Tailscale service would go on waiting for it for days, and every user of this
// machine can read its address: a mod could then have the machine signed in somewhere else. `tailscale down` and
// `tailscale logout` leave it open; only a restart of the service forgets it, which without a node key asks for no new
// one. Returns whether the machine was signed in after all.
async function withdraw(ctx, hadKey) {
  // Stopped with a new node key: signed in and switched off since. With NeedsLogin a key says nothing.
  const signedIn = ({ state, hasKey, pending }) => SIGNED_IN.includes(state) || (!hadKey && hasKey === true && state === 'Stopped' && !pending);
  let status = await settledStatus(ctx);
  let restarted = false;
  // a machine that was signed in before is not cut off from its network
  if (!hadKey && !signedIn(status)) {
    ctx.say('\nWithdrawing the address for signing in ...');
    restarted = (await ctx.run('systemctl', ['restart', 'tailscaled'], { timeoutMs: 60_000 })).code === 0;
    status = await settledStatus(ctx);
  }
  if (signedIn(status)) {
    ctx.say('\nTailscale is signed in on this machine.');
    await showOwner(ctx, status);
    return true;
  }
  // Only these are sure. In any other state the service may still be fetching an address, although it names none yet; it
  // also does that by itself after a restart when it has a node key that is no longer valid.
  const closed = !status.pending && (status.state === 'Stopped' || (restarted && status.state === 'NeedsLogin' && !status.hasKey));
  if (!closed) {
    const problem = status.pending ? 'The address for signing in still works.' : 'It could not be made sure that no address for signing in works any more.';
    ctx.warn(`\n${problem} Whoever opens it can take this machine into a Tailscale network of their own. To end that: sudo systemctl stop tailscaled`);
  } else {
    ctx.say(restarted ? '\nThe address for signing in was withdrawn.' : '\nNo address for signing in is open.');
  }
  return false;
}

async function connect(ctx, progress) {
  let status = await readStatus(ctx);
  ctx.signal.throwIfAborted();
  if (status.state === 'missing') {
    await install(ctx);
    status = await readStatus(ctx);
    ctx.signal.throwIfAborted();
    if (status.state === 'missing') throw new Error('The installation ended, but the program "tailscale" was not found.');
  }
  if (status.state === null) status = await startService(ctx);
  else if (status.state === 'NoState' || status.state === 'Starting') status = await settledStatus(ctx, { signal: ctx.signal });
  ctx.signal.throwIfAborted();
  if (Object.hasOwn(ALREADY, status.state)) {
    ctx.say(ALREADY[status.state]);
    await showOwner(ctx, status);
    return;
  }
  ctx.say('\nConnecting this machine. If an address appears, open it in a browser on any device and sign in with your Tailscale account.\nThis command waits until you are done (Ctrl+C ends it).');
  progress.signingIn = true;
  progress.hadKey = status.hasKey === true;
  // without any option: it changes no setting
  const { code } = await ctx.attach('tailscale', ['up'], { signal: ctx.signal, killAfterMs: END_MS });
  ctx.signal.throwIfAborted();
  if (code !== 0) throw new Error('Tailscale did not connect; the reason stands above.');
  progress.signingIn = false;
  ctx.say('\nTailscale is connected on this machine.');
  await showOwner(ctx, await settledStatus(ctx));
  ctx.say('Otherwise continue in the web interface under System > Friends.');
}

const EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };

// The setup in the terminal; returns the exit code. ctx.signal ends it, with the name of the signal as its reason.
export async function setup(ctx) {
  const progress = { signingIn: false, hadKey: false };
  try {
    await connect(ctx, progress);
    return 0;
  } catch (error) {
    const signedIn = progress.signingIn && (await withdraw(ctx, progress.hadKey));
    if (ctx.signal.aborted) {
      ctx.warn(signedIn ? '\nStopped.' : `\nStopped before Tailscale was connected. To go on: ${COMMAND}`);
      return EXIT_CODES[ctx.signal.reason] ?? 130;
    }
    ctx.warn(`\nError: ${error.message}`);
    return 1;
  }
}

// Runs the setup and ends it cleanly on Ctrl+C or when the terminal is closed
export async function setupInTerminal(overrides = {}) {
  const controller = new AbortController();
  const stop = (name) => {
    if (!controller.signal.aborted) process.stderr.write('\nStopping ...\n');
    controller.abort(name);
  };
  // a closed terminal must not end this before it has cleaned up
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => undefined);
  for (const name of Object.keys(EXIT_CODES)) process.on(name, stop);
  try {
    return await setup(createContext({ ...overrides, signal: controller.signal }));
  } finally {
    for (const name of Object.keys(EXIT_CODES)) process.off(name, stop);
  }
}

async function main(args) {
  // the journal of the unit keeps what was done; addresses for allowing Funnel are not written there
  if (args.length === 0) return serve(createContext({ log: (message) => process.stdout.write(`${message}\n`) }));
  if (args.length > 1 || args[0] !== 'setup') {
    process.stderr.write(`Unknown arguments. The command is: ${COMMAND}\n`);
    return 2;
  }
  if (process.getuid?.() !== 0) {
    process.stderr.write(`Please run as root: ${COMMAND}\n`);
    return 1;
  }
  return setupInTerminal();
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
