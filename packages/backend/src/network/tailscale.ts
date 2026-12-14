import { spawn } from 'node:child_process';
import { isIPv4 } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { IncomingHttpHeaders } from 'node:http';
import { coerce, lt } from 'semver';
import { z } from 'zod';
import type { ActivityLog } from '../activity/log.js';
import type { TailscaleState } from '../contract.js';
import { AppError } from '../http/errors.js';
import { isWildcardHost, urlFor } from '../lib/network.js';
import type { KeyedLock } from '../lib/keyed-lock.js';
import { silentLogger, type Logger } from '../lib/logger.js';
import { childEnv } from '../process/child-env.js';
import type { SettingsStore } from '../settings/store.js';
import { HelperError, type HelperRequest, type TailscaleHelper } from './tailscale-helper.js';

// Tailscale connects friends in two ways: the owner shares this machine with their Tailscale account (nothing to switch
// here, only its name and addresses matter), or a public link (Tailscale Funnel) makes the web interface reachable for
// everyone over HTTPS. WorldFoundry reads the state with the `tailscale` program. Changes go to the privileged helper of
// the installation (tailscale-helper.ts), unless the owner gave the account of WorldFoundry the right to make them.

export const KEY_PUBLIC_LINK = 'tailscale.publicLink';
// the ports Funnel offers
export const FUNNEL_PORTS = [443, 8443, 10000] as const;
// the first checked release whose proxy marks requests from the internet (FUNNEL_HEADER)
export const MIN_FUNNEL_VERSION = '1.74.0';
// set by the Tailscale service itself on every request that came through Funnel; it removes one a visitor sends
export const FUNNEL_HEADER = 'tailscale-funnel-request';

const STATUS_TIMEOUT_MS = 8_000;
const CHANGE_TIMEOUT_MS = 30_000;
// downloading and installing with the package manager, also on a slow machine
const SETUP_TIMEOUT_MS = 20 * 60_000;
const OUTPUT_MAX = 4 * 1024 * 1024;
const DEFAULT_CHECK_MS = 60_000;
// the page where the owner allows Funnel, complete once something follows it
const APPROVAL_URL = /(https:\/\/login\.tailscale\.com\/[A-Za-z0-9\-._~/?#&=%]+)\s/;

export interface TailscaleResult {
  // null: no exit code (stopped after a timeout or after `until` matched)
  code: number | null;
  stdout: string;
  stderr: string;
  // the program was not found
  missing: boolean;
}

// until: end the program as soon as its output matches (it waits for an approval in the browser otherwise)
export type TailscaleRunner = (args: readonly string[], options: { timeoutMs: number; until?: RegExp }) => Promise<TailscaleResult>;

// TAILSCALE_PATH, or tailscale from PATH and then the place the installer of the system puts it
export function tailscaleCandidates(configured: string | undefined, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (configured !== undefined) return [configured];
  if (platform === 'win32') return ['tailscale', path.win32.join(env['ProgramFiles'] ?? 'C:\\Program Files', 'Tailscale', 'tailscale.exe')];
  if (platform === 'darwin') return ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];
  return ['tailscale'];
}

function runOnce(binary: string, args: readonly string[], options: { timeoutMs: number; until?: RegExp }): Promise<TailscaleResult> {
  return new Promise((resolve) => {
    const child = spawn(binary, [...args], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv() });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs);
    const check = (): void => {
      if (stdout.length + stderr.length > OUTPUT_MAX || options.until?.test(stdout) === true || options.until?.test(stderr) === true) child.kill('SIGKILL');
    };
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      check();
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
      check();
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr === '' ? error.message : stderr, missing: error.code === 'ENOENT' });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, missing: false });
    });
  });
}

export function realTailscale(candidates: readonly string[]): TailscaleRunner {
  return async (args, options) => {
    let result: TailscaleResult = { code: null, stdout: '', stderr: '', missing: true };
    for (const binary of candidates) {
      result = await runOnce(binary, args, options);
      if (!result.missing) return result;
    }
    return result;
  };
}

const StatusSchema = z.object({
  Version: z.string().optional(),
  BackendState: z.string(),
  TailscaleIPs: z.array(z.string()).nullish(),
  Self: z.object({ DNSName: z.string().nullish() }).nullish(),
});
const ServeLayerSchema = z.object({
  TCP: z.record(z.string(), z.unknown()).nullish(),
  Web: z.record(z.string(), z.object({ Handlers: z.record(z.string(), z.object({ Proxy: z.string().optional() })).nullish() })).nullish(),
  AllowFunnel: z.record(z.string(), z.boolean()).nullish(),
});
const ServeSchema = ServeLayerSchema.extend({ Foreground: z.record(z.string(), ServeLayerSchema).nullish() });
type ServeConfig = z.infer<typeof ServeSchema>;

const StoredSchema = z.object({
  // false: switched off, but Tailscale could not be told yet; the next check tries again
  on: z.boolean(),
  host: z.string(),
  httpsPort: z.number().int(),
  target: z.string(),
});
type StoredLink = z.infer<typeof StoredSchema>;

interface Status {
  status: TailscaleState['status'];
  version: string | null;
  dnsName: string | null;
  addresses: string[];
}

const STATES: Readonly<Record<string, TailscaleState['status']>> = { NeedsLogin: 'signed-out', NeedsMachineAuth: 'needs-approval', Stopped: 'off', Running: 'running' };

export interface TailscaleOptions {
  settings: SettingsStore;
  run: TailscaleRunner;
  lock: KeyedLock;
  // where the web interface listens
  listening: () => { host: string; port: number };
  // what protects the owner's login right now; both are needed for a public link
  login: () => { enabled: boolean; password: boolean; twoStep: boolean };
  // reads that protection again: the reset command changes it from another process
  refreshLogin?: () => Promise<void>;
  activity?: ActivityLog;
  logger?: Logger;
  // null: this installation cannot change the system
  helper?: TailscaleHelper | null;
  platform?: NodeJS.Platform;
  username?: () => string;
  // how often the state is checked; 0: never (tests call check())
  checkMs?: number;
}

const ACCESS_DENIED = /access denied/i;
const loopback = (address: string | undefined): boolean => address !== undefined && (address === '::1' || /^(::ffff:)?127\./.test(address));
const publicUrl = (link: StoredLink): string => `https://${link.host}${link.httpsPort === 443 ? '' : `:${link.httpsPort}`}`;
const lastLines = (result: TailscaleResult): string => {
  const text = (result.stderr.trim() === '' ? result.stdout : result.stderr).trim();
  return text.split(/\r?\n/).filter((line) => line.trim() !== '').slice(-3).join(' ').slice(0, 400);
};

export class TailscaleService {
  private current: Status = { status: 'missing', version: null, dnsName: null, addresses: [] };
  private stored: StoredLink | null = null;
  private loaded = false;
  private reading: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private setupState: Omit<TailscaleState['setup'], 'available'> = { step: null, loginUrl: null, error: null };
  private readonly logger: Logger;
  private readonly platform: NodeJS.Platform;

  constructor(private readonly options: TailscaleOptions) {
    this.logger = options.logger ?? silentLogger;
    this.platform = options.platform ?? process.platform;
  }

  // Reads what was switched on in the last run; must be done before requests are answered
  async load(): Promise<void> {
    if (this.loaded) return;
    try {
      const parsed = StoredSchema.safeParse(await this.options.settings.getJson<unknown>(KEY_PUBLIC_LINK));
      this.stored = parsed.success ? parsed.data : null;
      this.loaded = true;
    } catch (error) {
      // an unreadable database must not keep WorldFoundry from starting; the link stays closed until a later check
      this.logger.warn({ err: error }, 'The setting of the public link could not be read');
    }
  }

  start(): void {
    const every = this.options.checkMs ?? DEFAULT_CHECK_MS;
    if (every === 0 || this.timer !== null) return;
    const check = (): void => void this.check().catch((error: unknown) => this.logger.warn({ err: error }, 'Checking Tailscale failed'));
    this.timer = setInterval(check, every);
    this.timer.unref();
    check();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  private missingForLink(): TailscaleState['publicLink']['missing'] {
    const login = this.options.login();
    return [...(login.password ? [] : (['password'] as const)), ...(login.twoStep ? [] : (['two-step'] as const))];
  }

  // Whether visitors from the internet are let in right now. It looks at the login on every call: without the password
  // or two-step login the link is dead at once, also before Tailscale was told.
  get linkOpen(): boolean {
    return this.stored !== null && this.stored.on && this.missingForLink().length === 0;
  }

  // names of this machine in the tailnet, which the host check accepts
  hostNames(): string[] {
    const names = [this.current.dnsName, this.stored?.host ?? null].filter((name): name is string => name !== null);
    return [...new Set(names.flatMap((name) => [name, name.split('.')[0] ?? name]))];
  }

  async refreshLogin(): Promise<void> {
    await this.options.refreshLogin?.();
  }

  // Whether a visitor from the internet who asks for this name is let in. Visitors can send any name, so ALLOWED_HOSTS
  // counts only for a forwarding the owner made without WorldFoundry, never while a link of WorldFoundry is closed but
  // Tailscale may still forward it.
  letsVisitorIn(hostname: string, allowedHosts: readonly string[]): boolean {
    if (this.linkOpen) return hostname === this.stored?.host;
    return this.loaded && this.stored === null && allowedHosts.includes(hostname);
  }

  // Tailscale's proxy on this machine passes the address of the visitor on; nobody else is believed
  trustsProxy(address: string): boolean {
    return this.linkOpen && loopback(address);
  }

  // A request from the internet. The Host header proves nothing here (visitors choose it), so Tailscale's mark decides.
  isPublicRequest(request: { headers: IncomingHttpHeaders; socket: { remoteAddress?: string | undefined } }): boolean {
    return request.headers[FUNNEL_HEADER] !== undefined && loopback(request.socket.remoteAddress);
  }

  private async readStatus(): Promise<void> {
    this.reading ??= (async () => {
      try {
        const result = await this.options.run(['status', '--json', '--peers=false'], { timeoutMs: STATUS_TIMEOUT_MS });
        this.current = this.parseStatus(result);
      } finally {
        this.reading = null;
      }
    })();
    return this.reading;
  }

  private parseStatus(result: TailscaleResult): Status {
    if (result.missing) return { status: 'missing', version: null, dnsName: null, addresses: [] };
    let json: unknown;
    try {
      json = JSON.parse(result.stdout);
    } catch {
      json = null;
    }
    const parsed = StatusSchema.safeParse(json);
    // the name stays known while the service restarts
    if (!parsed.success) return { ...this.current, status: 'stopped', addresses: [] };
    const { BackendState, Self, TailscaleIPs, Version } = parsed.data;
    const dnsName = (Self?.DNSName ?? '').replace(/\.$/, '').toLowerCase();
    return {
      status: STATES[BackendState] ?? 'starting',
      version: coerce(Version ?? '')?.version ?? null,
      dnsName: dnsName === '' ? null : dnsName,
      addresses: TailscaleIPs ?? [],
    };
  }

  // null: could not be read
  private async readServe(): Promise<ServeConfig | null> {
    const result = await this.options.run(['funnel', 'status', '--json'], { timeoutMs: STATUS_TIMEOUT_MS });
    if (result.code !== 0) return null;
    try {
      return ServeSchema.parse(JSON.parse(result.stdout) ?? {});
    } catch {
      return null;
    }
  }

  private portUsed(serve: ServeConfig, port: number): boolean {
    return [serve, ...Object.values(serve.Foreground ?? {})].some((layer) => layer.TCP?.[String(port)] !== undefined || Object.keys(layer.Web ?? {}).some((key) => key.endsWith(`:${port}`)));
  }

  // what Tailscale forwards for this link: to its target, to something else, or nothing
  private forwards(serve: ServeConfig, link: StoredLink): 'link' | 'other' | 'nothing' {
    const key = `${link.host}:${link.httpsPort}`;
    const handlers = serve.Web?.[key]?.Handlers ?? {};
    if (Object.keys(handlers).length === 0) return this.portUsed(serve, link.httpsPort) ? 'other' : 'nothing';
    return Object.keys(handlers).length === 1 && handlers['/']?.Proxy === link.target ? 'link' : 'other';
  }

  private isFunnelOn(serve: ServeConfig, link: StoredLink): boolean {
    return this.forwards(serve, link) === 'link' && serve.AllowFunnel?.[`${link.host}:${link.httpsPort}`] === true;
  }

  private async save(link: StoredLink | null): Promise<void> {
    // closing applies at once, opening only once it is stored
    if (link === null || !link.on) this.stored = link;
    await this.options.settings.set(KEY_PUBLIC_LINK, link === null ? null : JSON.stringify(link));
    this.stored = link;
  }

  // The address Tailscale forwards to; null when WorldFoundry does not listen on this machine's own address
  private target(): string | null {
    const { host, port } = this.options.listening();
    return isWildcardHost(host) || host === '127.0.0.1' || host === 'localhost' ? `http://127.0.0.1:${port}` : null;
  }

  private get operatorUser(): string | null {
    if (this.platform === 'win32' || this.platform === 'darwin') return null;
    try {
      const name = this.options.username?.() ?? os.userInfo().username;
      return name === 'root' ? null : name;
    } catch {
      return null;
    }
  }

  private failure(result: TailscaleResult): AppError {
    const detail = lastLines(result);
    if (ACCESS_DENIED.test(`${result.stderr}\n${result.stdout}`)) {
      const user = this.operatorUser;
      const command = user === null ? null : `sudo tailscale set --operator=${user}`;
      return new AppError(409, 'TAILSCALE_OPERATOR', `WorldFoundry may not change Tailscale yet.${command === null ? '' : ` Allow it once on this machine with: ${command}`}`, undefined, command === null ? {} : { command });
    }
    return new AppError(502, 'TAILSCALE_FAILED', `Tailscale did not do what was asked${detail === '' ? '.' : `: ${detail}`}`, undefined, { detail });
  }

  async state(approvalUrl: string | null = null): Promise<TailscaleState> {
    await this.readStatus();
    const { host, port } = this.options.listening();
    const { status, version, dnsName, addresses } = this.current;
    const reachable = status !== 'running' ? [] : isWildcardHost(host) ? addresses.filter((address) => isIPv4(address)) : addresses.filter((address) => address === host);
    return {
      status,
      version,
      dnsName,
      urls: reachable.length === 0 ? [] : [...(dnsName === null ? [] : [urlFor(dnsName, port)]), ...reachable.map((address) => urlFor(address, port))],
      operatorUser: this.operatorUser,
      port,
      // the address for signing in is of no use any more once that happened
      setup: { available: this.helper !== null, ...this.setupState, loginUrl: status === 'signed-out' ? this.setupState.loginUrl : null },
      publicLink: {
        on: this.linkOpen,
        url: this.linkOpen && this.stored !== null ? publicUrl(this.stored) : null,
        missing: this.missingForLink(),
        approvalUrl,
      },
    };
  }

  private get helper(): TailscaleHelper | null {
    return this.options.helper ?? null;
  }

  // Installs Tailscale if it is missing, starts it and connects this machine. That takes minutes, so it goes on after the
  // answer; state() tells how far it is and where the owner signs in.
  async setup(): Promise<TailscaleState> {
    const { helper } = this;
    if (helper === null) throw new AppError(409, 'TAILSCALE_SETUP_UNAVAILABLE', 'This installation cannot set up Tailscale by itself. Follow the steps by hand.');
    await this.refreshLogin();
    // without a login everybody in the home network could connect this machine to a Tailscale network of their own
    if (!this.options.login().enabled) throw new AppError(409, 'TAILSCALE_SETUP_NEEDS_LOGIN', 'Set a password for WorldFoundry first.');
    if (this.setupState.step === null) {
      this.setupState = { step: 'start', loginUrl: null, error: null };
      void this.runSetup(helper);
    }
    return this.state();
  }

  private async runSetup(helper: TailscaleHelper): Promise<void> {
    try {
      const result = await this.options.lock.run('tailscale', () =>
        helper.run({ action: 'setup' }, { timeoutMs: SETUP_TIMEOUT_MS, onStep: (step) => (this.setupState = { ...this.setupState, step }) }),
      );
      const loginUrl = APPROVAL_URL.exec(`${result.stdout}\n${result.stderr}\n`)?.[1] ?? null;
      this.setupState = { step: null, loginUrl, error: null };
      this.logger.info({ signIn: loginUrl !== null }, 'Tailscale was set up');
      await this.options.activity?.record({ actorKind: 'system', action: 'tailscale.setup' });
    } catch (error) {
      const code = error instanceof HelperError ? error.code : 'INTERNAL';
      const detail = (error instanceof Error ? error.message : String(error)).slice(0, 2000);
      // the activity log failing does not undo what was set up
      if (this.setupState.step !== null) this.setupState = { step: null, loginUrl: null, error: { code, detail } };
      this.logger.warn({ code, detail }, 'Setting up Tailscale failed');
    }
  }

  // A change of the forwarding: with the right of this account where the owner gave it, otherwise through the helper
  private async change(args: readonly string[], request: HelperRequest): Promise<TailscaleResult> {
    const result = await this.options.run(args, { timeoutMs: CHANGE_TIMEOUT_MS, until: APPROVAL_URL });
    if (this.helper === null || !ACCESS_DENIED.test(`${result.stderr}\n${result.stdout}`)) return result;
    try {
      return { ...(await this.helper.run(request, { timeoutMs: 2 * CHANGE_TIMEOUT_MS })), missing: false };
    } catch (error) {
      return { code: null, stdout: '', stderr: error instanceof Error ? error.message : String(error), missing: false };
    }
  }

  async setPublicLink(enabled: boolean): Promise<TailscaleState> {
    const approvalUrl = await this.options.lock.run('tailscale', async () => {
      await this.load();
      // without its setting nobody knows whether a link is open
      if (!this.loaded) throw new AppError(503, 'DATABASE_UNAVAILABLE', 'The database is not reachable.');
      if (enabled) return this.openLink();
      await this.closeLink();
      return null;
    });
    return this.state(approvalUrl);
  }

  // Returns the page where the owner has to allow Funnel first, or null when the link is open
  private async openLink(): Promise<string | null> {
    await this.refreshLogin();
    if (this.missingForLink().length > 0) {
      throw new AppError(409, 'PUBLIC_LINK_NEEDS_LOGIN', 'A public link needs your own password and two-step login. Set up both first.');
    }
    await this.readStatus();
    const { status, version, dnsName } = this.current;
    if (status !== 'running' || dnsName === null) throw new AppError(409, 'TAILSCALE_NOT_RUNNING', 'Tailscale is not connected on this machine.');
    if (version === null || lt(version, MIN_FUNNEL_VERSION)) {
      throw new AppError(409, 'TAILSCALE_OUTDATED', `A public link needs Tailscale ${MIN_FUNNEL_VERSION} or newer.`, undefined, { minimum: MIN_FUNNEL_VERSION });
    }
    const target = this.target();
    if (target === null) {
      throw new AppError(409, 'PUBLIC_LINK_ADDRESS', 'WorldFoundry listens on one network address only. Let it listen on all addresses first (System > Network & access).');
    }
    const serve = await this.readServe();
    if (serve === null) throw this.failure({ code: null, stdout: '', stderr: 'the current settings could not be read', missing: false });
    // a port the owner uses for something else stays untouched; one that still carries this link is used again
    const previous = this.stored?.httpsPort;
    const ports = [...FUNNEL_PORTS].sort((a, b) => Number(b === previous) - Number(a === previous));
    const link = ports.map((httpsPort): StoredLink => ({ on: true, host: dnsName, httpsPort, target })).find(
      (entry) => !this.portUsed(serve, entry.httpsPort) || (this.stored?.httpsPort === entry.httpsPort && this.stored.host === dnsName && this.isFunnelOn(serve, this.stored)),
    );
    if (link === undefined) {
      throw new AppError(409, 'PUBLIC_LINK_PORTS_TAKEN', `Tailscale already uses the ports ${FUNNEL_PORTS.join(', ')} of this machine for something else.`, undefined, { ports: FUNNEL_PORTS.join(', ') });
    }
    const result = await this.forward(link);
    const after = await this.readServe();
    if (after !== null && this.isFunnelOn(after, link)) {
      await this.save(link);
      this.logger.info({ url: publicUrl(link) }, 'The public link was switched on');
      return null;
    }
    const approval = APPROVAL_URL.exec(`${result.stdout}\n${result.stderr}\n`)?.[1];
    if (approval !== undefined) return approval;
    throw this.failure(result);
  }

  private forward(link: StoredLink): Promise<TailscaleResult> {
    const targetPort = Number(new URL(link.target).port || 80);
    return this.change(['funnel', '--bg', `--https=${link.httpsPort}`, link.target], { action: 'funnel-on', httpsPort: link.httpsPort, targetPort });
  }

  // From here on WorldFoundry refuses visitors from the internet, whatever Tailscale answers
  private async closeLink(): Promise<void> {
    if (this.stored === null) return;
    const link = { ...this.stored, on: false };
    await this.save(link);
    const failed = await this.withdraw(link);
    if (failed !== null) throw this.failure(failed);
    await this.save(null);
    this.logger.info({}, 'The public link was switched off');
  }

  // Takes the forwarding back, only if it is still the public one WorldFoundry made (the owner may have turned it into a
  // private `tailscale serve`); returns why it did not work, or null
  private async withdraw(link: StoredLink): Promise<TailscaleResult | null> {
    const serve = await this.readServe();
    if (serve === null) return { code: null, stdout: '', stderr: 'Tailscale does not answer', missing: false };
    if (!this.isFunnelOn(serve, link)) return null;
    const result = await this.change(['funnel', `--https=${link.httpsPort}`, 'off'], { action: 'funnel-off', httpsPort: link.httpsPort });
    const after = await this.readServe();
    return after !== null && !this.isFunnelOn(after, link) ? null : result;
  }

  // Runs at start and then every minute: keeps the name current and the public link in step with the login, the port of
  // the web interface and changes made outside of WorldFoundry.
  async check(): Promise<void> {
    await this.refreshLogin();
    await this.readStatus();
    await this.options.lock.run('tailscale', async () => {
      await this.load();
      const link = this.stored;
      if (link === null) return;
      const target = this.target();
      const { status, dnsName } = this.current;
      if (!link.on || this.missingForLink().length > 0 || (status === 'running' && (target === null || dnsName !== link.host))) {
        if (link.on) {
          await this.save({ ...link, on: false });
          await this.reportClosed();
        }
        if ((await this.withdraw(link)) === null) await this.save(null);
        return;
      }
      if (status !== 'running' || target === null) return;
      const serve = await this.readServe();
      if (serve === null) return;
      if (!this.isFunnelOn(serve, link)) {
        // taken back or changed with the tailscale program itself
        await this.save(null);
        await this.reportClosed();
        return;
      }
      if (link.target === target) return;
      // the port of the web interface was changed
      const moved = { ...link, target };
      await this.forward(moved);
      const after = await this.readServe();
      if (after !== null && this.isFunnelOn(after, moved)) await this.save(moved);
    });
  }

  private async reportClosed(): Promise<void> {
    this.logger.warn({}, 'The public link is off: the login, the network settings or Tailscale changed');
    await this.options.activity?.record({ actorKind: 'system', action: 'public-link.closed' });
  }
}
