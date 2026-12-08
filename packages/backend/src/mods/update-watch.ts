import { eq } from 'drizzle-orm';
import type { ModUpdateSummary } from '../contract.js';
import type { Db } from '../db/client.js';
import { servers } from '../db/schema.js';
import type { EventBus } from '../events/bus.js';
import { silentLogger, type Logger } from '../lib/logger.js';
import { msg } from '../messages.js';
import { getLoaderProfile } from './profile.js';
import type { ModService } from './service.js';

export const DEFAULT_MOD_CHECK_MS = 6 * 60 * 60 * 1000;
// the first round waits a little after the start, so the boot (autostart, installs) is not slowed down
const FIRST_CHECK_DELAY_MS = 2 * 60 * 1000;

export interface ModUpdateWatchOptions {
  db: Db;
  bus: EventBus;
  mods: Pick<ModService, 'checkUpdates'>;
  // time between two rounds; 0 turns the automatic check off (the check after a server start stays)
  intervalMs?: number;
  firstDelayMs?: number;
  logger?: Logger;
}

// Looks for mod updates of every Minecraft server with mods on a schedule, and remembers the last answer per server
// (also the answers of the check after a server start and of a check on the Mods page) for the interface and the
// notifications. The answers are kept in memory only: the first round after a start fills them again.
export class ModUpdateWatch {
  private readonly latest = new Map<string, ModUpdateSummary>();
  private timer: NodeJS.Timeout | null = null;
  private unsubscribe: (() => void) | null = null;
  private running: Promise<void> | null = null;
  private readonly logger: Logger;

  constructor(private readonly options: ModUpdateWatchOptions) {
    this.logger = options.logger ?? silentLogger;
    // every answer counts, from the start on: the check after a server start and the one on the Mods page as well
    this.unsubscribe = options.bus.subscribe((event) => {
      if (event.type === 'mods.updates' && event.ok) {
        this.latest.set(event.serverId, { count: event.count, projects: event.projects, checkedAt: new Date().toISOString() });
      } else if (event.type === 'server.changed' && event.reason === 'deleted') {
        this.latest.delete(event.serverId);
      }
    });
  }

  // starts the scheduled rounds
  start(): void {
    const interval = this.options.intervalMs ?? DEFAULT_MOD_CHECK_MS;
    if (interval <= 0 || this.timer !== null) return;
    const schedule = (delay: number): void => {
      this.timer = setTimeout(() => {
        void this.checkAll().finally(() => {
          if (this.timer !== null) schedule(interval);
        });
      }, delay);
      this.timer.unref();
    };
    schedule(this.options.firstDelayMs ?? FIRST_CHECK_DELAY_MS);
  }

  stop(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  summary(serverId: string): ModUpdateSummary | null {
    return this.latest.get(serverId) ?? null;
  }

  // one round over all servers; a round that is still running is joined instead of started twice
  checkAll(): Promise<void> {
    this.running ??= this.round().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  // checks one server again (after its mods changed) and reports the answer like the scheduled round
  async refresh(serverId: string): Promise<void> {
    await this.checkOne(serverId);
  }

  private async round(): Promise<void> {
    const rows = await this.options.db.select({ id: servers.id, game: servers.game, loader: servers.loader, installState: servers.installState }).from(servers);
    for (const row of rows) {
      if (row.game !== 'minecraft' || row.installState !== 'installed' || getLoaderProfile(row.loader) === null) continue;
      await this.checkOne(row.id);
    }
  }

  private async checkOne(serverId: string): Promise<void> {
    const row = (await this.options.db.select({ id: servers.id }).from(servers).where(eq(servers.id, serverId)))[0];
    if (row === undefined) return;
    try {
      const { updates } = await this.options.mods.checkUpdates(serverId);
      this.options.bus.emit({ type: 'mods.updates', serverId, ok: true, count: updates.length, projects: updates.map((update) => update.name), error: null, errorRef: null });
    } catch (error) {
      // an unreachable Modrinth is not worth a message every few hours: the last answer stays, the next round tries again
      this.logger.warn({ err: error, serverId }, 'Automatic mod update check failed');
      this.options.bus.emit({
        type: 'mods.updates',
        serverId,
        ok: false,
        count: 0,
        projects: [],
        error: msg('MODS_UPDATE_CHECK_FAILED').text,
        errorRef: msg('MODS_UPDATE_CHECK_FAILED').ref,
      });
    }
  }
}
