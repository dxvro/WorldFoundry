#!/usr/bin/env node
// WorldFoundry - privileged Tailscale helper for Linux (Node built-ins only, a single file).
//
// Runs as root (worldfoundry-tailscale.service, triggered by worldfoundry-tailscale.path). The application runs without
// rights and can only ASK for one of three fixed things:
//
//   setup       install Tailscale with the official script of tailscale.com if it is missing, start its service and
//               connect this machine (the answer carries the address where the owner signs in)
//   funnel-on   forward one Funnel port to the web interface on 127.0.0.1
//   funnel-off  take such a forwarding back
//
//   <update-root>/request/tailscale.json    writable by the application, hence also by everything that runs as its user
//   <update-root>/tailscale-status.json     written by this script only; readable by the application's group
//   <update-root>/tailscale-work/           root only, made anew for every request
//
// Nothing is ever moved out of request/: a folder from there would still belong to the application's user, who could
// change it while root works in it. The request is read and removed in place.
//
// WorldFoundry deliberately does NOT become the "operator" of Tailscale: an operator may change every setting, also
// switch on Tailscale SSH, and a harmful mod runs as the same user as WorldFoundry. Nothing from a request reaches a
// command except two checked port numbers.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants as fsc } from 'node:fs';
import { chmod, chown, lstat, mkdir, mkdtemp, open, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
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
const ID = /^[0-9a-f-]{36}$/;
// where the owner signs in or allows Funnel; complete once something follows it
export const LOGIN_URL = /https:\/\/login\.tailscale\.com\/[A-Za-z0-9\-._~/?#&=%]+(?=\s)/;
// a fixed environment: nothing is taken over from whoever started this
const ENV = { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', HOME: '/root', LANG: 'C', DEBIAN_FRONTEND: 'noninteractive' };

// `error` names the step for the web interface, the message the reason
export class SetupError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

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
  };
}

const isPort = (value) => Number.isInteger(value) && value >= 1 && value <= 65535;

// Only known fields with known values; everything else is refused
export function validateRequest(raw) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const { schema, id, action, httpsPort, targetPort, ...rest } = raw;
  if (schema !== PROTOCOL || typeof id !== 'string' || !ID.test(id) || Object.keys(rest).length > 0) return null;
  if (action === 'setup') return httpsPort === undefined && targetPort === undefined ? { id, action } : null;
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

// Readable by root and the group of the application only: it can carry the address for signing in
export async function writeStatus(ctx, status) {
  const temp = path.join(ctx.workRoot, `.tailscale-status.${process.pid}.tmp`);
  await writeFile(temp, `${JSON.stringify({ schema: PROTOCOL, ...status, updatedAt: ctx.now() })}\n`, { mode: 0o600 });
  await chown(temp, process.getuid?.() ?? 0, (await stat(ctx.requestDir)).gid);
  await chmod(temp, 0o640);
  await rename(temp, path.join(ctx.root, STATUS_NAME));
}

const tail = (result) => (result.stderr.trim() === '' ? result.stdout : result.stderr).trim().split(/\r?\n/).slice(-6).join('\n').slice(-1500);

async function daemonAnswers(ctx) {
  const result = await ctx.run('tailscale', ['status', '--json', '--peers=false'], { timeoutMs: 8_000 });
  if (result.missing) return 'missing';
  try {
    return typeof JSON.parse(result.stdout).BackendState === 'string' ? 'yes' : 'no';
  } catch {
    return 'no';
  }
}

async function downloadScript(ctx) {
  let text;
  try {
    // no redirects: the script comes from this address or not at all
    const response = await ctx.fetch(SCRIPT_URL, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    text = await response.text();
  } catch (error) {
    throw new SetupError('DOWNLOAD', `${SCRIPT_URL}: ${error.cause?.message ?? error.message}`);
  }
  if (text.length > MAX_SCRIPT || !text.startsWith('#!/bin/sh')) throw new SetupError('DOWNLOAD', `${SCRIPT_URL} did not answer with the installation script.`);
  return text;
}

async function install(ctx) {
  const script = await downloadScript(ctx);
  const dir = await mkdtemp(path.join(ctx.workRoot, 'tailscale-install-'));
  try {
    const file = path.join(dir, 'install.sh');
    await writeFile(file, script, { mode: 0o600 });
    const result = await ctx.run('sh', [file], { timeoutMs: 15 * 60_000 });
    ctx.log(`install.sh ended with ${result.code}`);
    if (result.code !== 0) throw new SetupError('INSTALL', tail(result));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function setup(ctx, step) {
  let daemon = await daemonAnswers(ctx);
  if (daemon === 'missing') {
    await step('install');
    await install(ctx);
    daemon = await daemonAnswers(ctx);
  }
  if (daemon !== 'yes') {
    await step('start');
    const result = await ctx.run('systemctl', ['enable', '--now', 'tailscaled'], { timeoutMs: 60_000 });
    for (let attempt = 0; attempt < 20 && daemon !== 'yes'; attempt++) {
      if (attempt > 0) await ctx.sleep(1000);
      daemon = await daemonAnswers(ctx);
    }
    if (daemon !== 'yes') throw new SetupError('START', tail(result));
  }
  await step('connect');
  // without any option: it changes no setting, and it ends as soon as it names the address for signing in
  const result = await ctx.run('tailscale', ['up'], { timeoutMs: 60_000, until: LOGIN_URL });
  if (result.code !== 0 && !LOGIN_URL.test(`${result.stdout}\n${result.stderr}`)) throw new SetupError('CONNECT', tail(result));
  return result;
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
  const step = (name) => writeStatus(ctx, { id, state: 'running', step: name });
  try {
    await step('start');
    const result =
      action === 'setup'
        ? await setup(ctx, step)
        : await ctx.run('tailscale', action === 'funnel-on' ? ['funnel', '--bg', `--https=${request.httpsPort}`, `http://127.0.0.1:${request.targetPort}`] : ['funnel', `--https=${request.httpsPort}`, 'off'], { timeoutMs: 30_000, until: LOGIN_URL });
    await writeStatus(ctx, { id, state: 'done', code: result.code, stdout: result.stdout.slice(-8000), stderr: result.stderr.slice(-8000) });
  } catch (error) {
    ctx.log(`Request ${id} failed: ${error.message}`);
    await writeStatus(ctx, { id, state: 'failed', error: error instanceof SetupError ? error.code : 'INTERNAL', message: String(error.message).slice(0, 2000) });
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

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // the journal of the unit keeps what was done; addresses for signing in are not written there
  process.exitCode = await serve(createContext({ log: (message) => process.stdout.write(`${message}\n`) }));
}
