import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CgroupLimiter, cpuMax, memoryMax, type ResourceLimiter, type ResourceLimits, type ResourceLimitsStatus } from '../src/process/limits.js';
import { ServerEnv, waitFor } from './server-env.js';

const SERVICE = 'system.slice/worldfoundry.service';
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

// a cgroup v2 tree made of plain files: enough to see what the limiter writes where
async function fakeTree(options: { controllers?: string; own?: string } = {}): Promise<{ root: string; base: string; selfFile: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wf-cgroup-'));
  dirs.push(dir);
  const root = path.join(dir, 'cgroup');
  const base = path.join(root, SERVICE);
  await mkdir(base, { recursive: true });
  await writeFile(path.join(root, 'cgroup.controllers'), 'cpuset cpu io memory pids\n');
  await writeFile(path.join(base, 'cgroup.controllers'), options.controllers ?? 'cpu memory pids\n');
  await writeFile(path.join(base, 'cgroup.procs'), '4242\n');
  await writeFile(path.join(base, 'cgroup.subtree_control'), '');
  const selfFile = path.join(dir, 'self-cgroup');
  await writeFile(selfFile, `0::/${options.own ?? SERVICE}\n`);
  return { root, base, selfFile };
}

describe('limit values', () => {
  it('writes memory in bytes and CPU as quota per 100 ms period', () => {
    expect(memoryMax({ memoryLimitMb: 4096, cpuLimitPercent: null })).toBe(String(4096 * 1024 * 1024));
    expect(memoryMax({ memoryLimitMb: null, cpuLimitPercent: 50 })).toBe('max');
    expect(cpuMax({ memoryLimitMb: null, cpuLimitPercent: 150 })).toBe('150000 100000');
    expect(cpuMax({ memoryLimitMb: null, cpuLimitPercent: null })).toBe('max 100000');
  });
});

describe('cgroup limiter', () => {
  it('is unavailable outside Linux', async () => {
    expect(await new CgroupLimiter({ platform: 'win32' }).status()).toEqual({ available: false, reason: 'platform' });
  });

  it('is unavailable without cgroup v2', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'wf-cgroup-'));
    dirs.push(dir);
    const limiter = new CgroupLimiter({ platform: 'linux', cgroupRoot: path.join(dir, 'none'), selfCgroupFile: path.join(dir, 'missing') });
    expect(await limiter.status()).toEqual({ available: false, reason: 'no-cgroup-v2' });
  });

  it('never splits the root group', async () => {
    const tree = await fakeTree({ own: '' });
    const limiter = new CgroupLimiter({ platform: 'linux', cgroupRoot: tree.root, selfCgroupFile: tree.selfFile });
    expect(await limiter.status()).toEqual({ available: false, reason: 'not-delegated' });
  });

  it('is unavailable when the group is not delegated', async () => {
    if (process.getuid?.() === 0) return; // root may write anyway
    const tree = await fakeTree();
    await chmod(path.join(tree.base, 'cgroup.subtree_control'), 0o444);
    const limiter = new CgroupLimiter({ platform: 'linux', cgroupRoot: tree.root, selfCgroupFile: tree.selfFile });
    expect(await limiter.status()).toEqual({ available: false, reason: 'not-delegated' });
  });

  it('is unavailable when memory or cpu is not handed down', async () => {
    const tree = await fakeTree({ controllers: 'pids\n' });
    const limiter = new CgroupLimiter({ platform: 'linux', cgroupRoot: tree.root, selfCgroupFile: tree.selfFile });
    expect(await limiter.status()).toEqual({ available: false, reason: 'controllers-missing' });
  });

  it('moves itself into "app", enables the controllers and puts a server into its own group', async () => {
    const tree = await fakeTree();
    const limiter = new CgroupLimiter({ platform: 'linux', cgroupRoot: tree.root, selfCgroupFile: tree.selfFile });
    expect(await limiter.status()).toEqual({ available: true, reason: null });
    expect(await readFile(path.join(tree.base, 'app', 'cgroup.procs'), 'utf8')).toBe('4242');
    expect(await readFile(path.join(tree.base, 'cgroup.subtree_control'), 'utf8')).toBe('+memory +cpu');

    expect(await limiter.apply('srv-1', 777, { memoryLimitMb: 2048, cpuLimitPercent: 200 })).toBe(true);
    const group = path.join(tree.base, 'server-srv-1');
    expect(await readFile(path.join(group, 'memory.max'), 'utf8')).toBe(String(2048 * 1024 * 1024));
    expect(await readFile(path.join(group, 'memory.swap.max'), 'utf8')).toBe('0');
    expect(await readFile(path.join(group, 'cpu.max'), 'utf8')).toBe('200000 100000');
    expect(await readFile(path.join(group, 'cgroup.procs'), 'utf8')).toBe('777');

    expect(await limiter.update('srv-1', { memoryLimitMb: null, cpuLimitPercent: 50 })).toBe(true);
    expect(await readFile(path.join(group, 'memory.max'), 'utf8')).toBe('max');
    expect(await readFile(path.join(group, 'cpu.max'), 'utf8')).toBe('50000 100000');
    // no group yet: nothing to change
    expect(await limiter.update('srv-2', { memoryLimitMb: 1024, cpuLimitPercent: null })).toBe(false);
  });

  it('finds its service group again after a restart inside "app"', async () => {
    const tree = await fakeTree({ own: `${SERVICE}/app` });
    await mkdir(path.join(tree.base, 'app'));
    const limiter = new CgroupLimiter({ platform: 'linux', cgroupRoot: tree.root, selfCgroupFile: tree.selfFile });
    expect((await limiter.status()).available).toBe(true);
    await limiter.apply('srv-1', 1, { memoryLimitMb: 512, cpuLimitPercent: null });
    expect(await readFile(path.join(tree.base, 'server-srv-1', 'cgroup.procs'), 'utf8')).toBe('1');
  });
});

class RecordingLimiter implements ResourceLimiter {
  available = true;
  applied: Array<{ serverId: string; pid: number; limits: ResourceLimits }> = [];
  updated: Array<{ serverId: string; limits: ResourceLimits }> = [];
  released: string[] = [];
  groups = new Set<string>();

  async status(): Promise<ResourceLimitsStatus> {
    return this.available ? { available: true, reason: null } : { available: false, reason: 'not-delegated' };
  }
  async apply(serverId: string, pid: number, limits: ResourceLimits): Promise<boolean> {
    if (!this.available) return false;
    this.applied.push({ serverId, pid, limits });
    this.groups.add(serverId);
    return true;
  }
  async update(serverId: string, limits: ResourceLimits): Promise<boolean> {
    if (!this.groups.has(serverId)) return false;
    this.updated.push({ serverId, limits });
    return true;
  }
  async release(serverId: string): Promise<void> {
    this.groups.delete(serverId);
    this.released.push(serverId);
  }
}

describe('limits of a server', () => {
  let env: ServerEnv | null = null;
  afterEach(async () => {
    await env?.close();
    env = null;
  });

  const lines = (id: string): string[] => env?.services.manager.history(id).map((line) => line.text) ?? [];

  it('puts a started server with limits into its group, changes them while it runs and releases it after the stop', async () => {
    const limiter = new RecordingLimiter();
    env = await ServerEnv.create({ limiter });
    const server = await env.addServer({ memoryLimitMb: 4096, cpuLimitPercent: 200, maxRamMb: 2048 });
    expect((await env.call('POST', `/api/servers/${server.id}/start`)).status).toBe(200);
    await env.waitState(server.id, 'online');
    expect(limiter.applied).toEqual([{ serverId: server.id, pid: expect.any(Number), limits: { memoryLimitMb: 4096, cpuLimitPercent: 200 } }]);
    expect(lines(server.id)).toContain('Resource limits: memory 4096 MB, CPU 200 %.');

    const res = await env.call('PATCH', `/api/servers/${server.id}`, { cpuLimitPercent: 100 });
    expect(res.status).toBe(200);
    expect(limiter.updated).toEqual([{ serverId: server.id, limits: { memoryLimitMb: 4096, cpuLimitPercent: 100 } }]);

    expect((await env.call('POST', `/api/servers/${server.id}/stop`)).status).toBeLessThan(300);
    await env.waitState(server.id, 'offline');
    await waitFor(() => limiter.released.includes(server.id) || undefined);
  });

  it('starts without limits when they are not available, and says so', async () => {
    const limiter = new RecordingLimiter();
    limiter.available = false;
    env = await ServerEnv.create({ limiter });
    const server = await env.addServer({ memoryLimitMb: 4096 });
    expect((await env.call('POST', `/api/servers/${server.id}/start`)).status).toBe(200);
    await env.waitState(server.id, 'online');
    expect(lines(server.id).some((line) => line.includes('not available on this computer'))).toBe(true);
    expect(limiter.applied).toEqual([]);
  });

  it('leaves a server without limits alone', async () => {
    const limiter = new RecordingLimiter();
    env = await ServerEnv.create({ limiter });
    const server = await env.addServer();
    expect((await env.call('POST', `/api/servers/${server.id}/start`)).status).toBe(200);
    await env.waitState(server.id, 'online');
    expect(limiter.applied).toEqual([]);
  });

  it('refuses a memory limit below the Java heap of a Minecraft server', async () => {
    env = await ServerEnv.create({ limiter: new RecordingLimiter() });
    const server = await env.addServer({ maxRamMb: 4096 });
    const res = await env.call<{ error: { code: string } }>('PATCH', `/api/servers/${server.id}`, { memoryLimitMb: 2048 });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('MEMORY_LIMIT_BELOW_HEAP');
    expect((await env.call('PATCH', `/api/servers/${server.id}`, { memoryLimitMb: 5120, cpuLimitPercent: 150 })).status).toBe(200);
    expect(await env.row(server.id)).toMatchObject({ memoryLimitMb: 5120, cpuLimitPercent: 150 });
    expect((await env.call('PATCH', `/api/servers/${server.id}`, { memoryLimitMb: null })).status).toBe(200);
    expect((await env.row(server.id))?.memoryLimitMb).toBeNull();
  });

  it('reports in the system info whether limits are available', async () => {
    env = await ServerEnv.create({ limiter: new RecordingLimiter() });
    const res = await env.call<{ resourceLimits: ResourceLimitsStatus }>('GET', '/api/system');
    expect(res.body.resourceLimits).toEqual({ available: true, reason: null });
  });
});
