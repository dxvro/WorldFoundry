import type { Server } from '../db/schema.js';
import type { EventBus } from '../events/bus.js';
import { errorMsg } from '../http/errors.js';
import type { Logger } from '../lib/logger.js';
import { msg } from '../messages.js';
import type { Instance } from './instance.js';
import type { InstanceOutput } from './output.js';

// Restart after a crash: at most CRASH_RESTART_DELAYS_MS.length times within CRASH_WINDOW_MS, then the server stays down
export const CRASH_RESTART_DELAYS_MS: readonly number[] = [10_000, 30_000, 60_000];
export const CRASH_WINDOW_MS = 30 * 60_000;

export interface CrashRestarterOptions {
  output: InstanceOutput;
  bus: EventBus;
  logger: Logger;
  delaysMs: readonly number[];
  loadServer: (serverId: string) => Promise<Server>;
  start: (serverId: string) => Promise<unknown>;
  isShuttingDown: () => boolean;
}

// Brings a crashed server back
export class CrashRestarter {
  constructor(private readonly options: CrashRestarterOptions) {}

  cancel(instance: Instance): void {
    if (instance.restartTimer === null) return;
    clearTimeout(instance.restartTimer);
    instance.restartTimer = null;
  }

  // A crashed server with restartOnCrash comes back after a short wait, a few times; a server that keeps crashing
  // (a broken mod, a damaged world) is left down with a note, so it does not restart forever.
  async schedule(instance: Instance): Promise<void> {
    if (this.options.isShuttingDown() || instance.restartTimer !== null) return;
    const row = await this.options.loadServer(instance.serverId).catch(() => null);
    if (row === null || !row.restartOnCrash || this.options.isShuttingDown() || instance.active) return;
    const delays = this.options.delaysMs;
    const now = Date.now();
    instance.crashTimes = instance.crashTimes.filter((time) => now - time < CRASH_WINDOW_MS);
    if (instance.crashTimes.length >= delays.length) {
      this.options.output.pushSystem(instance, msg('SERVER_CRASH_GIVE_UP', { count: delays.length, minutes: CRASH_WINDOW_MS / 60_000 }));
      this.options.bus.emit({ type: 'server.crash-restart', serverId: instance.serverId, attempt: null, max: delays.length, delaySeconds: null });
      return;
    }
    instance.crashTimes.push(now);
    const attempt = instance.crashTimes.length;
    const delayMs = delays[attempt - 1] as number;
    const seconds = Math.round(delayMs / 1000);
    this.options.output.pushSystem(instance, msg('SERVER_CRASH_RESTART', { seconds, attempt, max: delays.length }));
    this.options.bus.emit({ type: 'server.crash-restart', serverId: instance.serverId, attempt, max: delays.length, delaySeconds: seconds });
    instance.restartTimer = setTimeout(() => {
      instance.restartTimer = null;
      void (async () => {
        const current = await this.options.loadServer(instance.serverId).catch(() => null);
        if (current === null || !current.restartOnCrash || this.options.isShuttingDown() || instance.active) return;
        await this.options.start(instance.serverId).catch((error: unknown) => {
          this.options.logger.warn({ err: error, serverId: instance.serverId }, 'Restart after a crash failed');
          this.options.output.pushSystem(instance, msg('START_FAILED_REASON', { reason: errorMsg(error, msg('UNEXPECTED_ERROR')) }));
        });
      })();
    }, delayMs);
    instance.restartTimer.unref?.();
  }
}
