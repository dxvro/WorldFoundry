import type { Diagnoses } from '../diagnosis/service.js';
import type { PreparationTask } from '../games/types.js';
import { AppError, errorMsg } from '../http/errors.js';
import type { KeyedLock } from '../lib/keyed-lock.js';
import type { Logger } from '../lib/logger.js';
import { msg, type Msg } from '../messages.js';
import { statusMessage, type Instance, type Preparation } from './instance.js';
import type { InstanceOutput } from './output.js';

const PROGRESS_STATUS_INTERVAL_MS = 500;

export interface PreparationsOptions {
  output: InstanceOutput;
  diagnoses: Diagnoses;
  lock: KeyedLock;
  logger: Logger;
  // the normal start, once the preparation is done; runs under the lock of the server
  startPrepared: (serverId: string, preparation: Preparation) => Promise<unknown>;
}

// Preparation of a start: installing a missing Java runtime
//
// start() must answer quickly, so a missing runtime does not block the request. The instance moves to
// "preparing", the install runs in the background without holding the server lock (other operations on
// the server stay possible, and are refused anyway because the server counts as running), and once the
// runtime exists the normal start path runs again under the lock. stop, kill, restart and shutdown cancel
// the preparation; a failure ends in "crashed" with a readable message.
export class Preparations {
  constructor(private readonly options: PreparationsOptions) {}

  begin(instance: Instance, port: number, task: PreparationTask): void {
    instance.reset(null);
    instance.finalized = true;
    const preparation: Preparation = { task, controller: new AbortController() };
    instance.preparation = preparation;
    this.options.output.pushSystem(instance, task.notice);
    this.options.output.update(instance, { state: 'preparing', startedAt: Date.now(), port, ...statusMessage(task.status(null)) });
    void this.run(instance, preparation);
  }

  private async run(instance: Instance, preparation: Preparation): Promise<void> {
    const { task, controller } = preparation;
    let lastStatus = 0;
    let lastPhase = '';
    let lastStep = -1;
    try {
      await task.run(controller.signal, (progress) => {
        if (instance.preparation !== preparation) return;
        const step = Math.floor((progress.percent ?? 0) / 25);
        if (progress.phase !== lastPhase || (progress.phase === 'download' && step !== lastStep)) {
          this.options.output.pushSystem(instance, progress.text);
          lastPhase = progress.phase;
          lastStep = step;
        }
        const now = Date.now();
        if (now - lastStatus < PROGRESS_STATUS_INTERVAL_MS) return;
        lastStatus = now;
        this.options.output.update(instance, statusMessage(task.status(progress.percent)));
      });
      if (instance.preparation !== preparation) return;
      this.options.output.pushSystem(instance, task.done);
      await this.options.lock.run(instance.serverId, async () => {
        if (instance.preparation !== preparation) return;
        await this.options.startPrepared(instance.serverId, preparation);
      });
    } catch (error) {
      if (instance.preparation !== preparation) return;
      const failure = errorMsg(error, task.failed);
      if (!(error instanceof AppError)) this.options.logger.error({ err: error, serverId: instance.serverId }, 'The preparation before the server start failed');
      this.fail(instance, failure);
    }
  }

  private fail(instance: Instance, failure: Msg): void {
    instance.preparation = null;
    this.options.output.pushSystem(instance, msg('START_FAILED_REASON', { reason: failure }));
    const diagnosis = this.options.diagnoses.ofStartFailure(instance, failure.ref);
    this.options.diagnoses.keep(instance.serverId, diagnosis);
    this.options.output.update(instance, { state: 'crashed', pid: null, exitCode: null, ...statusMessage(failure), cpuPercent: null, rssBytes: null, diagnosis });
    instance.settle();
  }

  cancel(instance: Instance): void {
    const preparation = instance.preparation;
    if (preparation === null) return;
    instance.preparation = null;
    preparation.controller.abort();
    this.options.output.pushSystem(instance, preparation.task.cancelled);
    this.options.output.update(instance, { state: 'offline', pid: null, startedAt: null, ...statusMessage(null) });
    instance.settle();
  }
}
