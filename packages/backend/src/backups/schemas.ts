import { z } from 'zod';
import { stripControlChars } from '../servers/schemas.js';
import { MAX_EVERY_DAYS, MAX_TIMES_PER_DAY, TIME_OF_DAY, isTimeZone } from './calendar.js';

export const BACKUP_SCHEDULE_MODES = ['off', 'hours', 'times'] as const;
export type BackupScheduleMode = (typeof BACKUP_SCHEDULE_MODES)[number];

export const BackupScheduleSchema = z
  .object({
    // off; every n hours; at set times of day (every day or every n days)
    mode: z.enum(BACKUP_SCHEDULE_MODES),
    intervalHours: z.number().int().min(1).max(24 * 30).nullable(),
    times: z.array(z.string().regex(TIME_OF_DAY, 'Times must look like 03:00.')).min(1).max(MAX_TIMES_PER_DAY),
    everyDays: z.number().int().min(1).max(MAX_EVERY_DAYS),
    timeZone: z.string().max(64).refine(isTimeZone, 'Unknown time zone.'),
    keepLast: z.number().int().min(1).max(100),
    includeConfig: z.boolean(),
  })
  .partial()
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'No setting was provided.' });

export type BackupScheduleInput = z.infer<typeof BackupScheduleSchema>;

export const BACKUP_NOTE_MAX = 200;

const BackupNoteSchema = z
  .string()
  .max(2000)
  .transform((value) => {
    const clean = stripControlChars(value).trim();
    return clean === '' ? null : clean;
  })
  .refine((value) => value === null || value.length <= BACKUP_NOTE_MAX, {
    message: `The note must be at most ${BACKUP_NOTE_MAX} characters long.`,
  });

// restart: a running server of a game without a save command may be stopped for the backup and started again
export const CreateBackupSchema = z
  .object({
    includeConfig: z.boolean().optional(),
    restart: z.boolean().optional(),
    note: BackupNoteSchema.nullable().optional(),
  })
  .strict();

export const UpdateBackupNoteSchema = z
  .object({
    note: BackupNoteSchema.nullable(),
  })
  .strict();
