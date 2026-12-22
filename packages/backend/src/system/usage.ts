import os from 'node:os';
import type { UsageResponse, UsagePoint, ServerUsagePoint } from '../contract.js';
import { diskUsage } from '../lib/disk.js';
import { HOST_ID, type UsageHistory } from './usage-history.js';

// The data folder counts as almost full below 5 % or below 5 GB free, whichever is less; it counts as fine again with
// a fifth more than that, so a disk at the edge does not report again and again
const GB = 1024 ** 3;
export function diskLowLevel(totalBytes: number): number {
  return Math.min(totalBytes * 0.05, 5 * GB);
}

export type { UsageResponse, UsagePoint, ServerUsagePoint };

// How busy the machine and each server are: sampled every few seconds and kept for a while, so the usage page shows a
// history right away. CPU of the host comes from the times of all cores (the same on Windows and Linux); the servers'
// CPU and memory are the numbers the process manager measures anyway.
export const DEFAULT_INTERVAL_MS = 5_000;
export const DEFAULT_KEEP = 120;

// a disk that answers later than this (a sleeping drive, a network folder that is gone) is not waited for
const DISK_WAIT_MS = 2_000;
// and its last values count as unknown after this
const DISK_STALE_MS = 60_000;

export interface CpuTimes {
  idle: number;
  total: number;
}

export interface UsageSources {
  cpuTimes: () => CpuTimes;
  totalMemory: () => number;
  freeMemory: () => number;
  loadAverage: () => number[];
  uptimeSeconds: () => number;
  disk: () => Promise<{ totalBytes: number; freeBytes: number } | null>;
  // CPU (percent of the whole machine) and memory of every running server
  servers: () => Array<{ serverId: string; cpuPercent: number | null; rssBytes: number | null; players?: number | null }>;
  ownMemory: () => number;
  now: () => number;
}

export function systemCpuTimes(): CpuTimes {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const { user, nice, sys, idle: free, irq } = cpu.times;
    idle += free;
    total += user + nice + sys + free + irq;
  }
  return { idle, total };
}

export const defaultSources = (dataDir: string, servers: UsageSources['servers']): UsageSources => ({
  cpuTimes: systemCpuTimes,
  totalMemory: () => os.totalmem(),
  freeMemory: () => os.freemem(),
  loadAverage: () => os.loadavg(),
  uptimeSeconds: () => os.uptime(),
  disk: () => diskUsage(dataDir),
  servers,
  ownMemory: () => process.memoryUsage().rss,
  now: () => Date.now(),
});

// busy share of the CPU time between two readings, 0 to 100
export function cpuBetween(before: CpuTimes, after: CpuTimes): number | null {
  const total = after.total - before.total;
  if (total <= 0) return null;
  const busy = total - (after.idle - before.idle);
  return Math.min(100, Math.max(0, Math.round((busy / total) * 1000) / 10));
}

class Ring<T> {
  private readonly items: T[] = [];
  constructor(private readonly size: number) {}
  push(item: T): void {
    this.items.push(item);
    if (this.items.length > this.size) this.items.shift();
  }
  all(): T[] {
    return [...this.items];
  }
}

export class UsageMonitor {
  private readonly host: Ring<UsagePoint>;
  private readonly perServer = new Map<string, Ring<ServerUsagePoint>>();
  private last: CpuTimes | null = null;
  private disk: { totalBytes: number; freeBytes: number } | null = null;
  private diskReadSince: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  private diskLow = false;
  private sampling: Promise<void> | null = null;

  constructor(
    private readonly sources: UsageSources,
    private readonly intervalMs = DEFAULT_INTERVAL_MS,
    private readonly keep = DEFAULT_KEEP,
    // stores a reading per minute for the long history; without one only the last minutes are kept
    private readonly history: UsageHistory | null = null,
    // called once when the free space of the data folder falls below the warning level
    private readonly onDiskLow: ((disk: { freeBytes: number; totalBytes: number }) => void) | null = null,
  ) {
    this.host = new Ring(keep);
  }

  start(): void {
    if (this.timer !== null) return;
    this.last = this.sources.cpuTimes();
    void this.sample();
    this.timer = setInterval(() => void this.sample(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  // writes the minute that is still open (when WorldFoundry stops)
  async flush(): Promise<void> {
    await this.history?.flush(true);
  }

  sample(): Promise<void> {
    // skip overlapping ticks when a slow disk check takes longer than the interval
    if (this.sampling !== null) return this.sampling;
    this.sampling = this.runSample().finally(() => {
      this.sampling = null;
    });
    return this.sampling;
  }

  private async runSample(): Promise<void> {
    const at = this.sources.now();
    const times = this.sources.cpuTimes();
    const cpuPercent = this.last === null ? null : cpuBetween(this.last, times);
    this.last = times;
    const total = this.sources.totalMemory();
    const memoryUsedBytes = Math.max(0, total - this.sources.freeMemory());
    this.host.push({ at, cpuPercent, memoryUsedBytes });
    this.history?.add(at, HOST_ID, { cpuPercent, memoryBytes: memoryUsedBytes });
    const running = new Set<string>();
    for (const server of this.sources.servers()) {
      if (server.cpuPercent === null && server.rssBytes === null) continue;
      running.add(server.serverId);
      let ring = this.perServer.get(server.serverId);
      if (ring === undefined) {
        ring = new Ring(this.keep);
        this.perServer.set(server.serverId, ring);
      }
      ring.push({ at, cpuPercent: server.cpuPercent, rssBytes: server.rssBytes });
      this.history?.add(at, server.serverId, { cpuPercent: server.cpuPercent, memoryBytes: server.rssBytes, players: server.players ?? null });
    }
    void this.history?.flush();
    // a stopped server keeps its last history until it has aged out of the window
    for (const [serverId, ring] of this.perServer) {
      const points = ring.all();
      if (!running.has(serverId) && (points.at(-1)?.at ?? 0) < at - this.intervalMs * this.keep) this.perServer.delete(serverId);
    }
    await this.readDisk();
  }

  // One reading at a time, and never longer than a part of the interval: a disk that hangs must not stop the samples of
  // CPU and memory. A late answer still counts when it comes.
  private async readDisk(): Promise<void> {
    if (this.diskReadSince !== null) {
      if (this.sources.now() - this.diskReadSince > DISK_STALE_MS) this.disk = null;
      return;
    }
    this.diskReadSince = this.sources.now();
    const done = this.sources
      .disk()
      .catch(() => null)
      .then((disk) => this.takeDisk(disk))
      .finally(() => {
        this.diskReadSince = null;
      });
    let timer: NodeJS.Timeout | undefined;
    const wait = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.min(DISK_WAIT_MS, this.intervalMs / 2));
      timer.unref();
    });
    await Promise.race([done, wait]);
    clearTimeout(timer);
  }

  private takeDisk(disk: { totalBytes: number; freeBytes: number } | null): void {
    this.disk = disk;
    if (this.disk !== null && this.disk.totalBytes > 0) {
      // at the time of the answer: the minute of the question may be written already
      this.history?.add(this.sources.now(), HOST_ID, { cpuPercent: null, memoryBytes: null, disk: this.disk });
      const level = diskLowLevel(this.disk.totalBytes);
      if (!this.diskLow && this.disk.freeBytes < level) {
        this.diskLow = true;
        this.onDiskLow?.(this.disk);
      } else if (this.diskLow && this.disk.freeBytes > level * 1.2) {
        this.diskLow = false;
      }
    }
  }

  snapshot(): UsageResponse {
    return {
      intervalMs: this.intervalMs,
      host: {
        cpuCount: os.cpus().length,
        cpuModel: os.cpus()[0]?.model.trim() ?? null,
        loadAverage: process.platform === 'win32' ? null : this.sources.loadAverage().map((value) => Math.round(value * 100) / 100),
        uptimeSeconds: Math.round(this.sources.uptimeSeconds()),
        totalMemoryBytes: this.sources.totalMemory(),
        disk: this.disk,
        appMemoryBytes: this.sources.ownMemory(),
      },
      samples: this.host.all(),
      servers: [...this.perServer].map(([serverId, ring]) => ({ serverId, samples: ring.all() })),
    };
  }
}
