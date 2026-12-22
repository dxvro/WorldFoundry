import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, readdir, realpath, rm, stat, symlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Server } from '../db/schema.js';
import { msg, type Msg } from '../messages.js';
import type { SettingsStore } from '../settings/store.js';
import type { SandboxStatus, SandboxUnavailableReason } from '../contract.js';
import type { GameAdapter, LaunchPlan } from '../games/types.js';
import { childEnv } from './child-env.js';
import { SANDBOX_LAUNCHER } from './sandbox-launcher.js';

// Isolation of the game servers (Linux, Landlock). All servers run as the same system user as WorldFoundry, so without
// it a harmful mod could read the database, the secret key, the backups and the other servers. With it, a server
// sees the files of the operating system, its own folder and the programs it needs, and nothing else.

export interface CommandLine {
  command: string;
  args: string[];
  env?: Record<string, string>;
}
export type CommandWrap = (command: CommandLine) => CommandLine;
export interface PreparedSandbox {
  wrap: CommandWrap;
  // shown in the console: the sandbox is wanted but cannot be used here
  note: Msg | null;
}

export const SandboxSchema = z.object({ enabled: z.boolean() }).strict();

const OPEN: PreparedSandbox = { wrap: (command) => command, note: null };
const PERL = '/usr/bin/perl';
// 'true' or 'false'; missing: nobody has decided, which means off
export const SANDBOX_SETTING = 'sandbox.enabled';
// With the first version of Landlock (Linux 5.13 to 5.18), moving a file to another folder always fails; games do that.
const MIN_ABI = 2;
const PROBE_RETRY_MS = 60_000;

// Files of the operating system a program needs. What WorldFoundry keeps in one of them (its configuration in
// /etc/worldfoundry) is taken out, see allowed().
const SYSTEM: readonly string[] = [
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib32',
  '/lib64',
  '/libx32',
  '/etc',
  '/nix/store',
  '/proc',
  '/sys',
  '/dev',
  // name resolution
  '/run/systemd/resolve',
  '/run/resolvconf',
  '/run/NetworkManager',
  '/run/nscd',
];
const DEVICES: readonly string[] = ['/dev/null', '/dev/zero', '/dev/full', '/dev/random', '/dev/urandom', '/dev/tty', '/dev/shm'];

// In the server folder: HOME and the temporary folder of an isolated server
export const SANDBOX_DIR = '.sandbox';

export interface SandboxOptions {
  platform?: NodeJS.Platform;
  settings: SettingsStore;
  // what no server may see, also when it lies inside an allowed folder: data, servers, backups, configuration
  forbidden: readonly string[];
  steamDir: string;
  protonRoot: string;
  // readable folders of the operating system; default: SYSTEM
  system?: readonly string[];
  probe?: () => Promise<{ abi: number } | { reason: SandboxUnavailableReason }>;
  now?: () => number;
  // the folder of the Wine socket; default: wineSocketDir
  wineSocket?: (prefix: string) => Promise<string | null>;
  // makes the folder for Steam's crash dumps; default: steamDumpDir
  steamDumps?: () => Promise<unknown>;
}

const inside = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

const resolved = (file: string): Promise<string | null> => realpath(file).catch(() => null);

// `root` as it is when nothing forbidden lies in it; otherwise its entries without the forbidden ones. Landlock only
// knows what is allowed: a folder cannot be allowed except for one entry.
async function allowed(root: string, forbidden: readonly string[]): Promise<string[]> {
  const real = await resolved(root);
  if (real === null) return [];
  if (!forbidden.some((entry) => inside(real, entry))) return [real];
  if (forbidden.includes(real)) return [];
  const out: string[] = [];
  for (const name of await readdir(real).catch(() => [])) {
    const entry = path.join(real, name);
    const target = await resolved(entry);
    // a link may lead to something forbidden, or to a folder around it ("/" or this folder itself): such a folder is
    // only opened up from its own place
    if (target === null || forbidden.some((item) => inside(item, target) || (target !== entry && inside(target, item)))) continue;
    out.push(...(await allowed(entry, forbidden)));
  }
  return out;
}

// Makes the folders of `target` below `root`. A server can write there, so a link it left in the place of a folder is
// removed and not followed: WorldFoundry itself would leave the server folder through it.
export async function ownFolder(root: string, target: string): Promise<void> {
  let current = root;
  for (const part of path.relative(root, target).split(path.sep)) {
    current = path.join(current, part);
    const info = await lstat(current).catch(() => null);
    if (info !== null && !info.isDirectory()) await rm(current, { force: true });
    await mkdir(current, { recursive: true });
  }
}

// Wine keeps the socket of a prefix in /tmp/.wine-<user>/server-<device>-<inode of the prefix>, and no variable moves it.
// Only this folder is allowed, not /tmp: the sockets of other programs and of other Wine servers lie there as well.
export async function wineSocketDir(prefix: string, tmp = '/tmp'): Promise<string | null> {
  const uid = process.getuid?.() ?? 0;
  const info = await stat(prefix, { bigint: true });
  const base = path.join(tmp, `.wine-${uid}`);
  const dir = path.join(base, `server-${info.dev.toString(16)}-${info.ino.toString(16)}`);
  for (const folder of [base, dir]) {
    await mkdir(folder, { mode: 0o700 }).catch(() => undefined);
    const made = await lstat(folder).catch(() => null);
    // /tmp belongs to everyone; Wine refuses a folder of someone else with a message of its own
    if (made?.isDirectory() !== true || made.uid !== uid) return null;
  }
  return dir;
}

// Steam's crash handler ends the game when it finds no folder for its dumps: the first of /tmp/dumps, /tmp/dumps01 to
// /tmp/dumps09 with exactly the mode 1770. An isolated server cannot make one, and no variable moves them. It is enough
// that the folder is there; no server is allowed into it, as the dumps of all servers would lie there together.
export async function steamDumpDir(tmp = '/tmp'): Promise<string | null> {
  const uid = process.getuid?.() ?? 0;
  for (const name of ['dumps', ...Array.from({ length: 9 }, (_, index) => `dumps0${index + 1}`)]) {
    const dir = path.join(tmp, name);
    await mkdir(dir).catch(() => undefined);
    const made = await lstat(dir).catch(() => null);
    // someone else's: Steam takes the next one
    if (made?.isDirectory() !== true || made.uid !== uid) continue;
    // not through mkdir, where the umask takes bits away
    if ((made.mode & 0o7777) !== 0o1770) await chmod(dir, 0o1770);
    return dir;
  }
  return null;
}

export async function probeLandlock(): Promise<{ abi: number } | { reason: SandboxUnavailableReason }> {
  if (process.platform !== 'linux' || (process.arch !== 'x64' && process.arch !== 'arm64')) return { reason: 'platform' };
  if (!(await stat(PERL).catch(() => null))?.isFile()) return { reason: 'perl-missing' };
  return new Promise((resolve) => {
    execFile(PERL, ['-e', SANDBOX_LAUNCHER, '--', '--probe'], { timeout: 10_000, env: childEnv() }, (error, stdout) => {
      const abi = Number(stdout.trim());
      resolve(error === null && Number.isInteger(abi) && abi >= MIN_ABI ? { abi } : { reason: 'kernel' });
    });
  });
}

export class SandboxService {
  private readonly platform: NodeJS.Platform;
  private probed: { at: number; result: Promise<{ abi: number } | { reason: SandboxUnavailableReason }> } | null = null;

  constructor(private readonly options: SandboxOptions) {
    this.platform = options.platform ?? process.platform;
  }

  private probe(): Promise<{ abi: number } | { reason: SandboxUnavailableReason }> {
    const now = this.options.now?.() ?? Date.now();
    // asked again after a while: Perl may be installed meanwhile
    if (this.probed === null || now - this.probed.at > PROBE_RETRY_MS) {
      const result = this.platform === 'linux' ? (this.options.probe ?? probeLandlock)() : Promise.resolve({ reason: 'platform' as const });
      this.probed = { at: now, result };
    }
    return this.probed.result;
  }

  async status(): Promise<SandboxStatus> {
    const [enabled, result] = [(await this.options.settings.get(SANDBOX_SETTING)) === 'true', await this.probe()];
    // without signal scoping (Linux before 6.12) a server can still end other processes of the same user
    return 'abi' in result ? { enabled, available: true, reason: null, signals: result.abi >= 6 } : { enabled, available: false, reason: result.reason, signals: false };
  }

  async setEnabled(enabled: boolean): Promise<SandboxStatus> {
    await this.options.settings.set(SANDBOX_SETTING, enabled ? 'true' : 'false');
    return this.status();
  }

  // For new-installation.ts: switches it on where it is possible. A check that failed is made once more, because it also
  // fails when the computer is just too busy.
  async enableIfAvailable(): Promise<SandboxStatus> {
    let status = await this.status();
    if (status.reason === 'kernel') {
      this.probed = null;
      status = await this.status();
    }
    return status.available ? this.setEnabled(true) : status;
  }

  // Called for every start, so a change of the setting applies to the next one
  async prepare(server: Pick<Server, 'sandbox'>, adapter: Pick<GameAdapter, 'sandbox'>, dir: string, plan: Pick<LaunchPlan, 'command' | 'javaPath' | 'winePrefix'>): Promise<PreparedSandbox> {
    const status = await this.status();
    if (!(server.sandbox ?? status.enabled)) return OPEN;
    if (!status.available) return { ...OPEN, note: msg('SANDBOX_UNAVAILABLE') };
    const wine = plan.winePrefix !== undefined;
    const own = path.join(dir, SANDBOX_DIR);
    const [home, tmp] = [path.join(own, 'home'), path.join(own, 'tmp')];
    for (const folder of [home, tmp]) await ownFolder(dir, folder);
    let socket: string | null = null;
    if (plan.winePrefix !== undefined) {
      await ownFolder(dir, plan.winePrefix);
      socket = await (this.options.wineSocket ?? wineSocketDir)(plan.winePrefix);
    }
    if (adapter.sandbox?.steam === true) await (this.options.steamDumps ?? steamDumpDir)();
    if (adapter.sandbox?.steam === true && !wine) await this.linkSteamClient(home);

    const forbidden = await this.forbiddenPaths();
    const read = new Set<string>();
    for (const root of this.options.system ?? SYSTEM) for (const entry of await allowed(root, forbidden)) if (!forbidden.some((item) => inside(item, entry))) read.add(entry);
    for (const root of await this.programs(adapter, plan, wine)) for (const entry of await allowed(root, forbidden)) read.add(entry);
    const write = [dir, ...DEVICES, ...(socket === null ? [] : [socket])];
    const rules = [...[...read].flatMap((entry) => ['--ro', entry]), ...write.flatMap((entry) => ['--rw', entry])];

    const extra: Record<string, string> = { HOME: home, TMPDIR: tmp };
    // Java takes both from the system, not from the variables
    const java = [`-Djava.io.tmpdir=${tmp}`, `-Duser.home=${home}`];
    if (adapter.sandbox?.javaEnv === true) extra['JAVA_TOOL_OPTIONS'] = java.map((option) => `"${option}"`).join(' ');
    return {
      note: null,
      wrap: ({ command, args, env }) => ({
        command: PERL,
        args: [
          '-e',
          SANDBOX_LAUNCHER,
          '--',
          ...rules,
          ...Object.entries({ ...extra, ...env }).flatMap(([name, value]) => ['--env', `${name}=${value}`]),
          '--',
          command,
          ...(plan.javaPath !== null && command === plan.javaPath ? java : []),
          ...args,
        ],
      }),
    };
  }

  // programs outside the server folder, which may lie in the (forbidden) data folder
  private async programs(adapter: Pick<GameAdapter, 'sandbox'>, plan: Pick<LaunchPlan, 'javaPath'>, wine: boolean): Promise<string[]> {
    const java = plan.javaPath === null ? null : ((await resolved(plan.javaPath)) ?? plan.javaPath);
    return [
      // <root>/bin/java: the libraries lie beside bin
      ...(java === null ? [] : [path.basename(path.dirname(java)) === 'bin' ? path.dirname(path.dirname(java)) : path.dirname(java)]),
      ...(adapter.sandbox?.steam === true ? ['linux32', 'linux64'].map((name) => path.join(this.options.steamDir, name)) : []),
      ...(wine ? [this.options.protonRoot] : []),
    ];
  }

  private async forbiddenPaths(): Promise<string[]> {
    const out = new Set<string>();
    for (const entry of this.options.forbidden) {
      out.add(path.resolve(entry));
      const real = await resolved(entry);
      if (real !== null) out.add(real);
    }
    return [...out];
  }

  // Where the Steam library of a game looks for its client; the folder is made anew, as the server can write here
  private async linkSteamClient(home: string): Promise<void> {
    const steam = path.join(home, '.steam');
    await rm(steam, { recursive: true, force: true });
    for (const bits of ['32', '64']) {
      const client = path.join(this.options.steamDir, `linux${bits}`, 'steamclient.so');
      if ((await stat(client).catch(() => null)) === null) continue;
      const sdk = path.join(steam, `sdk${bits}`);
      await mkdir(sdk, { recursive: true });
      await symlink(client, path.join(sdk, 'steamclient.so'));
    }
  }
}
