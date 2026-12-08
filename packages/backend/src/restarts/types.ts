// The planned restart times of a server, as stored in servers.restart_schedule; kept apart from the scheduler so the
// shared contract does not pull in the process manager.
import { z } from 'zod';
import { isTimeZone, MAX_TIMES_PER_DAY, normalizeTimes, TIME_OF_DAY } from '../backups/calendar.js';

export const MAX_WARN_MINUTES = 60;

export interface RestartSchedule {
  // "HH:MM", sorted, without duplicates
  times: string[];
  timeZone: string;
  // how many minutes before the restart the players are warned first; 0: no warning
  warnMinutes: number;
}

export const RestartScheduleSchema = z
  .object({
    times: z.array(z.string().regex(TIME_OF_DAY)).min(1).max(MAX_TIMES_PER_DAY),
    timeZone: z.string().refine(isTimeZone, { message: 'Unknown time zone.' }),
    warnMinutes: z.number().int().min(0).max(MAX_WARN_MINUTES),
  })
  .strict();

export function parseRestartSchedule(text: string | null): RestartSchedule | null {
  if (text === null) return null;
  try {
    const parsed = RestartScheduleSchema.safeParse(JSON.parse(text));
    return parsed.success ? { ...parsed.data, times: normalizeTimes(parsed.data.times) } : null;
  } catch {
    return null;
  }
}

export function serializeRestartSchedule(schedule: RestartSchedule | null): string | null {
  return schedule === null ? null : JSON.stringify({ ...schedule, times: normalizeTimes(schedule.times) });
}
