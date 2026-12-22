import type { EventBus } from '../events/bus.js';
import type { Instance } from './instance.js';
import type { ProcessMetrics } from './metrics.js';

// Which processes the sampler measures, and where its results go

export function activePids(instances: Iterable<Instance>): number[] {
  const pids: number[] = [];
  for (const instance of instances) {
    if (instance.active && instance.status.pid !== null) pids.push(instance.status.pid);
  }
  return pids;
}

export function winePrefixes(instances: Iterable<Instance>): Map<string, number> {
  const prefixes = new Map<string, number>();
  for (const instance of instances) {
    if (instance.active && instance.status.pid !== null && instance.winePrefix !== null) prefixes.set(instance.winePrefix, instance.status.pid);
  }
  return prefixes;
}

export function applyMetrics(instances: ReadonlyMap<string, Instance>, bus: EventBus, metrics: Map<number, ProcessMetrics>): void {
  for (const [serverId, instance] of instances) {
    const pid = instance.status.pid;
    const sample = pid === null ? undefined : metrics.get(pid);
    if (!instance.active || sample === undefined) continue;
    instance.status = { ...instance.status, cpuPercent: sample.cpuPercent, rssBytes: sample.rssBytes };
    bus.emit({ type: 'server.metrics', serverId, cpuPercent: sample.cpuPercent, rssBytes: sample.rssBytes });
  }
}
