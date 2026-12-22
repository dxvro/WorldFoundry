import { msg } from '../messages.js';
import { statusMessage, type Instance } from './instance.js';
import type { InstanceOutput } from './output.js';
import type { PlayerTracker } from './players.js';

export interface ReadinessOptions {
  output: InstanceOutput;
  players: PlayerTracker;
  intervalMs: number;
  // a server that does not report as started for this long gets a note
  warningMs: number;
  onOnline: (instance: Instance) => void;
}

// The way from "starting" to "online"
export class ReadinessWatch {
  constructor(private readonly options: ReadinessOptions) {}

  markOnline(instance: Instance): void {
    if (instance.status.state !== 'starting') return;
    instance.wasOnline = true;
    instance.clearTimer('warnTimer');
    this.options.output.update(instance, { state: 'online', ...statusMessage(null), diagnosis: null });
    this.options.onOnline(instance);
    this.options.players.poll(instance);
  }

  // For games without a ready line: asks the game itself until it answers, as long as this process is starting
  poll(instance: Instance, ready: () => Promise<boolean>): void {
    const child = instance.child;
    const tick = (): void => {
      if (instance.child !== child || instance.status.state !== 'starting') return;
      void ready()
        .catch(() => false)
        .then((ok) => {
          if (instance.child !== child) return;
          if (ok) this.markOnline(instance);
          else if (instance.status.state === 'starting') setTimeout(tick, this.options.intervalMs).unref();
        });
    };
    setTimeout(tick, this.options.intervalMs).unref();
  }

  armStartWarning(instance: Instance): void {
    instance.warnTimer = setTimeout(() => {
      if (instance.status.state !== 'starting') return;
      const notice = msg('SERVER_NOT_REPORTED_STARTED');
      this.options.output.pushSystem(instance, notice);
      this.options.output.update(instance, statusMessage(notice));
    }, this.options.warningMs);
  }
}
