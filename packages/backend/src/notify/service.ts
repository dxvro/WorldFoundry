import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { NotificationEvent, NotificationFormat, NotificationLastResult, NotificationTargetView, ServerState } from '../contract.js';
import type { Db } from '../db/client.js';
import { servers } from '../db/schema.js';
import type { AppEvent, EventBus } from '../events/bus.js';
import { headlineOf } from '../diagnosis/headline.js';
import { AppError } from '../http/errors.js';
import { silentLogger, type Logger } from '../lib/logger.js';
import type { MessageParams } from '../messages.js';
import { SecretSettings, SecretUnreadableError, type SecretBox } from '../settings/secrets.js';
import { buildPlayerNotice, escapeDiscordText, maskWebhookUrl, MAX_RETRY_AFTER_MS, parseRetryAfterMs, requestFor, sanitizeUntrustedText, type Notice } from './format.js';

export { buildPlayerNotice, escapeDiscordText, maskWebhookUrl, MAX_RETRY_AFTER_MS, parseRetryAfterMs, requestFor, sanitizeUntrustedText, type Notice } from './format.js';

export const KEY_NOTIFICATIONS = 'notify.webhook';
export const MAX_NOTIFICATION_TARGETS = 10;
export const MAX_QUEUE_PER_TARGET = 100;
export const RETRY_DELAYS_MS: readonly number[] = [10_000, 60_000, 300_000];
export const PLAYER_BUNDLE_MS = 30_000;
const SEND_TIMEOUT_MS = 10_000;
// the same alert event of the same server is sent at most once in this time (a server that crashes again and again)
const REPEAT_MS = 60_000;
const LEGACY_TARGET_ID = 'default';

const LEGACY_NOTIFICATION_EVENTS = [
  'crash',
  'crashGaveUp',
  'backupFailed',
  'backupCopyFailed',
  'diskLow',
  'loginBlocked',
  'update',
  'modUpdates',
] as const;

// alerts added after the single webhook of the first versions
const ALERT_EVENTS = [...LEGACY_NOTIFICATION_EVENTS, 'backupBroken'] as const;

export const NOTIFICATION_EVENTS = [
  ...ALERT_EVENTS,
  'serverStarted',
  'serverStopped',
  'playerJoined',
  'playerLeft',
] as const satisfies readonly NotificationEvent[];

const RATE_LIMITED_EVENTS: ReadonlySet<NotificationEvent> = new Set(ALERT_EVENTS);

export const DEFAULT_EVENTS: Record<NotificationEvent, boolean> = {
  crash: true,
  crashGaveUp: true,
  backupFailed: true,
  backupCopyFailed: true,
  backupBroken: true,
  diskLow: true,
  loginBlocked: true,
  update: true,
  modUpdates: true,
  serverStarted: false,
  serverStopped: false,
  playerJoined: false,
  playerLeft: false,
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

const targetName = z
  .string()
  .regex(/^[^\u0000-\u001f\u007f]*$/, 'The name must not contain control characters.')
  .trim()
  .min(1)
  .max(60);

const formatField = z.enum(['discord', 'ntfy', 'json']);

const eventsField = z
  .object({
    crash: z.boolean(),
    crashGaveUp: z.boolean(),
    backupFailed: z.boolean(),
    backupCopyFailed: z.boolean(),
    backupBroken: z.boolean(),
    diskLow: z.boolean(),
    loginBlocked: z.boolean(),
    update: z.boolean(),
    modUpdates: z.boolean(),
    serverStarted: z.boolean(),
    serverStopped: z.boolean(),
    playerJoined: z.boolean(),
    playerLeft: z.boolean(),
  })
  .partial()
  .strict();

const serversField = z.array(z.string().min(1).max(64)).max(200).nullable();

export const CreateNotificationTargetSchema = z
  .object({
    name: targetName,
    format: formatField.default('discord'),
    url: httpUrl,
    enabled: z.boolean().default(true),
    events: eventsField.optional(),
    servers: serversField.default(null),
  })
  .strict();

export const UpdateNotificationTargetSchema = z
  .object({
    name: targetName,
    format: formatField,
    url: httpUrl,
    enabled: z.boolean(),
    events: eventsField,
    servers: serversField,
  })
  .partial()
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'No change was provided.' });

export type CreateNotificationTargetInput = z.input<typeof CreateNotificationTargetSchema>;
export type UpdateNotificationTargetInput = z.input<typeof UpdateNotificationTargetSchema>;

const LegacySettingsSchema = z
  .object({
    url: httpUrl.nullable(),
    format: formatField,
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
      .partial(),
  })
  .partial();

const StoredTargetSchema = z.object({
  id: z.string().min(1).max(64),
  name: targetName,
  format: formatField,
  url: httpUrl,
  enabled: z.boolean(),
  events: eventsField.optional(),
  servers: serversField.optional(),
});

interface StoredTarget {
  id: string;
  name: string;
  format: NotificationFormat;
  url: string;
  enabled: boolean;
  events: Record<NotificationEvent, boolean>;
  servers: string[] | null;
}

interface StoredV2 {
  version: 2;
  targets: StoredTarget[];
}

interface QueuedNotice {
  notice: Notice;
  retries: number;
}

interface TargetQueue {
  inFlight: QueuedNotice | null;
  waiting: QueuedNotice[];
  running: boolean;
  timer: NodeJS.Timeout | null;
  abort: AbortController | null;
  generation: number;
}

interface PlayerBundle {
  joined: string[];
  left: string[];
  timer: NodeJS.Timeout;
}

type DeliveryOutcome =
  | { ok: true; cancelled?: false }
  | { ok: false; cancelled: true }
  | { ok: false; cancelled?: false; retryable: boolean; error: string; status?: number; timedOut?: boolean; retryAfterMs: number | null };

export interface NotifyOptions {
  db: Db;
  bus: EventBus;
  logger?: Logger;
  fetch?: typeof fetch;
  now?: () => number;
  // encrypts the stored settings; without one they are stored as they are
  secrets?: SecretBox;
  // overrides for tests
  retryDelaysMs?: readonly number[];
  maxQueueSize?: number;
  playerBundleMs?: number;
  sendTimeoutMs?: number;
}

function legacyDefaultName(format: NotificationFormat): string {
  return format === 'discord' ? 'Discord' : format === 'ntfy' ? 'ntfy' : 'Webhook';
}

function mergeEvents(
  base: Record<NotificationEvent, boolean>,
  patch?: Partial<Record<NotificationEvent, boolean | undefined>>,
): Record<NotificationEvent, boolean> {
  if (patch === undefined) return { ...base };
  const next: Record<NotificationEvent, boolean> = { ...base };
  for (const key of NOTIFICATION_EVENTS) {
    const value = patch[key];
    if (value !== undefined) next[key] = value;
  }
  return next;
}

function matchesServer(target: StoredTarget, serverId: string | null): boolean {
  if (target.servers === null || serverId === null) return true;
  return target.servers.includes(serverId);
}

// Sends notifications to up to 10 webhooks (Discord, ntfy or JSON), each with its own event filter, optional server
// restriction, bounded FIFO queue and retry backoff. Failing webhooks never block each other or the application.
export class NotifyService {
  // webhook URLs carry tokens (Discord, ntfy), so the settings are stored encrypted via SecretBox
  private readonly settings: SecretSettings;
  private readonly logger: Logger;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly retryDelaysMs: readonly number[];
  private readonly maxQueueSize: number;
  private readonly playerBundleMs: number;
  private readonly sendTimeoutMs: number;
  private readonly lastSent = new Map<string, number>();
  private readonly lastResults = new Map<string, NotificationLastResult>();
  private readonly queues = new Map<string, TargetQueue>();
  private readonly targetCache = new Map<string, StoredTarget>();
  private readonly serverStates = new Map<string, ServerState>();
  private readonly serverPlayers = new Map<string, Set<string>>();
  private readonly playerBundles = new Map<string, PlayerBundle>();
  // per server, the mod updates already reported: the same list is not sent again after every search
  private readonly notifiedMods = new Map<string, string>();
  private unsubscribe: (() => void) | null = null;
  private notifiedVersion: string | null = null;
  private lastPhase: string | null = null;
  private stopped = false;
  private warnedUnreadable = false;
  private storageChain: Promise<void> = Promise.resolve();

  constructor(private readonly options: NotifyOptions) {
    this.settings = new SecretSettings(options.db, options.secrets ?? null);
    this.logger = options.logger ?? silentLogger;
    this.fetchFn = options.fetch ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;
    this.maxQueueSize = options.maxQueueSize ?? MAX_QUEUE_PER_TARGET;
    this.playerBundleMs = options.playerBundleMs ?? PLAYER_BUNDLE_MS;
    this.sendTimeoutMs = options.sendTimeoutMs ?? SEND_TIMEOUT_MS;
  }

  private withStorageLock<T>(task: () => Promise<T>): Promise<T> {
    const run = this.storageChain.then(task, task);
    this.storageChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private syncCache(targets: readonly StoredTarget[]): void {
    this.targetCache.clear();
    for (const target of targets) this.targetCache.set(target.id, target);
  }

  private async saveUnlocked(targets: readonly StoredTarget[]): Promise<void> {
    const payload: StoredV2 = { version: 2, targets: [...targets] };
    await this.settings.set(KEY_NOTIFICATIONS, JSON.stringify(payload));
    this.syncCache(targets);
  }

  // Loads targets, migrating the legacy single-webhook setting on read without loss.
  // When the secret key is missing/wrong, leaves the stored row untouched and returns an empty list.
  private async loadUnlocked(): Promise<{ targets: StoredTarget[]; unreadable: boolean }> {
    let raw: string | null;
    try {
      raw = await this.settings.get(KEY_NOTIFICATIONS);
    } catch (error) {
      if (!(error instanceof SecretUnreadableError)) throw error;
      if (!this.warnedUnreadable) {
        this.warnedUnreadable = true;
        this.logger.warn({}, 'Notification settings could not be decrypted with the key file.');
      }
      this.syncCache([]);
      return { targets: [], unreadable: true };
    }
    this.warnedUnreadable = false;
    if (raw === null) {
      this.syncCache([]);
      return { targets: [], unreadable: false };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.syncCache([]);
      return { targets: [], unreadable: false };
    }
    if (typeof parsed !== 'object' || parsed === null) {
      this.syncCache([]);
      return { targets: [], unreadable: false };
    }

    const record = parsed as Record<string, unknown>;
    if (Array.isArray(record['targets'])) {
      const targets: StoredTarget[] = [];
      for (const entry of record['targets'].slice(0, MAX_NOTIFICATION_TARGETS)) {
        const checked = StoredTargetSchema.safeParse(entry);
        if (!checked.success) continue;
        const data = checked.data;
        targets.push({
          id: data.id,
          name: data.name,
          format: data.format,
          url: data.url,
          enabled: data.enabled,
          events: mergeEvents(DEFAULT_EVENTS, data.events),
          servers: data.servers === undefined || data.servers === null ? null : [...new Set(data.servers)],
        });
      }
      this.syncCache(targets);
      return { targets, unreadable: false };
    }

    // Legacy single-webhook format: migrate on read, preserving URL and events with new optional events off
    const legacy = LegacySettingsSchema.safeParse(record);
    const targets: StoredTarget[] = [];
    if (legacy.success && legacy.data.url !== undefined && legacy.data.url !== null) {
      const format = legacy.data.format ?? 'discord';
      const migratedEvents: Record<NotificationEvent, boolean> = { ...DEFAULT_EVENTS };
      for (const key of LEGACY_NOTIFICATION_EVENTS) {
        const flag = legacy.data.events?.[key];
        if (flag !== undefined) migratedEvents[key] = flag;
      }
      targets.push({
        id: LEGACY_TARGET_ID,
        name: legacyDefaultName(format),
        format,
        url: legacy.data.url,
        enabled: true,
        events: migratedEvents,
        servers: null,
      });
    }
    await this.saveUnlocked(targets);
    return { targets, unreadable: false };
  }

  private async loadTargets(): Promise<StoredTarget[]> {
    return this.withStorageLock(async () => (await this.loadUnlocked()).targets);
  }

  private toView(target: StoredTarget): NotificationTargetView {
    const { host, hint } = maskWebhookUrl(target.url);
    const last = this.lastResults.get(target.id) ?? null;
    return {
      id: target.id,
      name: target.name,
      format: target.format,
      urlHost: host,
      urlHint: hint,
      enabled: target.enabled,
      events: { ...target.events },
      servers: target.servers === null ? null : [...target.servers],
      lastResult: last === null ? null : { ...last },
    };
  }

  async list(): Promise<NotificationTargetView[]> {
    const targets = await this.loadTargets();
    return targets.map((target) => this.toView(target));
  }

  async create(input: CreateNotificationTargetInput): Promise<NotificationTargetView> {
    return this.withStorageLock(async () => {
      const { targets } = await this.loadUnlocked();
      if (targets.length >= MAX_NOTIFICATION_TARGETS) {
        throw new AppError(409, 'NOTIFY_TARGET_LIMIT', `At most ${MAX_NOTIFICATION_TARGETS} notification targets can be configured.`, undefined, { max: MAX_NOTIFICATION_TARGETS });
      }
      const created: StoredTarget = {
        id: randomUUID(),
        name: input.name,
        format: input.format ?? 'discord',
        url: input.url,
        enabled: input.enabled ?? true,
        events: mergeEvents(DEFAULT_EVENTS, input.events),
        servers: input.servers === undefined || input.servers === null ? null : [...new Set(input.servers)],
      };
      await this.saveUnlocked([...targets, created]);
      return this.toView(created);
    });
  }

  async update(id: string, input: UpdateNotificationTargetInput): Promise<NotificationTargetView> {
    return this.withStorageLock(async () => {
      const { targets } = await this.loadUnlocked();
      const index = targets.findIndex((entry) => entry.id === id);
      const current = index === -1 ? undefined : targets[index];
      if (current === undefined) throw new AppError(404, 'NOTIFY_TARGET_NOT_FOUND', 'The notification target was not found.');
      const updated: StoredTarget = {
        id: current.id,
        name: input.name ?? current.name,
        format: input.format ?? current.format,
        url: input.url ?? current.url,
        enabled: input.enabled ?? current.enabled,
        events: mergeEvents(current.events, input.events),
        servers: input.servers === undefined ? current.servers : input.servers === null ? null : [...new Set(input.servers)],
      };
      const next = [...targets];
      next[index] = updated;
      await this.saveUnlocked(next);
      if (!updated.enabled) this.dropQueue(id);
      return this.toView(updated);
    });
  }

  async remove(id: string): Promise<void> {
    await this.withStorageLock(async () => {
      const { targets } = await this.loadUnlocked();
      const next = targets.filter((entry) => entry.id !== id);
      if (next.length === targets.length) throw new AppError(404, 'NOTIFY_TARGET_NOT_FOUND', 'The notification target was not found.');
      await this.saveUnlocked(next);
      this.dropQueue(id);
      this.lastResults.delete(id);
    });
  }

  // Removes a deleted server from every target's restriction list without ever turning a restriction into "all" (null).
  async forgetServer(serverId: string): Promise<void> {
    await this.withStorageLock(async () => {
      const { targets, unreadable } = await this.loadUnlocked();
      if (unreadable) return;
      let changed = false;
      const next = targets.map((target) => {
        if (target.servers === null || !target.servers.includes(serverId)) return target;
        changed = true;
        return { ...target, servers: target.servers.filter((id) => id !== serverId) };
      });
      if (changed) await this.saveUnlocked(next);
    });
  }

  start(): void {
    this.stopped = false;
    this.unsubscribe ??= this.options.bus.subscribe((event) => {
      this.onEvent(event);
    });
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const bundle of this.playerBundles.values()) clearTimeout(bundle.timer);
    this.playerBundles.clear();
    for (const targetId of [...this.queues.keys()]) this.dropQueue(targetId);
  }

  // Sends one immediate test message to a target (never queued or retried) and updates its lastResult.
  async test(id: string): Promise<{ sent: true; lastResult: NotificationLastResult }> {
    const targets = await this.loadTargets();
    const target = targets.find((entry) => entry.id === id);
    if (target === undefined) throw new AppError(404, 'NOTIFY_TARGET_NOT_FOUND', 'The notification target was not found.');
    const outcome = await this.deliverOnce(target, { event: 'test', serverId: null, serverName: null, text: 'Test message from WorldFoundry. Notifications work.' });
    if (outcome.cancelled === true) {
      throw new AppError(502, 'NOTIFY_FAILED', 'The webhook address could not be reached.');
    }
    const lastResult: NotificationLastResult = { at: this.now(), ok: outcome.ok, error: outcome.ok ? null : outcome.error };
    this.lastResults.set(target.id, lastResult);
    if (!outcome.ok) {
      const params: MessageParams | undefined = outcome.status !== undefined ? { status: outcome.status } : outcome.timedOut === true ? { reason: 'timeout' } : undefined;
      throw new AppError(502, 'NOTIFY_FAILED', outcome.error, undefined, params);
    }
    return { sent: true, lastResult };
  }

  private dropQueue(targetId: string): void {
    const queue = this.queues.get(targetId);
    if (queue === undefined) return;
    queue.generation += 1;
    if (queue.timer !== null) {
      clearTimeout(queue.timer);
      queue.timer = null;
    }
    queue.abort?.abort();
    queue.abort = null;
    queue.inFlight = null;
    queue.waiting.length = 0;
    queue.running = false;
    this.queues.delete(targetId);
  }

  private async serverName(serverId: string): Promise<string> {
    const row = (await this.options.db.select({ name: servers.name }).from(servers).where(eq(servers.id, serverId)))[0];
    return row?.name ?? serverId;
  }

  // Tracks state/player transitions synchronously so rapid bus events cannot race each other.
  private onEvent(event: AppEvent): void {
    if (this.stopped) return;
    if (event.type === 'server.changed') {
      if (event.reason === 'deleted') {
        this.serverStates.delete(event.serverId);
        this.serverPlayers.delete(event.serverId);
        this.notifiedMods.delete(event.serverId);
        const bundle = this.playerBundles.get(event.serverId);
        if (bundle !== undefined) {
          clearTimeout(bundle.timer);
          this.playerBundles.delete(event.serverId);
        }
        void this.forgetServer(event.serverId).catch((error: unknown) => this.logger.warn({ err: error }, 'Deleted server could not be removed from notification targets'));
      }
      return;
    }
    if (event.type === 'server.status') {
      const prevState = this.serverStates.get(event.serverId) ?? 'offline';
      this.serverStates.set(event.serverId, event.status.state);
      if (event.status.state === 'online') {
        if (prevState !== 'online') {
          void this.dispatchLifecycle(event.serverId, 'serverStarted').catch((error: unknown) => this.logger.warn({ err: error }, 'A notification could not be prepared'));
        }
        const prevPlayers = this.serverPlayers.get(event.serverId) ?? new Set<string>();
        const nextPlayers = new Set(event.status.players);
        this.serverPlayers.set(event.serverId, nextPlayers);
        for (const name of nextPlayers) {
          if (!prevPlayers.has(name)) this.queuePlayerEvent(event.serverId, 'joined', name);
        }
        for (const name of prevPlayers) {
          if (!nextPlayers.has(name)) this.queuePlayerEvent(event.serverId, 'left', name);
        }
      } else {
        // leaving online clears tracked players so stopping or crashing does not trigger false "player left" events
        this.serverPlayers.delete(event.serverId);
      }
      return;
    }
    if (event.type === 'server.stopped') {
      void this.dispatchLifecycle(event.serverId, 'serverStopped').catch((error: unknown) => this.logger.warn({ err: error }, 'A notification could not be prepared'));
      return;
    }
    if (event.type === 'update.state') {
      const state = event.state;
      const phase = state.phase;
      const previousPhase = this.lastPhase;
      this.lastPhase = phase;
      if (phase === 'failed' && previousPhase !== null && previousPhase !== 'failed') {
        void this.dispatchNotice({
          event: 'update',
          serverId: null,
          serverName: null,
          text: `The update of WorldFoundry failed${state.error === null ? '.' : `: ${state.error}`}`,
        }).catch((error: unknown) => this.logger.warn({ err: error }, 'A notification could not be prepared'));
        return;
      }
      const version = state.latest?.version ?? null;
      if (state.updateAvailable && version !== null && version !== this.notifiedVersion) {
        this.notifiedVersion = version;
        void this.dispatchNotice({
          event: 'update',
          serverId: null,
          serverName: null,
          text: `WorldFoundry ${version} is available (installed: ${state.currentVersion}).`,
        }).catch((error: unknown) => this.logger.warn({ err: error }, 'A notification could not be prepared'));
      }
      return;
    }
    if (event.type === 'mods.updates') {
      if (!event.ok) return;
      const list = [...event.projects].sort().join('\n');
      const previous = this.notifiedMods.get(event.serverId);
      this.notifiedMods.set(event.serverId, list);
      if (event.count === 0 || list === previous) return;
      void this.handle(event).catch((error: unknown) => this.logger.warn({ err: error }, 'A notification could not be prepared'));
      return;
    }
    void this.handle(event).catch((error: unknown) => this.logger.warn({ err: error }, 'A notification could not be prepared'));
  }

  private async dispatchLifecycle(serverId: string, event: 'serverStarted' | 'serverStopped'): Promise<void> {
    const targets = await this.loadTargets();
    const matching = targets.filter((target) => target.enabled && target.events[event] && matchesServer(target, serverId));
    if (matching.length === 0) return;
    const name = await this.serverName(serverId);
    const safeName = sanitizeUntrustedText(name, 120);
    const text = event === 'serverStarted' ? `Server "${safeName}" is online.` : `Server "${safeName}" stopped.`;
    const discordText =
      event === 'serverStarted' ? `Server "${escapeDiscordText(safeName)}" is online.` : `Server "${escapeDiscordText(safeName)}" stopped.`;
    const notice: Notice = { event, serverId, serverName: name, text, discordText };
    for (const target of matching) this.enqueue(target, notice);
  }

  private queuePlayerEvent(serverId: string, kind: 'joined' | 'left', name: string): void {
    if (this.stopped) return;
    let bundle = this.playerBundles.get(serverId);
    if (bundle === undefined) {
      const timer = setTimeout(() => {
        void this.flushPlayerBundle(serverId).catch((error: unknown) => this.logger.warn({ err: error }, 'Player notification bundle could not be sent'));
      }, this.playerBundleMs);
      timer.unref?.();
      bundle = { joined: [], left: [], timer };
      this.playerBundles.set(serverId, bundle);
    }
    const list = bundle[kind];
    if (!list.includes(name)) list.push(name);
  }

  private async flushPlayerBundle(serverId: string): Promise<void> {
    const bundle = this.playerBundles.get(serverId);
    if (bundle === undefined) return;
    clearTimeout(bundle.timer);
    this.playerBundles.delete(serverId);
    if (this.stopped || (bundle.joined.length === 0 && bundle.left.length === 0)) return;
    const targets = await this.loadTargets();
    const matching = targets.filter(
      (target) =>
        target.enabled &&
        matchesServer(target, serverId) &&
        ((target.events.playerJoined && bundle.joined.length > 0) || (target.events.playerLeft && bundle.left.length > 0)),
    );
    if (matching.length === 0) return;
    const name = await this.serverName(serverId);
    for (const target of matching) {
      const joined = target.events.playerJoined ? bundle.joined : [];
      const left = target.events.playerLeft ? bundle.left : [];
      if (joined.length === 0 && left.length === 0) continue;
      this.enqueue(target, buildPlayerNotice(serverId, name, joined, left));
    }
  }

  private async noticeOf(event: AppEvent): Promise<Notice | null> {
    switch (event.type) {
      case 'server.crashed': {
        const name = await this.serverName(event.serverId);
        const code = event.exitCode === null ? '' : ` (exit code ${event.exitCode})`;
        const text = `Server "${name}" crashed${code}.`;
        const cause = event.diagnosis?.causes[0];
        if (cause === undefined) return { event: 'crash', serverId: event.serverId, serverName: name, text };
        // the line can hold the name of a mod from the log
        const headline = headlineOf(cause);
        return { event: 'crash', serverId: event.serverId, serverName: name, text: `${text}\n${headline}`, discordText: `${text}\n${escapeDiscordText(headline)}` };
      }
      case 'server.crash-restart': {
        if (event.attempt !== null) return null;
        const name = await this.serverName(event.serverId);
        return {
          event: 'crashGaveUp',
          serverId: event.serverId,
          serverName: name,
          text: `Server "${name}" crashed ${event.max} times in a row and stays down. Please look at its console.`,
        };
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
      case 'backup.broken': {
        const name = await this.serverName(event.serverId);
        return { event: 'backupBroken', serverId: event.serverId, serverName: name, text: `The backup ${event.fileName} of "${name}" is broken: ${event.error} Please make a new backup.` };
      }
      case 'system.disk-low': {
        const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
        return {
          event: 'diskLow',
          serverId: null,
          serverName: null,
          text: `The disk of WorldFoundry is almost full: ${gb(event.freeBytes)} free of ${gb(event.totalBytes)}. Backups and worlds may fail to save.`,
        };
      }
      case 'auth.blocked':
        return {
          event: 'loginBlocked',
          serverId: null,
          serverName: null,
          text: `Too many failed sign-ins from ${event.ip}: this address is blocked for ${event.minutes} minutes. If that was not you, someone is guessing passwords.`,
        };
      case 'mods.updates': {
        if (!event.ok || event.count === 0) return null;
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
    if (notice === null) return;
    await this.dispatchNotice(notice);
  }

  private async dispatchNotice(notice: Notice): Promise<void> {
    if (this.stopped || notice.event === 'test') return;
    const { event } = notice;
    const targets = await this.loadTargets();
    const matching = targets.filter((target) => target.enabled && target.events[event] && matchesServer(target, notice.serverId));
    if (matching.length === 0) return;
    if (RATE_LIMITED_EVENTS.has(notice.event)) {
      const key = `${notice.event}:${notice.serverId ?? ''}`;
      const now = this.now();
      const last = this.lastSent.get(key);
      if (last !== undefined && now - last < REPEAT_MS) return;
      this.lastSent.set(key, now);
    }
    for (const target of matching) this.enqueue(target, notice);
  }

  private enqueue(target: StoredTarget, notice: Notice): void {
    if (this.stopped || !target.enabled) return;
    this.targetCache.set(target.id, target);
    let queue = this.queues.get(target.id);
    if (queue === undefined) {
      queue = { inFlight: null, waiting: [], running: false, timer: null, abort: null, generation: 0 };
      this.queues.set(target.id, queue);
    }
    if (queue.waiting.length >= this.maxQueueSize) {
      queue.waiting.shift();
    }
    queue.waiting.push({ notice, retries: 0 });
    if (!queue.running && queue.timer === null) {
      void this.pump(target.id);
    }
  }

  private async pump(targetId: string): Promise<void> {
    const queue = this.queues.get(targetId);
    if (queue === undefined || queue.running || this.stopped) return;
    queue.running = true;
    const gen = queue.generation;
    try {
      while (!this.stopped && queue.generation === gen) {
        const target = this.targetCache.get(targetId);
        if (target === undefined || !target.enabled) {
          this.dropQueue(targetId);
          return;
        }
        const item = queue.inFlight ?? queue.waiting.shift() ?? null;
        if (item === null) return;
        queue.inFlight = item;

        const abort = new AbortController();
        queue.abort = abort;
        const outcome = await this.deliverOnce(target, item.notice, abort.signal);
        if (queue.abort === abort) queue.abort = null;

        if (this.stopped || queue.generation !== gen || outcome.cancelled === true) return;

        this.lastResults.set(targetId, { at: this.now(), ok: outcome.ok, error: outcome.ok ? null : outcome.error });

        if (outcome.ok) {
          queue.inFlight = null;
          continue;
        }

        if (outcome.retryable && item.retries < this.retryDelaysMs.length) {
          const baseDelay = this.retryDelaysMs[item.retries] ?? this.retryDelaysMs[this.retryDelaysMs.length - 1] ?? 300_000;
          const delayMs = outcome.retryAfterMs ?? baseDelay;
          item.retries += 1;
          queue.timer = setTimeout(() => {
            if (queue.generation !== gen || this.stopped) return;
            queue.timer = null;
            void this.pump(targetId);
          }, delayMs);
          queue.timer.unref?.();
          return;
        }

        // the address can hold a secret (Discord): only target id, name and reason are logged
        this.logger.warn(
          { targetId: target.id, targetName: target.name, reason: outcome.error, event: item.notice.event },
          'The notification could not be sent',
        );
        queue.inFlight = null;
      }
    } finally {
      if (queue.generation === gen) queue.running = false;
    }
  }

  private async deliverOnce(target: StoredTarget, notice: Notice, cancelSignal?: AbortSignal): Promise<DeliveryOutcome> {
    const request = requestFor(target.format, notice, new Date(this.now()).toISOString());
    const timeoutController = new AbortController();
    const timeoutId = setTimeout(() => {
      timeoutController.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    }, this.sendTimeoutMs);
    timeoutId.unref?.();
    const signal = cancelSignal === undefined ? timeoutController.signal : AbortSignal.any([cancelSignal, timeoutController.signal]);
    let response: Response;
    try {
      response = await this.fetchFn(target.url, {
        method: 'POST',
        headers: request.headers,
        body: request.body,
        redirect: 'error',
        signal,
      });
    } catch {
      if (cancelSignal?.aborted === true) return { ok: false, cancelled: true };
      if (timeoutController.signal.aborted) {
        return { ok: false, retryable: true, timedOut: true, error: 'The webhook timed out.', retryAfterMs: null };
      }
      return { ok: false, retryable: true, error: 'The webhook address could not be reached.', retryAfterMs: null };
    } finally {
      clearTimeout(timeoutId);
    }
    if (cancelSignal?.aborted === true) return { ok: false, cancelled: true };
    void response.body?.cancel().catch(() => undefined);
    if (response.ok) return { ok: true };
    const status = response.status;
    const retryable = status === 429 || (status >= 500 && status < 600);
    const retryAfterMs = retryable ? parseRetryAfterMs(response.headers.get('retry-after'), this.now(), MAX_RETRY_AFTER_MS) : null;
    return { ok: false, retryable, status, error: `The webhook answered with status ${status}.`, retryAfterMs };
  }
}
