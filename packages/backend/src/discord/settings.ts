import { inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { appSettings, servers } from '../db/schema.js';
import { AppError } from '../http/errors.js';
import { sanitizeUntrustedText } from '../notify/format.js';
import { SecretSettings, type SecretBox } from '../settings/secrets.js';
import { SettingsStore } from '../settings/store.js';

export const KEY_DISCORD_TOKEN = 'discord.token';
export const KEY_DISCORD_CONFIG = 'discord.config';
export const MAX_PEOPLE = 50;

// Ids are 64-bit numbers and always strings (https://docs.discord.com/developers/reference, "Snowflakes")
export const snowflake = z.string().regex(/^[1-9]\d{14,19}$/, 'This is not a Discord id. It has 15 to 20 digits.');

const PersonSchema = z.object({
  userId: snowflake,
  name: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .transform((name) => sanitizeUntrustedText(name, 40)),
  access: z.enum(['view', 'start', 'manage']),
  servers: z
    .array(z.string().min(1).max(100))
    .max(500)
    .transform((ids) => [...new Set(ids)]),
});

const PeopleSchema = z
  .array(PersonSchema)
  .max(MAX_PEOPLE)
  .refine((people) => new Set(people.map((person) => person.userId)).size === people.length, 'The same Discord user is in the list twice.');

export const DiscordBotUpdateSchema = z.object({
  // the message must not repeat the value
  token: z
    .string()
    .max(300)
    .transform((value) => value.trim())
    .pipe(z.string().regex(/^[A-Za-z0-9._-]{50,200}$/, 'This does not look like the token of a Discord bot.'))
    .optional(),
  applicationId: snowflake.optional(),
  guildId: snowflake.optional(),
  enabled: z.boolean().optional(),
  announceStarts: z.boolean().optional(),
  people: PeopleSchema.optional(),
});

const ConfigSchema = z.object({
  applicationId: snowflake.nullable(),
  guildId: snowflake.nullable(),
  enabled: z.boolean(),
  announceStarts: z.boolean(),
  people: PeopleSchema,
});

export type DiscordConfig = z.infer<typeof ConfigSchema>;

const EMPTY: DiscordConfig = { applicationId: null, guildId: null, enabled: false, announceStarts: false, people: [] };

// What a change found: the settings and the token from before it (null when there was none or it cannot be read)
export interface DiscordBefore {
  before: DiscordConfig;
  oldToken: string | null;
}

export const incomplete = (): AppError =>
  new AppError(422, 'DISCORD_INCOMPLETE', 'The Discord bot needs its token, the application id and the id of the Discord server first.');

// Token (encrypted with the key file) and rights (plain) in app_settings. Nothing is cached: a right that was taken away
// is gone for the very next command.
export class DiscordSettings {
  private readonly plain: SettingsStore;
  private readonly secret: SecretSettings;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly db: Db,
    secrets: SecretBox | null,
  ) {
    this.plain = new SettingsStore(db);
    this.secret = new SecretSettings(db, secrets);
  }

  // Rights to servers that no longer exist are left out. Damaged settings count as "switched off, nobody".
  async load(): Promise<DiscordConfig> {
    const parsed = ConfigSchema.safeParse(await this.plain.getJson<unknown>(KEY_DISCORD_CONFIG));
    if (!parsed.success) return { ...EMPTY };
    return this.withoutDeleted(parsed.data);
  }

  // throws SecretUnreadableError when it cannot be decrypted
  token(): Promise<string | null> {
    return this.secret.get(KEY_DISCORD_TOKEN);
  }

  async hasToken(): Promise<boolean> {
    return (await this.plain.get(KEY_DISCORD_TOKEN)) !== null;
  }

  update(input: z.infer<typeof DiscordBotUpdateSchema>): Promise<DiscordBefore & { after: DiscordConfig }> {
    return this.exclusive(async () => {
      const { before, oldToken } = await this.current();
      const after = await this.withoutDeleted({
        applicationId: input.applicationId ?? before.applicationId,
        guildId: input.guildId ?? before.guildId,
        enabled: input.enabled ?? before.enabled,
        announceStarts: input.announceStarts ?? before.announceStarts,
        people: input.people ?? before.people,
      });
      if (after.enabled && (after.applicationId === null || after.guildId === null || (input.token === undefined && !(await this.hasToken())))) throw incomplete();
      if (input.token !== undefined) await this.secret.set(KEY_DISCORD_TOKEN, input.token);
      await this.plain.set(KEY_DISCORD_CONFIG, JSON.stringify(after));
      return { before, oldToken, after };
    });
  }

  // token and rights go in one transaction
  clear(): Promise<DiscordBefore> {
    return this.exclusive(async () => {
      const found = await this.current();
      await this.db.transaction((tx) => tx.delete(appSettings).where(inArray(appSettings.key, [KEY_DISCORD_TOKEN, KEY_DISCORD_CONFIG])));
      return found;
    });
  }

  forgetServer(serverId: string): Promise<void> {
    return this.exclusive(async () => {
      const parsed = ConfigSchema.safeParse(await this.plain.getJson<unknown>(KEY_DISCORD_CONFIG));
      if (!parsed.success || !parsed.data.people.some((person) => person.servers.includes(serverId))) return;
      const people = parsed.data.people.map((person) => ({ ...person, servers: person.servers.filter((id) => id !== serverId) }));
      await this.plain.set(KEY_DISCORD_CONFIG, JSON.stringify({ ...parsed.data, people }));
    });
  }

  // only inside exclusive(), or the two could belong to different changes
  private async current(): Promise<DiscordBefore> {
    return { before: await this.load(), oldToken: await this.token().catch(() => null) };
  }

  private async withoutDeleted(config: DiscordConfig): Promise<DiscordConfig> {
    if (config.people.length === 0) return config;
    const existing = new Set((await this.db.select({ id: servers.id }).from(servers)).map((row) => row.id));
    return { ...config, people: config.people.map((person) => ({ ...person, servers: person.servers.filter((id) => existing.has(id)) })) };
  }

  // one change at a time: each one reads, merges and writes
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task);
    this.tail = result.catch(() => undefined);
    return result;
  }
}
