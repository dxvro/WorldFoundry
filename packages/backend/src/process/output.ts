import type { EventBus } from '../events/bus.js';
import type { Logger } from '../lib/logger.js';
import { refOf, textOf, type Text } from '../messages.js';
import type { Instance } from './instance.js';
import type { ConsoleLine, ConsoleStream, RuntimeStatus } from './types.js';

// Everything a server shows to the outside: changes of its status and the lines of its console
export class InstanceOutput {
  constructor(
    private readonly bus: EventBus,
    private readonly logger: Logger,
  ) {}

  update(instance: Instance, patch: Partial<RuntimeStatus>): void {
    instance.status = { ...instance.status, ...patch };
    const status = instance.snapshot();
    this.bus.emit({ type: 'server.status', serverId: instance.serverId, status });
    for (const listener of [...instance.listeners]) {
      try {
        listener.onStatus(status);
      } catch (error) {
        this.logger.error({ err: error }, 'Console listener failed');
      }
    }
  }

  pushSystem(instance: Instance, text: Text): void {
    this.pushLine(instance, 'system', text);
  }

  pushLine(instance: Instance, stream: ConsoleStream, content: Text): void {
    const ref = refOf(content);
    const line: ConsoleLine = { seq: ++instance.seq, time: Date.now(), stream, text: textOf(content), ...(ref === null ? {} : { textRef: ref }) };
    instance.buffer.push(line);
    for (const listener of [...instance.listeners]) {
      try {
        listener.onLine(line);
      } catch (error) {
        this.logger.error({ err: error }, 'Console listener failed');
      }
    }
  }
}
