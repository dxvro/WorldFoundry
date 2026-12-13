// Auto-stop for empty servers: stops a server cleanly once it has been online with a known player count of zero
// for its configured idleStopMinutes without interruption. Unknown counts never start or advance the clock.
import { eq, isNotNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { servers, type Server } from '../db/schema.js';
import type { AppEvent, EventBus } from '../events/bus.js';
import { AppError } from '../http/errors.js';
import { silentLogger, type Logger } from '../lib/logger.js';
import { msg } from '../messages.js';
import type { ProcessManager } from '../process/manager.js';

const DEFAULT_CHECK_MS = 15_000;

interface EmptySince {
  since: number;
  generation: number;
}

export interface IdleStopOptions {
  db: Db;
  manager: Pick<ProcessManager, 'knownPlayerCount' | 'confirmPlayerCount' | 'statuses' | 'announce' | 'stop'>;
  bus: EventBus;
  // true while this server must not be auto-stopped (running backup, restart countdown or import)
  isBlocked?: (serverId: string, now: number) => boolean;
  // 0 disables the background timer (tests call tick() directly)
  checkMs?: number;
  logger?: Logger;
  now?: () => number;
}

export class IdleStopService {
  private timer: NodeJS.Timeout | null = null;
  private unsubscribe: (() => void) | null = null;
  private running = false;
  private stopped = false;
  private generation = 0;
  // timestamp (ms) when a server began being continuously online with a known player count of 0
  private readonly emptySince = new Map<string, EmptySince>();
  private readonly logger: Logger;

  constructor(private readonly options: IdleStopOptions) {
    this.logger = options.logger ?? silentLogger;
    this.subscribe();
  }

  private subscribe(): void {
    if (this.unsubscribe !== null) return;
    this.unsubscribe = this.options.bus.subscribe((event) => this.onEvent(event));
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private resetEmptySince(serverId: string, now: number): void {
    this.emptySince.set(serverId, { since: now, generation: ++this.generation });
  }

  private onEvent(event: AppEvent): void {
    if (this.stopped) return;
    if (event.type === 'server.status') {
      this.observe(event.serverId, this.now());
    } else if (event.type === 'server.changed') {
      if (event.reason === 'deleted') {
        this.emptySince.delete(event.serverId);
      } else if (event.reason === 'updated' && this.timer !== null) {
        // A lowered or newly enabled limit on an already-empty running server applies at once
        void this.tick();
      }
    }
  }

  private observe(serverId: string, now: number): void {
    if (this.options.manager.knownPlayerCount(serverId) === 0) {
      if (!this.emptySince.has(serverId)) this.resetEmptySince(serverId, now);
    } else {
      this.emptySince.delete(serverId);
    }
  }

  start(): void {
    this.stopped = false;
    this.subscribe();
    const now = this.now();
    for (const { serverId } of this.options.manager.statuses()) this.observe(serverId, now);
    const checkMs = this.options.checkMs ?? DEFAULT_CHECK_MS;
    if (this.timer !== null || checkMs <= 0) return;
    this.timer = setInterval(() => void this.tick(), checkMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.emptySince.clear();
  }

  // returns how many idle servers were stopped
  async tick(now?: number): Promise<number> {
    if (this.running || this.stopped) return 0;
    this.running = true;
    const clock = now === undefined ? () => this.now() : () => now;
    try {
      return await this.check(clock);
    } catch (error) {
      this.logger.error({ err: error }, 'Checking idle servers failed');
      return 0;
    } finally {
      this.running = false;
    }
  }

  private async check(clock: () => number): Promise<number> {
    const initialNow = clock();
    for (const serverId of [...this.emptySince.keys()]) this.observe(serverId, initialNow);
    const rows = await this.options.db.select().from(servers).where(isNotNull(servers.idleStopMinutes));
    let stoppedCount = 0;
    for (const server of rows) {
      if (this.stopped) break;
      const minutes = server.idleStopMinutes;
      if (minutes === null || minutes <= 0) continue;
      const now = clock();
      this.observe(server.id, now);
      const entry = this.emptySince.get(server.id);
      if (entry === undefined) continue;
      if (now - entry.since < minutes * 60_000) continue;
      if (this.options.isBlocked?.(server.id, now) === true) continue;
      if (await this.stopIdle(server, entry, clock)) stoppedCount++;
    }
    return stoppedCount;
  }

  private async stopIdle(server: Server, entry: EmptySince, clock: () => number): Promise<boolean> {
    // Re-check before querying in case a player joined or the server was stopped by hand
    if (this.stopped || this.emptySince.get(server.id)?.generation !== entry.generation || this.options.manager.knownPlayerCount(server.id) !== 0) {
      return false;
    }

    const confirmed = await this.options.manager.confirmPlayerCount(server.id);
    if (this.stopped) return false;
    const afterNow = clock();

    // Re-check state after waiting: a join, manual stop or restart during the query cancels the stop
    if (this.emptySince.get(server.id)?.generation !== entry.generation || this.options.manager.knownPlayerCount(server.id) !== 0) {
      return false;
    }

    // Re-read the server row in case idleStopMinutes was changed or turned off while waiting
    const fresh = (await this.options.db.select().from(servers).where(eq(servers.id, server.id)))[0];
    if (this.stopped || fresh === undefined || fresh.idleStopMinutes === null || fresh.idleStopMinutes <= 0) {
      return false;
    }
    if (this.emptySince.get(server.id)?.generation !== entry.generation || this.options.manager.knownPlayerCount(server.id) !== 0) {
      return false;
    }

    if (confirmed === null) {
      // Still online, but the server gave no parsable answer: treat as unknown and retry after a full idle period
      this.options.manager.announce(server.id, msg('IDLE_STOP_UNCONFIRMED'));
      this.resetEmptySince(server.id, afterNow);
      return false;
    }
    if (confirmed > 0) {
      // Players are online even though no join line was recognised: treat as not empty and wait another full idle period
      this.resetEmptySince(server.id, afterNow);
      return false;
    }

    const minutes = fresh.idleStopMinutes;
    if (afterNow - entry.since < minutes * 60_000) return false;
    if (this.options.isBlocked?.(server.id, afterNow) === true) return false;

    this.emptySince.delete(server.id);
    this.options.manager.announce(server.id, msg('IDLE_STOP', { minutes }));
    try {
      await this.options.manager.stop(server.id);
      this.logger.info({ serverId: server.id, minutes }, 'Stopped empty server automatically');
      return true;
    } catch (error) {
      // Switched off by hand at the same time: not an error
      if (error instanceof AppError && error.code === 'SERVER_NOT_RUNNING') return false;
      this.logger.warn({ err: error, serverId: server.id }, 'Stopping empty server automatically failed');
      return false;
    }
  }
}
