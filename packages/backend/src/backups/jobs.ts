import { AppError } from '../http/errors.js';

// The place of one backup while it is prepared and written
export interface BackupSlot {
  // the backup itself; the place is free again when it ends
  fill(work: Promise<unknown>): void;
  // the backup did not start after all
  release(): void;
}

// Which servers are backed up or restored right now, and the abort of all of that when the application ends
export class BackupJobs {
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly restoring = new Set<string>();
  // archives being written, also those that take no place above (safety copies)
  private writing = 0;
  private readonly abort = new AbortController();

  get stopping(): boolean {
    return this.abort.signal.aborted;
  }

  // checkpoint of long steps
  assertNotStopping(): void {
    if (this.stopping) throw new AppError(503, 'SHUTTING_DOWN', 'The backup was cancelled because the application is shutting down.');
  }

  isRunning(serverId: string): boolean {
    return this.jobs.has(serverId);
  }

  isBusy(serverId: string): boolean {
    return this.jobs.has(serverId) || this.restoring.has(serverId);
  }

  // whether a backup or restore of any server is under way
  get anyBusy(): boolean {
    return this.jobs.size > 0 || this.restoring.size > 0 || this.writing > 0;
  }

  async whileWriting<T>(write: () => Promise<T>): Promise<T> {
    this.writing++;
    try {
      return await write();
    } finally {
      this.writing--;
    }
  }

  // until the backup of the server has ended
  async ended(serverId: string): Promise<void> {
    await this.jobs.get(serverId);
  }

  async idle(): Promise<void> {
    while (this.jobs.size > 0) await Promise.allSettled([...this.jobs.values()]);
  }

  async shutdown(timeoutMs = 15_000): Promise<void> {
    this.abort.abort();
    await Promise.race([this.idle(), new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref())]);
  }

  // The server counts as being backed up from here on, so that a second start at the same time is refused
  reserve(serverId: string): BackupSlot {
    let release: () => void = () => undefined;
    const reservation = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.jobs.set(serverId, reservation);
    return {
      fill: (work) => {
        const job: Promise<void> = work
          .then(
            () => undefined,
            () => undefined,
          )
          .finally(() => {
            if (this.jobs.get(serverId) === job) this.jobs.delete(serverId);
            release();
          });
        this.jobs.set(serverId, job);
      },
      release: () => {
        this.jobs.delete(serverId);
        release();
      },
    };
  }

  async whileRestoring<T>(serverId: string, restore: () => Promise<T>): Promise<T> {
    this.restoring.add(serverId);
    try {
      return await restore();
    } finally {
      this.restoring.delete(serverId);
    }
  }
}
