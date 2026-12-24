import net from 'node:net';
import { AppError } from '../http/errors.js';
import { KeyedLock } from './keyed-lock.js';

// The console of an Astroneer server: a plain TCP text stream. The client sends the password as one line and the command
// as the next one; the answer, mostly JSON, ends with a line break and can arrive in several pieces. Several commands
// answer nothing, and how a wrong password is answered is not documented: both end here as an empty answer.
export interface AstroTarget {
  port: number;
  password: string;
  host?: string;
  // the longest wait for the connection and the whole answer
  timeoutMs?: number;
  // how long the output must be quiet before the answer counts as complete
  quietMs?: number;
  // how long nothing at all may arrive before the command counts as one without an answer
  silentMs?: number;
}

export type AstroConsole = (target: AstroTarget, command: string) => Promise<string>;

export const MAX_ANSWER_CHARS = 1024 * 1024;

const unreachable = (message = 'The console of the server does not answer.'): AppError => new AppError(502, 'GAME_CONSOLE_UNREACHABLE', message);

// The server takes one client at a time, so the commands for one server run one after the other
const turns = new KeyedLock();

// Runs one command over a connection of its own and returns its answer without the line break at the end
export const astroCommand: AstroConsole = (target, command) => {
  if (/[\r\n]/.test(command)) return Promise.reject(new AppError(422, 'COMMAND_INVALID', 'A command must be one line.'));
  const host = target.host ?? '127.0.0.1';
  return turns.run(`${host}:${target.port}`, () => exchange(host, target, command));
};

function exchange(host: string, target: AstroTarget, command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port: target.port });
    let text = '';
    let sent = false;
    let failure: AppError | null = null;
    let waiting: NodeJS.Timeout | undefined;
    const wait = (ms: number): void => {
      clearTimeout(waiting);
      waiting = setTimeout(() => socket.destroy(), ms);
    };
    const limit = setTimeout(() => socket.destroy(), target.timeoutMs ?? 5000);
    socket.setEncoding('utf8');
    socket.once('connect', () => {
      sent = true;
      socket.write(`${target.password}\n${command}\n`);
      wait(target.silentMs ?? 1500);
    });
    socket.on('data', (chunk: string) => {
      text += chunk;
      clearTimeout(waiting);
      if (text.length > MAX_ANSWER_CHARS) {
        failure = unreachable('The answer of the server console is too long.');
        socket.destroy();
      } else if (/[\r\n]$/.test(text)) wait(target.quietMs ?? 300);
    });
    // "close" follows; after the command was sent, a broken connection ends the answer like a closed one
    socket.on('error', () => undefined);
    // every way out ends here, so the next command connects only when this connection is gone
    socket.once('close', () => {
      clearTimeout(limit);
      clearTimeout(waiting);
      if (failure !== null) reject(failure);
      else if (sent) resolve(text.trimEnd());
      else reject(unreachable());
    });
  });
}
