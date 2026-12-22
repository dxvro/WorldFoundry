import type { Logger } from '../lib/logger.js';
import { msg, type Text } from '../messages.js';
import type { Instance } from './instance.js';
import type { InstanceOutput } from './output.js';
import type { Preparations } from './preparation.js';
import type { ProcessSpawner } from './spawner.js';

export interface ServerStopperOptions {
  output: InstanceOutput;
  preparations: Preparations;
  spawner: ProcessSpawner;
  logger: Logger;
  // how long a server may take to stop before its process is killed
  timeoutMs: number;
}

// Ends a server: the clean way of its game first, by force when that does not work
export class ServerStopper {
  constructor(private readonly options: ServerStopperOptions) {}

  // the server is about to end on its own (a stop command); from here on it has limited time for that
  markStopping(instance: Instance): void {
    instance.expectedExit = true;
    if (instance.status.state !== 'stopping') this.options.output.update(instance, { state: 'stopping' });
    if (instance.stopTimer === null) {
      instance.stopTimer = setTimeout(() => {
        this.options.output.pushSystem(instance, msg('SERVER_STOP_TIMEOUT', { seconds: Math.round(this.options.timeoutMs / 1000) }));
        void this.forceKill(instance);
      }, this.options.timeoutMs);
    }
  }

  requestStop(instance: Instance, notice: Text): void {
    if (instance.status.state === 'stopping') return;
    if (instance.preparation !== null) {
      this.options.preparations.cancel(instance);
      return;
    }
    this.options.output.pushSystem(instance, notice);
    this.markStopping(instance);
    const child = instance.child;
    const adapter = instance.game;
    const fallback = (): void => {
      if (instance.child !== child || child === null || child.exitCode !== null) return;
      const command = adapter?.stopCommand ?? null;
      if (command !== null && child.stdin.writable) child.stdin.write(`${command}\n`);
      else if (command === null) child.kill(adapter?.stopSignal ?? 'SIGTERM');
      else void this.forceKill(instance);
    };
    if (child === null) {
      void this.forceKill(instance);
      return;
    }
    if (adapter?.stop !== undefined && instance.server !== null) {
      adapter.stop(instance.server, instance.dir).catch((error: unknown) => {
        this.options.logger.warn({ err: error, serverId: instance.serverId }, 'The clean stop of the game failed; stopping the process instead');
        fallback();
      });
      return;
    }
    fallback();
  }

  async forceKill(instance: Instance): Promise<void> {
    if (instance.preparation !== null) {
      this.options.preparations.cancel(instance);
      return;
    }
    instance.expectedExit = true;
    if (instance.status.state !== 'stopping' && instance.active) this.options.output.update(instance, { state: 'stopping' });
    const child = instance.child;
    if (child === null) return;
    try {
      await this.options.spawner.killTree(child);
    } catch (error) {
      this.options.logger.error({ err: error }, 'The server process could not be stopped');
    }
    await instance.afterKill?.();
  }
}
