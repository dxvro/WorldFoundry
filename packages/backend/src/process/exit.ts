import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { servers } from '../db/schema.js';
import type { Diagnoses } from '../diagnosis/service.js';
import type { Diagnosis } from '../diagnosis/types.js';
import type { EventBus } from '../events/bus.js';
import type { Logger } from '../lib/logger.js';
import { msg } from '../messages.js';
import { normalizeExitCode } from './exit-code.js';
import { statusMessage, type Instance } from './instance.js';
import type { LimitControl } from './limit-control.js';
import type { InstanceOutput } from './output.js';
import type { ServerProcess } from './spawner.js';

const CRASH_TAIL_LINES = 20;

export interface ExitHandlerOptions {
  db: Db;
  bus: EventBus;
  output: InstanceOutput;
  limits: LimitControl;
  diagnoses: Diagnoses;
  logger: Logger;
  isShuttingDown: () => boolean;
  // after the exit is saved and announced; crashed: the server may be started again
  onSettled: (instance: Instance, crashed: boolean) => void;
}

// The end of a process: was it a stop or a crash, and what the console, the status and the notifications say about it
export class ExitHandler {
  constructor(private readonly options: ExitHandlerOptions) {}

  // does nothing for a process that is no longer the one of the instance, or whose end was already handled
  finalize(instance: Instance, child: ServerProcess, rawCode: number | null, signal: NodeJS.Signals | null): void {
    if (instance.child !== child || instance.finalized) return;
    const code = normalizeExitCode(rawCode);
    instance.finalized = true;
    instance.clearTimers();
    for (const assembler of instance.assemblers) assembler.flush();
    const expected = instance.expectedExit || this.options.isShuttingDown();
    const cleanExit = code === 0 && instance.wasOnline;
    const crashed = !expected && !cleanExit;
    if (!crashed) {
      this.settle(instance, code, signal, null);
      return;
    }
    const diagnosis = this.options.diagnoses.ofExit(instance, code, signal);
    if (!(diagnosis instanceof Promise)) this.settle(instance, code, signal, diagnosis);
    else void diagnosis.then((result) => this.settle(instance, code, signal, result));
  }

  // `diagnosis` only after a crash
  private settle(instance: Instance, code: number | null, signal: NodeJS.Signals | null, diagnosis: Diagnosis | null): void {
    const crashed = diagnosis !== null;
    // somebody can ask for a stop while the crash report is read: the server then stays down
    const stopWanted = instance.expectedExit;
    instance.clearTimers();
    const exitParams = signal !== null ? { signal } : code !== null ? { code } : {};
    const exitMsg = msg(crashed ? 'SERVER_EXITED_UNEXPECTEDLY' : 'SERVER_STOPPED', exitParams);
    this.options.output.pushSystem(instance, exitMsg);
    // killed by the kernel (SIGKILL) with a memory limit set: most likely the limit was reached
    if (crashed && signal === 'SIGKILL' && instance.server?.memoryLimitMb != null) {
      this.options.output.pushSystem(instance, msg('LIMITS_MEMORY_KILLED', { mb: instance.server.memoryLimitMb }));
    }
    this.options.limits.release(instance.serverId);
    instance.players.clear();
    instance.child = null;
    const tail = instance.buffer.last(CRASH_TAIL_LINES);
    const lastLines = tail.map((line) => line.text);
    const lastLinesRefs = tail.map((line) => line.textRef ?? null);
    this.options.output.update(instance, {
      state: crashed ? 'crashed' : 'offline',
      pid: null,
      exitCode: code,
      ...statusMessage(crashed ? exitMsg : null),
      cpuPercent: null,
      rssBytes: null,
      ...(crashed ? { diagnosis } : {}),
    });
    if (crashed) {
      this.options.diagnoses.keep(instance.serverId, diagnosis);
      this.options.bus.emit({ type: 'server.crashed', serverId: instance.serverId, exitCode: code, lastLines, lastLinesRefs, diagnosis });
    } else if (!this.options.isShuttingDown()) {
      this.options.bus.emit({ type: 'server.stopped', serverId: instance.serverId, exitCode: code });
    }
    const serverId = instance.serverId;
    void this.options.db
      .transaction((tx) => tx.update(servers).set({ lastExitCode: code, updatedAt: new Date() }).where(eq(servers.id, serverId)))
      .catch((error: unknown) => this.options.logger.error({ err: error, serverId }, 'Exit code could not be saved'))
      .finally(() => {
        instance.settle();
        this.options.onSettled(instance, crashed && !stopWanted);
      });
  }
}
