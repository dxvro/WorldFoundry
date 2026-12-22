import type { Diagnoses } from '../diagnosis/service.js';
import { AppError, errorMsg } from '../http/errors.js';
import type { Logger } from '../lib/logger.js';
import { msg } from '../messages.js';
import { statusMessage, type Instance } from './instance.js';
import type { LimitControl } from './limit-control.js';
import { LineAssembler } from './lines.js';
import type { InstanceOutput } from './output.js';
import type { ProcessSpawner, ServerProcess } from './spawner.js';
import type { ConsoleStream } from './types.js';

function startError(error: unknown): AppError {
  const code = (error as NodeJS.ErrnoException).code;
  const detail = code === 'ENOENT' ? 'The Java file was not found.' : code === 'EACCES' ? 'Access to the Java file was denied.' : 'The process could not be created.';
  return new AppError(500, 'START_FAILED', `The server could not be started. ${detail}`, undefined, {
    reason: code === 'ENOENT' ? 'java-not-found' : code === 'EACCES' ? 'java-denied' : 'spawn-failed',
  });
}

export interface ServerLauncherOptions {
  output: InstanceOutput;
  limits: LimitControl;
  diagnoses: Diagnoses;
  spawner: ProcessSpawner;
  logger: Logger;
  // how long the output of an ended process is waited for
  closeGraceMs: number;
  onLine: (instance: Instance, stream: ConsoleStream, line: string) => void;
  // may be called twice for one process: at its exit and when its output is closed
  onExit: (instance: Instance, child: ServerProcess, code: number | null, signal: NodeJS.Signals | null) => void;
}

// Creates the process of a server and connects it to its instance
export class ServerLauncher {
  constructor(private readonly options: ServerLauncherOptions) {}

  async spawn(instance: Instance, command: string, args: string[], cwd: string, port: number, env?: Record<string, string>): Promise<void> {
    let child: ServerProcess;
    try {
      child = this.options.spawner.spawn({ command, args, cwd, ...(env === undefined ? {} : { env }) });
    } catch (error) {
      this.failStart(instance, error);
      throw startError(error);
    }
    this.attach(instance, child);
    this.options.output.update(instance, { state: 'starting', pid: child.pid ?? null, startedAt: Date.now(), port });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
    } catch (error) {
      this.failStart(instance, error);
      throw startError(error);
    }
    this.options.output.update(instance, { pid: child.pid ?? null });
    await this.options.limits.apply(instance, child);
  }

  private failStart(instance: Instance, error: unknown): void {
    this.options.logger.error({ err: error }, 'The server process could not be started');
    const failure = errorMsg(startError(error), msg('START_UNEXPECTED_ERROR'));
    instance.clearTimers();
    instance.child = null;
    instance.finalized = true;
    this.options.output.pushSystem(instance, failure);
    const diagnosis = this.options.diagnoses.ofStartFailure(instance, failure.ref);
    this.options.diagnoses.keep(instance.serverId, diagnosis);
    this.options.output.update(instance, { state: 'crashed', pid: null, ...statusMessage(failure), exitCode: null, diagnosis });
    instance.settle();
  }

  private attach(instance: Instance, child: ServerProcess): void {
    instance.child = child;
    instance.assemblers.length = 0;
    const out = new LineAssembler((line) => this.options.onLine(instance, 'stdout', line));
    const err = new LineAssembler((line) => this.options.onLine(instance, 'stderr', line));
    instance.assemblers.push(out, err);
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    // a write after the process died must not surface as an unhandled stream error
    child.stdin.on('error', () => undefined);
    child.stdout.on('error', () => undefined);
    child.stderr.on('error', () => undefined);
    child.on('error', (error) => {
      if (instance.child === child && !instance.finalized) {
        this.options.logger.warn({ err: error }, 'Server process error');
      }
    });
    child.once('exit', (code, signal) => {
      instance.closeTimer = setTimeout(() => this.options.onExit(instance, child, code, signal), this.options.closeGraceMs);
    });
    child.once('close', (code, signal) => this.options.onExit(instance, child, code, signal));
  }
}
