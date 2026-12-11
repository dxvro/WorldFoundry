import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { NotificationEvent, NotificationSettings } from '../contract.js';
import type { Db } from '../db/client.js';
import { servers } from '../db/schema.js';
import type { AppEvent, EventBus } from '../events/bus.js';
import { AppError } from '../http/errors.js';
import { silentLogger, type Logger } from '../lib/logger.js';
import { SecretSettings, SecretUnreadableError, type SecretBox } from '../settings/secrets.js';

export const KEY_NOTIFICATIONS = 'notify.webhook';
export const NOTIFICATION_EVENTS = ['crash', 'crashGaveUp', 'backupFailed', 'backupCopyFailed', 'diskLow', 'loginBlocked', 'update', 'modUpdates'] as const satisfies readonly NotificationEvent[];
const SEND_TIMEOUT_MS = 10_000;
// the same event of the same server is sent at most once in this time (a server that crashes again and again)
const REPEAT_MS = 60_000;

const DEFAULT_SETTINGS: NotificationSettings = {
  url: null,
  format: 'discord',
  events: { crash: true, crashGaveUp: true, backupFailed: true, backupCopyFailed: true, diskLow: true, loginBlocked: true, update: true, modUpdates: true },
};

const httpUrl = z
  .string()
  .trim()
  .max(2000)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (url.protocol === 'https:' || url.protocol === 'http:') && url.hostname !== '';
    } catch {
      return false;
    }
  }, 'Please enter an http(s) address.');

export const NotificationSettingsSchema = z
  .object({
    url: httpUrl.nullable(),
    format: z.enum(['discord', 'ntfy', 'json']),
    events: z
      .object({
        crash: z.boolean(),
        crashGaveUp: z.boolean(),
        backupFailed: z.boolean(),
        backupCopyFailed: z.boolean(),
        diskLow: z.boolean(),
        loginBlocked: z.boolean(),
        update: z.boolean(),
        modUpdates: z.boolean(),
      })
      .partial()
      .strict(),
  })
  .partial()
  .strict();

export type NotificationSettingsInput = z.infer<typeof NotificationSettingsSchema>;

export interface Notice {
  event: NotificationEvent | 'test';
  serverId: string | null;
  serverName: string | null;
  text: string;
}

export interface NotifyOptions {
  db: Db;
  bus: EventBus;
  logger?: Logger;
  fetch?: typeof fetch;
  now?: () => number;
  // encrypts the stored settings; without one they are stored as they are
  secrets?: SecretBox;
}

// Sends what a person running servers around the clock wants to hear about to one webhook: Discord, ntfy or any
// address that takes JSON. Off until an address is saved; a failing webhook is logged and never stops anything else.
export class NotifyService {
  // the webhook address carries a token (Discord), so the settings are kept encrypted
  private readonly settings: SecretSettings;
  private readonly logger: Logger;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly lastSent = new Map<string, number>();
  private unsubscribe: (() => void) | null = null;
  private notifiedVersion: string | null = null;
  // per server, the mod updates already reported: the same list is not sent again after every search
  private readonly notifiedMods = new Map<string, string>();
  private lastPhase: string | null = null;

  constructor(private readonly options: NotifyOptions) {
    this.settings = new SecretSettings(options.db, options.secrets ?? null);
    this.logger = options.logger ?? silentLogger;
    this.fetchFn = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async get(): Promise<NotificationSettings> {
    let stored: Partial<NotificationSettings> | null;
    try {
      stored = await this.settings.getJson<Partial<NotificationSettings>>(KEY_NOTIFICATIONS);
    } catch (error) {
      // the key file is gone: the address has to be entered again
      if (!(error instanceof SecretUnreadableError)) throw error;
      stored = null;
    }
    const parsed = NotificationSettingsSchema.safeParse(stored ?? {});
    const value = parsed.success ? parsed.data : {};
    return { url: value.url ?? null, format: value.format ?? DEFAULT_SETTINGS.format, events: { ...DEFAULT_SETTINGS.events, ...value.events } };
  }

  async set(input: NotificationSettingsInput): Promise<NotificationSettings> {
    const current = await this.get();
    const next: NotificationSettings = {
      url: input.url === undefined ? current.url : input.url === null || input.url === '' ? null : input.url,
      format: input.format ?? current.format,
      events: { ...current.events, ...input.events },
    };
    await this.settings.set(KEY_NOTIFICATIONS, JSON.stringify(next));
    return next;
  }

  start(): void {
    this.unsubscribe ??= this.options.bus.subscribe((event) => {
      void this.handle(event).catch((error: unknown) => this.logger.warn({ err: error }, 'A notification could not be prepared'));
    });
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  // A test message with the saved settings; throws with the reason when the webhook does not take it
  async test(): Promise<void> {
    const settings = await this.get();
    if (settings.url === null) throw new AppError(409, 'NOTIFY_NOT_CONFIGURED', 'Please save a webhook address first.');
    await this.send(settings, { event: 'test', serverId: null, serverName: null, text: 'Test message from WorldFoundry. Notifications work.' });
  }

  private async serverName(serverId: string): Promise<string> {
    const row = (await this.options.db.select({ name: servers.name }).from(servers).where(eq(servers.id, serverId)))[0];
    return row?.name ?? serverId;
  }

  // what an event means for the person, or null when it is nothing to report
  private async noticeOf(event: AppEvent): Promise<Notice | null> {
    switch (event.type) {
      case 'server.crashed': {
        const name = await this.serverName(event.serverId);
        const code = event.exitCode === null ? '' : ` (exit code ${event.exitCode})`;
        return { event: 'crash', serverId: event.serverId, serverName: name, text: `Server "${name}" crashed${code}.` };
      }
      case 'server.crash-restart': {
        if (event.attempt !== null) return null;
        const name = await this.serverName(event.serverId);
        return { event: 'crashGaveUp', serverId: event.serverId, serverName: name, text: `Server "${name}" crashed ${event.max} times in a row and stays down. Please look at its console.` };
      }
      case 'backup.changed': {
        if (event.status !== 'failed') return null;
        const name = await this.serverName(event.serverId);
        const reason = event.error === null ? '' : `: ${event.error}`;
        return { event: 'backupFailed', serverId: event.serverId, serverName: name, text: `The ${event.kind === 'auto' ? 'scheduled ' : ''}backup of "${name}" failed${reason}` };
      }
      case 'backup.copy-failed': {
        const name = await this.serverName(event.serverId);
        return { event: 'backupCopyFailed', serverId: event.serverId, serverName: name, text: `The backup of "${name}" could not be copied to the backup target: ${event.error}` };
      }
      case 'system.disk-low': {
        const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
        return { event: 'diskLow', serverId: null, serverName: null, text: `The disk of WorldFoundry is almost full: ${gb(event.freeBytes)} free of ${gb(event.totalBytes)}. Backups and worlds may fail to save.` };
      }
      case 'auth.blocked':
        return { event: 'loginBlocked', serverId: null, serverName: null, text: `Too many failed sign-ins from ${event.ip}: this address is blocked for ${event.minutes} minutes. If that was not you, someone is guessing passwords.` };
      case 'update.state': {
        const state = event.state;
        const phase = state.phase;
        const previousPhase = this.lastPhase;
        this.lastPhase = phase;
        if (phase === 'failed' && previousPhase !== null && previousPhase !== 'failed') {
          return { event: 'update', serverId: null, serverName: null, text: `The update of WorldFoundry failed${state.error === null ? '.' : `: ${state.error}`}` };
        }
        const version = state.latest?.version ?? null;
        if (state.updateAvailable && version !== null && version !== this.notifiedVersion) {
          this.notifiedVersion = version;
          return { event: 'update', serverId: null, serverName: null, text: `WorldFoundry ${version} is available (installed: ${state.currentVersion}).` };
        }
        return null;
      }
      case 'mods.updates': {
        if (!event.ok) return null;
        const list = [...event.projects].sort().join('\n');
        const previous = this.notifiedMods.get(event.serverId);
        this.notifiedMods.set(event.serverId, list);
        if (event.count === 0 || list === previous) return null;
        const name = await this.serverName(event.serverId);
        const shown = event.projects.slice(0, 10).join(', ');
        const more = event.projects.length > 10 ? ` and ${event.projects.length - 10} more` : '';
        return {
          event: 'modUpdates',
          serverId: event.serverId,
          serverName: name,
          text: `${event.count} mod update(s) for "${name}": ${shown}${more}. They can be installed on the Mods page.`,
        };
      }
      default:
        return null;
    }
  }

  private async handle(event: AppEvent): Promise<void> {
    const notice = await this.noticeOf(event);
    if (notice === null || notice.event === 'test') return;
    const settings = await this.get();
    if (settings.url === null || !settings.events[notice.event]) return;
    const key = `${notice.event}:${notice.serverId ?? ''}`;
    const now = this.now();
    const last = this.lastSent.get(key);
    if (last !== undefined && now - last < REPEAT_MS) return;
    this.lastSent.set(key, now);
    await this.send(settings, notice).catch((error: unknown) => {
      // the address can hold a secret (Discord): only the reason is logged
      this.logger.warn({ reason: error instanceof Error ? error.message : String(error), event: notice.event }, 'The notification could not be sent');
    });
  }

  private async send(settings: NotificationSettings, notice: Notice): Promise<void> {
    const url = settings.url as string;
    const request = requestFor(settings.format, notice, new Date(this.now()).toISOString());
    let response: Response;
    try {
      response = await this.fetchFn(url, { method: 'POST', headers: request.headers, body: request.body, redirect: 'error', signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
    } catch {
      throw new AppError(502, 'NOTIFY_FAILED', 'The webhook address could not be reached.');
    }
    if (!response.ok) {
      throw new AppError(502, 'NOTIFY_FAILED', `The webhook answered with status ${response.status}.`, undefined, { status: response.status });
    }
  }
}

export function requestFor(format: NotificationSettings['format'], notice: Notice, time: string): { headers: Record<string, string>; body: string } {
  switch (format) {
    case 'discord':
      return { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'WorldFoundry', content: notice.text, allowed_mentions: { parse: [] } }) };
    case 'ntfy':
      return {
        headers: { 'Content-Type': 'text/plain; charset=utf-8', Title: 'WorldFoundry', Tags: notice.event === 'update' || notice.event === 'modUpdates' || notice.event === 'test' ? 'information_source' : 'warning' },
        body: notice.text,
      };
    case 'json':
      return {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'worldfoundry', event: notice.event, serverId: notice.serverId, serverName: notice.serverName, text: notice.text, time }),
      };
  }
}
