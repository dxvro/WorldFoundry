import { z } from 'zod';
import { LOADERS } from '../db/enums.js';
import { GAME_IDS } from '../games/types.js';
import { RestartScheduleSchema } from '../restarts/types.js';

export const MIN_RAM_MB = 256;
export const MIN_IDLE_STOP_MINUTES = 5;
export const MAX_IDLE_STOP_MINUTES = 1440;

// Control characters (U+0000-U+001F, U+007F) are never allowed in server names, which travel into launch options and configs
export const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
export const stripControlChars = (value: string): string => value.replace(/[\u0000-\u001f\u007f]/g, '');

export const ServerNameSchema = z
  .string()
  .regex(/^[^\u0000-\u001f\u007f]*$/, 'The server name must not contain control characters.')
  .trim()
  .min(1)
  .max(60);

const ramField = z.number().int().min(MIN_RAM_MB).max(4_194_304);

const serverFields = {
  name: ServerNameSchema,
  // defaults to Minecraft, the only game of the first versions of the API
  game: z.enum(GAME_IDS).optional(),
  loader: z.enum(LOADERS),
  mcVersion: z.string().trim().min(1).max(64),
  loaderVersion: z.string().trim().min(1).max(64).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  minRamMb: ramField.optional(),
  maxRamMb: ramField.optional(),
  eulaAccepted: z.boolean().optional(),
};

// a server with a loader and versions chosen by hand (also the new server of a world import)
export const ManualServerSchema = z.object(serverFields).strict();

export const CreateServerSchema = z
  .object({
    ...serverFields,
    // loader and versions come from the pack when `modpack` is given
    loader: serverFields.loader.optional(),
    mcVersion: serverFields.mcVersion.optional(),
    // a Modrinth modpack: its loader, versions and files are installed with the server
    modpack: z
      .object({
        projectId: z.string().trim().regex(/^[A-Za-z0-9]{1,64}$/),
        versionId: z.string().trim().regex(/^[A-Za-z0-9]{1,64}$/),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((value) => value.modpack !== undefined || (value.loader !== undefined && value.mcVersion !== undefined), {
    message: 'A loader and a Minecraft version, or a modpack, are required.',
  });

// update of the installed program of a game server in its folder
export const ProgramUpdateSchema = z.object({ backup: z.boolean().default(true) }).strict();

export const UpdateServerSchema = z
  .object({
    name: ServerNameSchema,
    minRamMb: ramField,
    maxRamMb: ramField,
    javaPath: z.string().trim().min(1).max(1024).nullable(),
    useAikarFlags: z.boolean(),
    extraJvmArgs: z.string().max(2000),
    eulaAccepted: z.boolean(),
    autoStart: z.boolean(),
    restartOnCrash: z.boolean(),
    restartSchedule: RestartScheduleSchema.nullable(),
    // minutes online with zero players before auto-stop; null turns it off
    idleStopMinutes: z.number().int().min(MIN_IDLE_STOP_MINUTES).max(MAX_IDLE_STOP_MINUTES).nullable(),
    // Linux only; null removes the limit
    memoryLimitMb: z.number().int().min(256).max(4 * 1024 * 1024).nullable(),
    cpuLimitPercent: z.number().int().min(10).max(100 * 1024).nullable(),
    // isolation on or off for this server; null follows the general setting
    sandbox: z.boolean().nullable(),
  })
  .partial()
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'No change was provided.' });

export type CreateServerInput = z.infer<typeof CreateServerSchema>;
export type ManualServerInput = z.infer<typeof ManualServerSchema>;
export type UpdateServerInput = z.infer<typeof UpdateServerSchema>;
