import { and, eq, isNotNull, or } from 'drizzle-orm';
import type { BackupDto, BackupSchedule } from '../contract.js';
import type { Db } from '../db/client.js';
import { backups, servers, type Server } from '../db/schema.js';
import type { EventBus } from '../events/bus.js';
import { AppError, errorMsg } from '../http/errors.js';
import type { KeyedLock } from '../lib/keyed-lock.js';
import type { Logger } from '../lib/logger.js';
import { msg } from '../messages.js';
import type { ProcessManager } from '../process/manager.js';
import { localDay, nextSlot, normalizeTimes, parseCalendar, systemTimeZone, type BackupCalendar } from './calendar.js';
import type { BackupCreator } from './create.js';
import type { BackupJobs } from './jobs.js';
import type { BackupLayouts } from './layouts.js';
import { failedPatch, type BackupRecords } from './records.js';
import type { BackupRetention } from './retention.js';
import type { BackupScheduleInput, BackupScheduleMode } from './schemas.js';
import { BUSY_STATES, whileRunningOf } from './server-state.js';
import { DEFAULT_LEVEL, newestChange } from './world.js';

// a scheduled backup that needs a restart waits this long at most while players are online
export const RESTART_POSTPONE_MAX_MS = 3 * 3_600_000;

function hasSchedule(server: Server): boolean {
  return server.backupIntervalHours !== null || parseCalendar(server.backupCalendar) !== null;
}

// when the next automatic backup is due (may lie in the past: then the scheduler starts it within a minute)
function dueAt(server: Server, lastAuto: number, now: number): number | null {
  // counted from the newer of the last automatic backup and the moment the schedule was set; never more than 40 days back
  const anchor = Math.max(lastAuto, server.backupScheduleSince?.getTime() ?? 0, now - 40 * 86_400_000);
  const calendar = parseCalendar(server.backupCalendar);
  if (calendar !== null) return nextSlot(calendar, anchor);
  if (server.backupIntervalHours !== null) return anchor + server.backupIntervalHours * 3_600_000;
  return null;
}

export interface BackupPlannerOptions {
  db: Db;
  bus: EventBus;
  manager: ProcessManager;
  lock: KeyedLock;
  layouts: BackupLayouts;
  records: BackupRecords;
  jobs: BackupJobs;
  creator: BackupCreator;
  retention: BackupRetention;
  logger: Logger;
  // a scheduled backup was made (or failed); it is checked from here
  onScheduled: (backup: BackupDto) => Promise<void>;
}

// The automatic backups: their settings, when the next one is due, and the run of those that are
export class BackupPlanner {
  // servers whose scheduled backup waits for the players to leave (announced once)
  private readonly postponed = new Set<string>();

  constructor(private readonly options: BackupPlannerOptions) {}

  private async lastAutomatic(serverId: string): Promise<number> {
    return (await this.options.records.newestAt(serverId, eq(backups.kind, 'auto')))?.getTime() ?? 0;
  }

  async schedule(server: Server, now = Date.now()): Promise<BackupSchedule> {
    const calendar = parseCalendar(server.backupCalendar);
    const mode: BackupScheduleMode = calendar !== null ? 'times' : server.backupIntervalHours !== null ? 'hours' : 'off';
    const due = mode === 'off' ? null : dueAt(server, await this.lastAutomatic(server.id), now);
    return {
      mode,
      intervalHours: server.backupIntervalHours,
      times: calendar?.times ?? [],
      everyDays: calendar?.everyDays ?? 1,
      timeZone: calendar?.timeZone ?? systemTimeZone(),
      keepLast: server.backupKeepLast,
      includeConfig: server.backupIncludeConfig,
      nextRunAt: due === null ? null : new Date(due).toISOString(),
    };
  }

  async setSchedule(serverId: string, input: BackupScheduleInput, now = Date.now()): Promise<BackupSchedule> {
    const server = await this.options.records.server(serverId);
    const current = parseCalendar(server.backupCalendar);
    const currentMode: BackupScheduleMode = current !== null ? 'times' : server.backupIntervalHours !== null ? 'hours' : 'off';
    // without an explicit mode the fields say which one is meant (older clients only send intervalHours)
    const mode: BackupScheduleMode =
      input.mode ??
      (input.intervalHours !== undefined
        ? input.intervalHours === null
          ? 'off'
          : 'hours'
        : input.times !== undefined || input.everyDays !== undefined
          ? 'times'
          : currentMode);

    let intervalHours: number | null = null;
    let calendar: BackupCalendar | null = null;
    if (mode === 'hours') {
      intervalHours = input.intervalHours ?? server.backupIntervalHours;
      if (intervalHours === null) throw new AppError(422, 'VALIDATION_ERROR', 'Please choose how many hours lie between two backups.');
    } else if (mode === 'times') {
      const times = input.times ?? current?.times;
      if (times === undefined) throw new AppError(422, 'VALIDATION_ERROR', 'Please enter at least one time of day.');
      const timeZone = input.timeZone ?? current?.timeZone ?? systemTimeZone();
      const next = { times: normalizeTimes(times), everyDays: input.everyDays ?? current?.everyDays ?? 1, timeZone };
      const same =
        current !== null && current.everyDays === next.everyDays && current.timeZone === next.timeZone && current.times.join(',') === next.times.join(',');
      // a changed calendar starts its cycle today; an unchanged one keeps its day so "every 3 days" does not move
      calendar = same ? current : { ...next, anchorDay: localDay(now, timeZone) };
    }
    const scheduleChanged = mode !== currentMode || intervalHours !== server.backupIntervalHours || JSON.stringify(calendar) !== JSON.stringify(current);
    const keepLowered = input.keepLast !== undefined && input.keepLast < server.backupKeepLast;

    await this.options.db.transaction((tx) =>
      tx
        .update(servers)
        .set({
          backupIntervalHours: intervalHours,
          backupCalendar: calendar === null ? null : JSON.stringify(calendar),
          ...(input.keepLast === undefined ? {} : { backupKeepLast: input.keepLast }),
          ...(input.includeConfig === undefined ? {} : { backupIncludeConfig: input.includeConfig }),
          // the schedule counts from the moment it was set
          ...(scheduleChanged ? { backupScheduleSince: new Date(now) } : {}),
          updatedAt: new Date(),
        })
        .where(eq(servers.id, serverId)),
    );
    // fewer copies to keep: the oldest automatic backups go at once, not only after the next backup
    if (keepLowered) await this.options.lock.run(serverId, () => this.options.retention.pruneAutomatic(serverId));
    this.options.bus.emit({ type: 'server.changed', serverId, reason: 'updated' });
    return this.schedule(await this.options.records.server(serverId), now);
  }

  // One pass of the scheduler: starts every backup that is due, one after the other
  async runDue(now = Date.now()): Promise<number> {
    const { manager, lock, jobs, retention } = this.options;
    const rows = await this.options.db
      .select()
      .from(servers)
      .where(and(eq(servers.installState, 'installed'), or(isNotNull(servers.backupIntervalHours), isNotNull(servers.backupCalendar))));
    let started = 0;
    for (const server of rows) {
      if (jobs.stopping) break;
      // a server whose world is being reset has its turn in a later pass
      if (jobs.isRunning(server.id) || lock.isClaimed(server.id) || !hasSchedule(server)) continue;
      const due = dueAt(server, await this.lastAutomatic(server.id), now);
      if (due === null || now < due) continue;
      const status = manager.status(server.id);
      const state = status.state;
      if (BUSY_STATES.has(state)) continue;
      try {
        if (state !== 'online' && !(await this.changedSinceLastBackup(server))) {
          if (lock.isClaimed(server.id)) continue;
          await this.options.db.transaction((tx) => tx.update(servers).set({ backupScheduleSince: new Date(now) }).where(eq(servers.id, server.id)));
          continue;
        }
        // a backup that restarts the server waits while players are online, but not longer than RESTART_POSTPONE_MAX_MS
        if (state === 'online' && whileRunningOf(await this.options.layouts.checked(server)) === 'restart') {
          const playing = status.players.length > 0 || (status.playerCount ?? 0) > 0;
          if (playing && now - due < RESTART_POSTPONE_MAX_MS) {
            if (!this.postponed.has(server.id)) manager.announce(server.id, msg('BACKUP_POSTPONED_PLAYERS'));
            this.postponed.add(server.id);
            continue;
          }
        }
        this.postponed.delete(server.id);
        if (lock.isClaimed(server.id)) continue;
        await lock.run(server.id, () => retention.makeRoomForAutomatic(server));
        const backup = await this.options.creator.startAndWait(server.id, 'auto', { restart: true });
        started++;
        await lock.run(server.id, () => retention.pruneAutomatic(server.id));
        await this.options.onScheduled(backup);
      } catch (error) {
        // a reset or another task that holds the server (a world import) began in between: the backup stays due
        if (error instanceof AppError && (error.code === 'WORLD_RESET_IN_PROGRESS' || error.code === 'SERVER_BUSY')) continue;
        // already recorded and announced by the writer; a failure before that (nothing to save yet) is only logged
        this.options.logger.warn({ serverId: server.id, err: error }, 'Scheduled backup was not run');
        // unlike a world that does not exist yet, this does not pass by itself: the list of backups has to show it
        if (error instanceof AppError && error.code === 'SERVER_FILE_OUTSIDE') await this.recordRefusal(server, error).catch(() => undefined);
        await this.options.db
          .transaction((tx) => tx.update(servers).set({ backupScheduleSince: new Date(now) }).where(eq(servers.id, server.id)))
          .catch(() => undefined);
      }
    }
    return started;
  }

  private async recordRefusal(server: Server, error: AppError): Promise<void> {
    const { records } = this.options;
    const failure = errorMsg(error, msg('BACKUP_UNEXPECTED'));
    this.options.manager.announce(server.id, msg('BACKUP_FAILED_REASON', { reason: failure }));
    // the refused file can be the very one that names the world (server.properties)
    const level = await this.options.layouts.describe(server).then(
      (layout) => layout.levelName,
      () => DEFAULT_LEVEL,
    );
    await records.settle(await records.insert(server, 'auto', server.backupIncludeConfig, null, level), failedPatch(failure, new Date()));
  }

  private async changedSinceLastBackup(server: Server): Promise<boolean> {
    const last = await this.options.records.newestAt(server.id, eq(backups.status, 'ok'));
    if (last === null) return true;
    const layout = await this.options.layouts.checked(server).catch(() => null);
    if (layout === null) return true;
    return (await newestChange(layout.root, layout.levelName, layout.worlds)) > last.getTime();
  }
}
