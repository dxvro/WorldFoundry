import { mkdir, readFile, rmdir, writeFile, access } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';

// Per-server memory and CPU limits through cgroup v2 (Linux). The systemd unit delegates its cgroup to WorldFoundry
// (Delegate=), so it may make child groups: WorldFoundry itself moves into "app", each running server gets
// "server-<id>" with memory.max and cpu.max. Without delegation (Windows, macOS, a plain shell, an unprivileged
// container) the limits are reported as unavailable and servers run without them.

export interface ResourceLimits {
  memoryLimitMb: number | null;
  cpuLimitPercent: number | null;
}

export type LimitsUnavailableReason = 'platform' | 'no-cgroup-v2' | 'not-delegated' | 'controllers-missing';

export interface ResourceLimitsStatus {
  available: boolean;
  reason: LimitsUnavailableReason | null;
}

export interface ResourceLimiter {
  status(): Promise<ResourceLimitsStatus>;
  // puts the process into the server's group and sets the limits; false when limits are not available
  apply(serverId: string, pid: number, limits: ResourceLimits): Promise<boolean>;
  // changes the limits of a running server's group, if it has one
  update(serverId: string, limits: ResourceLimits): Promise<boolean>;
  // removes the group once the server has exited (only an empty group can be removed)
  release(serverId: string): Promise<void>;
}

export const CPU_PERIOD_US = 100_000;
const CONTROLLERS = ['memory', 'cpu'] as const;
const GROUP_PREFIX = 'server-';
const SELF_GROUP = 'app';

export function memoryMax(limits: ResourceLimits): string {
  return limits.memoryLimitMb === null ? 'max' : String(limits.memoryLimitMb * 1024 * 1024);
}

export function cpuMax(limits: ResourceLimits): string {
  return limits.cpuLimitPercent === null ? `max ${CPU_PERIOD_US}` : `${Math.round((limits.cpuLimitPercent / 100) * CPU_PERIOD_US)} ${CPU_PERIOD_US}`;
}

export const noLimits = (limits: ResourceLimits): boolean => limits.memoryLimitMb === null && limits.cpuLimitPercent === null;

const safeGroup = (serverId: string): string => `${GROUP_PREFIX}${serverId.replace(/[^A-Za-z0-9_-]/g, '_')}`;

export interface CgroupLimiterOptions {
  platform?: NodeJS.Platform;
  // mount point of the cgroup v2 hierarchy
  cgroupRoot?: string;
  // file that names the cgroup of this process ("0::/system.slice/worldfoundry.service")
  selfCgroupFile?: string;
}

export class CgroupLimiter implements ResourceLimiter {
  private readonly platform: NodeJS.Platform;
  private readonly root: string;
  private readonly selfFile: string;
  private ready: Promise<{ base: string | null; status: ResourceLimitsStatus }> | null = null;

  constructor(options: CgroupLimiterOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.root = options.cgroupRoot ?? '/sys/fs/cgroup';
    this.selfFile = options.selfCgroupFile ?? '/proc/self/cgroup';
  }

  async status(): Promise<ResourceLimitsStatus> {
    return (await this.prepare()).status;
  }

  async apply(serverId: string, pid: number, limits: ResourceLimits): Promise<boolean> {
    const { base } = await this.prepare();
    if (base === null) return false;
    const group = path.join(base, safeGroup(serverId));
    await mkdir(group, { recursive: true });
    await this.write(group, limits);
    await writeFile(path.join(group, 'cgroup.procs'), String(pid));
    return true;
  }

  async update(serverId: string, limits: ResourceLimits): Promise<boolean> {
    const { base } = await this.prepare();
    if (base === null) return false;
    const group = path.join(base, safeGroup(serverId));
    try {
      await access(group);
    } catch {
      return false;
    }
    await this.write(group, limits);
    return true;
  }

  async release(serverId: string): Promise<void> {
    const { base } = await this.prepare();
    if (base === null) return;
    await rmdir(path.join(base, safeGroup(serverId))).catch(() => undefined);
  }

  private async write(group: string, limits: ResourceLimits): Promise<void> {
    await writeFile(path.join(group, 'memory.max'), memoryMax(limits));
    // without swap limit a capped server would swap instead of being held at its limit
    await writeFile(path.join(group, 'memory.swap.max'), limits.memoryLimitMb === null ? 'max' : '0').catch(() => undefined);
    await writeFile(path.join(group, 'cpu.max'), cpuMax(limits));
  }

  private prepare(): Promise<{ base: string | null; status: ResourceLimitsStatus }> {
    this.ready ??= this.setUp().catch(() => ({ base: null, status: { available: false, reason: 'not-delegated' as const } }));
    return this.ready;
  }

  private async setUp(): Promise<{ base: string | null; status: ResourceLimitsStatus }> {
    const unavailable = (reason: LimitsUnavailableReason) => ({ base: null, status: { available: false, reason } });
    if (this.platform !== 'linux') return unavailable('platform');
    let own: string | undefined;
    try {
      // cgroup v2 has the single line "0::<path>"
      own = (await readFile(this.selfFile, 'utf8')).split('\n').find((line) => line.startsWith('0::'))?.slice(3).trim();
      await access(path.join(this.root, 'cgroup.controllers'));
    } catch {
      return unavailable('no-cgroup-v2');
    }
    if (own === undefined || own === '') return unavailable('no-cgroup-v2');
    // the root group (a container, a plain session) is never ours to split
    if (own === '/') return unavailable('not-delegated');
    // after a restart of the app in the same service, it already sits in "app"
    const base = path.join(this.root, path.basename(own) === SELF_GROUP ? path.dirname(own) : own);
    try {
      await access(path.join(base, 'cgroup.procs'), fsConstants.W_OK);
      await access(path.join(base, 'cgroup.subtree_control'), fsConstants.W_OK);
    } catch {
      return unavailable('not-delegated');
    }
    const available = (await readFile(path.join(base, 'cgroup.controllers'), 'utf8')).split(/\s+/);
    if (!CONTROLLERS.every((name) => available.includes(name))) return unavailable('controllers-missing');

    // cgroup v2 allows controllers for child groups only when the group itself holds no processes
    const self = path.join(base, SELF_GROUP);
    await mkdir(self, { recursive: true });
    const pids = (await readFile(path.join(base, 'cgroup.procs'), 'utf8')).split('\n').filter((line) => line.trim() !== '');
    for (const pid of pids) await writeFile(path.join(self, 'cgroup.procs'), pid).catch(() => undefined);
    await writeFile(path.join(base, 'cgroup.subtree_control'), CONTROLLERS.map((name) => `+${name}`).join(' '));
    return { base, status: { available: true, reason: null } };
  }
}

// For tests and platforms without limits.
export class NoLimiter implements ResourceLimiter {
  async status(): Promise<ResourceLimitsStatus> {
    return { available: false, reason: 'platform' };
  }
  async apply(): Promise<boolean> {
    return false;
  }
  async update(): Promise<boolean> {
    return false;
  }
  async release(): Promise<void> {}
}
