import type { Server } from '../db/schema.js';
import type { Logger } from '../lib/logger.js';
import { msg } from '../messages.js';
import type { Instance } from './instance.js';
import { noLimits, type ResourceLimiter, type ResourceLimits } from './limits.js';
import type { InstanceOutput } from './output.js';
import type { ServerProcess } from './spawner.js';

function limitsOf(server: Server | null): ResourceLimits | null {
  if (server === null) return null;
  const limits = { memoryLimitMb: server.memoryLimitMb ?? null, cpuLimitPercent: server.cpuLimitPercent ?? null };
  return noLimits(limits) ? null : limits;
}

function limitParams(limits: ResourceLimits): { memory: string; cpu: string } {
  return {
    memory: limits.memoryLimitMb === null ? '-' : `${limits.memoryLimitMb} MB`,
    cpu: limits.cpuLimitPercent === null ? '-' : `${limits.cpuLimitPercent} %`,
  };
}

// Memory and CPU limits of the running servers
export class LimitControl {
  constructor(
    private readonly limiter: ResourceLimiter,
    private readonly output: InstanceOutput,
    private readonly logger: Logger,
  ) {}

  // A failure here never stops the start: the server then runs without limits, and the console says so.
  async apply(instance: Instance, child: ServerProcess): Promise<void> {
    const limits = limitsOf(instance.server);
    if (limits === null || child.pid === undefined) return;
    try {
      const applied = await this.limiter.apply(instance.serverId, child.pid, limits);
      this.output.pushSystem(instance, applied ? msg('LIMITS_APPLIED', limitParams(limits)) : msg('LIMITS_UNAVAILABLE'));
    } catch (error) {
      this.logger.warn({ err: error, serverId: instance.serverId }, 'Resource limits could not be applied');
      this.output.pushSystem(instance, msg('LIMITS_FAILED'));
    }
  }

  // new limits for a running server; false when they could not take effect
  async change(instance: Instance, limits: ResourceLimits): Promise<boolean> {
    if (instance.server !== null) instance.server = { ...instance.server, ...limits };
    try {
      if (await this.limiter.update(instance.serverId, limits)) return true;
      // the server started without limits: its process joins a group now
      const pid = instance.child?.pid;
      return pid !== undefined && !noLimits(limits) && (await this.limiter.apply(instance.serverId, pid, limits));
    } catch (error) {
      this.logger.warn({ err: error, serverId: instance.serverId }, 'Resource limits could not be changed');
      return false;
    }
  }

  // the process has ended
  release(serverId: string): void {
    void this.limiter.release(serverId).catch(() => undefined);
  }

  status(): ReturnType<ResourceLimiter['status']> {
    return this.limiter.status();
  }
}
