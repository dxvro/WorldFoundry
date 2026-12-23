import { AppError } from '../http/errors.js';
import type { Instance } from './instance.js';
import type { InstanceOutput } from './output.js';
import type { ReadinessWatch } from './readiness.js';
import type { ServerStopper } from './stopping.js';
import type { ConsoleStream } from './types.js';

export const MAX_COMMAND_LENGTH = 1024;

export const notRunning = (): AppError => new AppError(409, 'SERVER_NOT_RUNNING', 'The server is not running.');

// The console of a running server: commands go in, and what its lines say about its state and its players comes out
export class ServerConsole {
  constructor(
    private readonly output: InstanceOutput,
    private readonly readiness: ReadinessWatch,
    private readonly stopper: ServerStopper,
  ) {}

  async send(instance: Instance | undefined, command: string): Promise<void> {
    if (instance === undefined || (instance.status.state !== 'starting' && instance.status.state !== 'online')) {
      throw notRunning();
    }
    if (command.trim() === '') throw new AppError(422, 'INVALID_COMMAND', 'The command must not be empty.');
    if (command.length > MAX_COMMAND_LENGTH) {
      throw new AppError(422, 'INVALID_COMMAND', `The command is too long (at most ${MAX_COMMAND_LENGTH} characters).`, undefined, { max: MAX_COMMAND_LENGTH });
    }
    if (/[\r\n\u0000]/.test(command)) {
      throw new AppError(422, 'INVALID_COMMAND', 'The command must not contain line breaks.');
    }
    const adapter = instance.game;
    if (adapter?.sendCommand !== undefined && instance.server !== null) {
      this.output.pushLine(instance, 'input', command);
      let answer: string[];
      try {
        answer = await adapter.sendCommand(instance.server, instance.dir, command);
      } catch (error) {
        throw error instanceof AppError ? error : new AppError(502, 'COMMAND_FAILED', 'The server did not take the command.');
      }
      for (const line of answer) this.handleLine(instance, 'stdout', line);
      return;
    }
    const child = instance.child;
    if (child === null || !child.stdin.writable) throw notRunning();
    child.stdin.write(`${command}\n`);
    this.output.pushLine(instance, 'input', command);
    if (/^\/?stop$/i.test(command.trim())) this.stopper.markStopping(instance);
  }

  handleLine(instance: Instance, stream: ConsoleStream, raw: string): void {
    let text = raw;
    for (const secret of instance.redact) if (secret !== '') text = text.split(secret).join('[hidden]');
    const event = instance.game?.classifyLine(text) ?? null;
    if (event?.type === 'progress') return;
    this.output.pushLine(instance, stream, text);
    if (event === null) return;
    if (event.type === 'done') {
      this.readiness.markOnline(instance);
    } else if (event.type === 'warning') {
      this.output.pushSystem(instance, event.text);
    } else if (event.type === 'join') {
      instance.players.add(event.name);
      this.output.update(instance, {});
    } else if (instance.players.delete(event.name)) {
      this.output.update(instance, {});
    }
  }
}
