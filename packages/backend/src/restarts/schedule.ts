// Planned restarts: a running server restarts at set times of day (in a time zone); players are warned in the game
// a few minutes before and once more one minute before, where the game has a command for that.
import { nextSlot, type BackupCalendar } from '../backups/calendar.js';
import type { Db } from '../db/client.js';
import { servers, type Server } from '../db/schema.js';
import type { GameAdapters } from '../games/adapters.js';
import { silentLogger, type Logger } from '../lib/logger.js';
import { msg } from '../messages.js';
import type { ProcessManager } from '../process/manager.js';
import { parseRestartSchedule, type RestartSchedule } from './types.js';

export { parseRestartSchedule, RestartScheduleSchema, serializeRestartSchedule, type RestartSchedule } from './types.js';

const DEFAULT_CHECK_MS = 15_000;

const calendarOf = (schedule: RestartSchedule): BackupCalendar => ({ times: schedule.times, everyDays: 1, timeZone: schedule.timeZone, anchorDay: '1970-01-01' });

// the next planned restart of a server, or null
export function nextRestartOf(server: Pick<Server, 'restartSchedule'>, now = Date.now()): Date | null {
  const schedule = parseRestartSchedule(server.restartSchedule);
  const next = schedule === null ? null : nextSlot(calendarOf(schedule), now);
  return next === null ? null : new Date(next);
}

// the text shown in the game; English, because it is read by players and not by the user interface
export function warningText(minutes: number): string {
  return minutes === 1 ? 'The server restarts in 1 minute.' : `The server restarts in ${minutes} minutes.`;
}

// the minutes before a restart at which players are warned: the chosen lead and one minute before
export function warnSteps(warnMinutes: number): number[] {
  return warnMinutes <= 0 ? [] : [...new Set([warnMinutes, 1])].filter((minutes) => minutes <= warnMinutes);
}

// keep the text safe inside quoted console commands
const consoleSafe = (text: string): string => text.replace(/["\r\n]/g, '');

interface Plan {
  // the restart that is waited for
  due: number;
  // the schedule it was computed from, to notice a change
  key: string;
  // lead time of the first warning, in minutes
  warnMinutes: number;
  // minutes before `due` for which a warning was already sent
  warned: Set<number>;
}

export interface RestartSchedulerOptions {
  db: Db;
  manager: ProcessManager;
  games: GameAdapters;
  checkMs?: number;
  logger?: Logger;
  now?: () => number;
}

export class RestartScheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly plans = new Map<string, Plan>();
  private readonly logger: Logger;

  constructor(private readonly options: RestartSchedulerOptions) {
    this.logger = options.logger ?? silentLogger;
  }

  start(): void {
    const checkMs = this.options.checkMs ?? DEFAULT_CHECK_MS;
    if (this.timer !== null || checkMs <= 0) return;
    this.timer = setInterval(() => void this.tick(), checkMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  // true while a planned restart of this server is in its warning countdown
  isCountingDown(serverId: string, now = this.now()): boolean {
    const plan = this.plans.get(serverId);
    if (plan === undefined) return false;
    return plan.warned.size > 0 || (plan.warnMinutes > 0 && plan.due - now <= plan.warnMinutes * 60_000);
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  // returns how many servers were restarted
  async tick(now = this.now()): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      return await this.check(now);
    } catch (error) {
      this.logger.error({ err: error }, 'Checking the planned restarts failed');
      return 0;
    } finally {
      this.running = false;
    }
  }

  private async check(now: number): Promise<number> {
    const rows = await this.options.db.select().from(servers);
    const seen = new Set<string>();
    let restarted = 0;
    for (const server of rows) {
      const schedule = parseRestartSchedule(server.restartSchedule);
      if (schedule === null) continue;
      seen.add(server.id);
      const key = server.restartSchedule ?? '';
      let plan = this.plans.get(server.id);
      // a new or changed schedule waits for its next time; a restart missed while WorldFoundry was down is skipped
      if (plan === undefined || plan.key !== key) {
        const due = nextSlot(calendarOf(schedule), now);
        if (due === null) continue;
        plan = { due, key, warnMinutes: schedule.warnMinutes, warned: new Set() };
        this.plans.set(server.id, plan);
      }
      const online = this.options.manager.status(server.id).state === 'online';
      if (now >= plan.due) {
        const next = nextSlot(calendarOf(schedule), now);
        if (next !== null) this.plans.set(server.id, { due: next, key, warnMinutes: schedule.warnMinutes, warned: new Set() });
        else this.plans.delete(server.id);
        if (!online) continue;
        if (await this.restart(server)) restarted++;
        continue;
      }
      if (!online) continue;
      // every warning step that was reached since the last check counts as sent; only the latest is shown, so a
      // check that starts inside the window does not send an old "in 10 minutes"
      const left = plan.due - now;
      const warned = plan.warned;
      const reached = warnSteps(schedule.warnMinutes).filter((minutes) => !warned.has(minutes) && left <= minutes * 60_000);
      for (const minutes of reached) warned.add(minutes);
      if (reached.length > 0) await this.warn(server, Math.max(1, Math.ceil(left / 60_000)));
    }
    for (const id of this.plans.keys()) if (!seen.has(id)) this.plans.delete(id);
    return restarted;
  }

  private async warn(server: Server, minutes: number): Promise<void> {
    this.options.manager.announce(server.id, msg('SCHEDULED_RESTART_WARNING', { minutes }));
    const adapter = this.options.games.forServer(server);
    const command = adapter.announce?.(consoleSafe(warningText(minutes)));
    if (command === undefined) return;
    try {
      await this.options.manager.sendCommand(server.id, command);
    } catch (error) {
      this.logger.warn({ err: error, serverId: server.id }, 'The restart warning could not be sent to the game');
    }
  }

  private async restart(server: Server): Promise<boolean> {
    this.options.manager.announce(server.id, msg('SCHEDULED_RESTART'));
    try {
      await this.options.manager.restart(server.id);
      return true;
    } catch (error) {
      this.logger.error({ err: error, serverId: server.id }, 'The planned restart failed');
      return false;
    }
  }
}
