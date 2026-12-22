import { readdir } from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from './logger.js';
import { contains, removeFromServer } from './server-files.js';

// What the last run left behind (staging folders, half copies, unpacked uploads) and only has to be deleted. That can take
// minutes, or never get through while a game keeps writing, and the start of WorldFoundry must not wait for it.
//
// The services collect it at the start, before the first request and before a server runs, by name: every new task takes a
// new random name, so nothing it makes can be meant. Deleting begins afterwards, one after the other, and takes no lock
// of a server: starts, backups and restores do not look at these folders. Only deleting a whole server is different, it
// calls forget() first.

const RETRY_MS = 10 * 60_000;
// afterwards the next start of WorldFoundry collects it again
const MAX_TRIES = 5;

interface Item {
  root: string;
  // deleted in this order; the rest is left alone when one cannot be deleted
  targets: string[];
  tries: number;
}

export class Leftovers {
  private queue: Item[] = [];
  private later: Item[] = [];
  private current: { item: Item; abort: AbortController; done: Promise<void> } | null = null;
  private worker: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private closed = false;

  constructor(
    private readonly logger: Logger,
    private readonly retryMs = RETRY_MS,
  ) {}

  // `root`: no link on the way from here to the targets is followed out of it
  add(root: string, ...targets: string[]): void {
    this.queue.push({ root, targets, tries: 0 });
    this.work();
  }

  // everything that is in a folder now; the folder itself stays
  async addContents(folder: string): Promise<void> {
    for (const name of await readdir(folder).catch(() => [])) this.add(folder, path.join(folder, name));
  }

  start(): void {
    this.started = true;
    this.work();
  }

  // until everything was tried once
  async idle(): Promise<void> {
    while (this.worker !== null) await this.worker;
  }

  // Leaves everything in `folder` to the caller, who deletes all of it. Two deletions of the same files would each take
  // the other one for a game that is still writing.
  async forget(folder: string): Promise<void> {
    const elsewhere = (item: Item): boolean => !item.targets.some((target) => contains(folder, target));
    this.queue = this.queue.filter(elsewhere);
    this.later = this.later.filter(elsewhere);
    if (this.current === null || elsewhere(this.current.item)) return;
    this.current.abort.abort(new Error('The deletion was handed over'));
    await this.current.done;
  }

  async shutdown(timeoutMs = 10_000): Promise<void> {
    this.closed = true;
    this.queue = [];
    this.later = [];
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.current?.abort.abort(new Error('WorldFoundry is shutting down'));
    let timer: NodeJS.Timeout | undefined;
    // rm on Windows and macOS cannot be interrupted
    await Promise.race([this.idle(), new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
    clearTimeout(timer);
  }

  private work(): void {
    if (!this.started || this.closed || this.worker !== null || this.queue.length === 0) return;
    this.worker = this.run().finally(() => {
      this.worker = null;
      // added in the last moment
      this.work();
    });
  }

  private async run(): Promise<void> {
    for (let item = this.queue.shift(); item !== undefined; item = this.queue.shift()) {
      const abort = new AbortController();
      const done = this.remove(item, abort.signal);
      this.current = { item, abort, done };
      await done;
      this.current = null;
    }
    if (this.later.length === 0 || this.closed || this.timer !== null) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.queue.push(...this.later.splice(0));
      this.work();
    }, this.retryMs);
    this.timer.unref();
  }

  // never throws
  private async remove(item: Item, signal: AbortSignal): Promise<void> {
    try {
      for (const target of item.targets) {
        signal.throwIfAborted();
        await removeFromServer(item.root, target, signal);
      }
    } catch (error) {
      if (signal.aborted) return;
      this.logger.warn({ err: error, folder: item.targets[0] }, 'Leftovers of an interrupted task could not be deleted');
      item.tries++;
      if (item.tries < MAX_TRIES) this.later.push(item);
    }
  }
}
