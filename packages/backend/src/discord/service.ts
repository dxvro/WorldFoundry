import type { ActivityLog } from '../activity/log.js';
import type { DiscordBotState, DiscordBotView, DiscordProblem, DiscordTestResult } from '../contract.js';
import type { Db } from '../db/client.js';
import { servers } from '../db/schema.js';
import type { EventBus } from '../events/bus.js';
import { AppError } from '../http/errors.js';
import type { Logger } from '../lib/logger.js';
import { sanitizeUntrustedText } from '../notify/format.js';
import type { ProcessManager } from '../process/manager.js';
import type { SecretBox } from '../settings/secrets.js';
import type { z } from 'zod';
import { COMMANDS } from './commands.js';
import { DiscordGateway, GATEWAY_TIMINGS, type GatewaySocket, type GatewayTimings } from './gateway.js';
import { InteractionHandler } from './interactions.js';
import { DiscordProblemError } from './problem.js';
import { DiscordRest } from './rest.js';
import { DiscordSettings, incomplete, type DiscordBotUpdateSchema, type DiscordConfig } from './settings.js';

const OFF: DiscordBotState = { phase: 'off', botName: null, problem: null, retryAt: null };
// how long the shutdown waits for commands that are being answered, registered or removed
const DRAIN_MS = 2_000;
// and after that for the calls it has aborted
const ABORT_MS = 500;

export interface DiscordBotOptions {
  db: Db;
  bus: EventBus;
  manager: ProcessManager;
  activity: ActivityLog;
  secrets: SecretBox | null;
  logger: Logger;
  // tests: a fake Discord; nothing in the tests reaches the real one
  fetch?: typeof fetch;
  connect?: (address: string) => GatewaySocket;
  timings?: Partial<GatewayTimings>;
  now?: () => number;
  clock?: () => number;
  random?: () => number;
}

interface Running {
  gateway: DiscordGateway;
  rest: DiscordRest;
}

// The address that adds the bot to a Discord server: only the two scopes, no permissions
// https://docs.discord.com/developers/topics/oauth2 ("Bot Authorization Flow")
export const inviteUrl = (applicationId: string): string =>
  `https://discord.com/oauth2/authorize?client_id=${applicationId}&scope=bot+applications.commands&permissions=0`;

// The Discord bot: friends on the owner's list see, start and stop servers with slash commands. It only opens
// connections to Discord, never a port. Without Discord nothing changes for the servers or the web interface.
export class DiscordBotService {
  private readonly settings: DiscordSettings;
  private readonly now: () => number;
  // for waits and limits: a clock that is set back must not lengthen them
  private readonly clock: () => number;
  private readonly fetch: typeof fetch;
  private running: Running | null = null;
  private state: DiscordBotState = OFF;
  private stopped = true;
  private unsubscribe: (() => void) | null = null;
  // switching on and off one after the other
  private tail: Promise<void> = Promise.resolve();
  private testing: Promise<DiscordTestResult> | null = null;
  // Registering and removing the commands on Discord, one after the other, or one could overtake the other
  private commands: Promise<void> = Promise.resolve();
  // ends with shutdown(), and every call to Discord with it
  private life = new AbortController();
  // counts the disconnects: a connect() that was overtaken by one must not go on
  private turn = 0;
  private readonly answering = new Set<Promise<void>>();

  constructor(private readonly options: DiscordBotOptions) {
    this.settings = new DiscordSettings(options.db, options.secrets);
    this.now = options.now ?? Date.now;
    this.clock = options.clock ?? (() => performance.now());
    this.fetch = options.fetch ?? fetch;
  }

  // not waited for at the start of WorldFoundry
  start(): void {
    this.stopped = false;
    if (this.life.signal.aborted) this.life = new AbortController();
    this.unsubscribe ??= this.options.bus.subscribe((event) => {
      if (event.type !== 'server.changed' || event.reason !== 'deleted') return;
      void this.settings.forgetServer(event.serverId).catch((error: unknown) => this.options.logger.warn({ err: error }, 'A deleted server could not be removed from the rights of the Discord bot'));
    });
    void this.reconnect();
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.disconnect();
    await settled([this.tail, this.commands, ...this.answering], DRAIN_MS);
    this.life.abort();
    await settled([this.tail, this.commands, this.testing ?? Promise.resolve()], ABORT_MS);
  }

  async view(): Promise<DiscordBotView> {
    const config = await this.settings.load();
    let tokenHint: string | null = null;
    try {
      tokenHint = (await this.settings.token())?.slice(-4) ?? null;
    } catch {
      // cannot be decrypted; the state says so
    }
    return {
      tokenSet: await this.settings.hasToken(),
      tokenHint,
      applicationId: config.applicationId,
      guildId: config.guildId,
      enabled: config.enabled,
      announceStarts: config.announceStarts,
      people: config.people,
      inviteUrl: config.applicationId === null ? null : inviteUrl(config.applicationId),
      state: this.state,
    };
  }

  async update(input: z.infer<typeof DiscordBotUpdateSchema>): Promise<DiscordBotView> {
    const { before, oldToken, after } = await this.settings.update(input);
    const moved = before.applicationId !== after.applicationId || before.guildId !== after.guildId;
    if (moved || input.token !== undefined || before.enabled !== after.enabled) {
      // The order matters, here and in remove(): first nothing new registers commands, then their removal is lined up, and
      // only then a new connection may start, which registers them after that.
      this.disconnect();
      // The commands would stay visible on the Discord server and never be answered. Only here and in remove(): when just
      // WorldFoundry ends, they stay for the next start.
      if (before.enabled && (moved || !after.enabled)) this.removeCommands(oldToken, before);
      await this.reconnect();
    }
    return this.view();
  }

  async remove(): Promise<DiscordBotView> {
    const { before, oldToken } = await this.settings.clear();
    this.disconnect();
    // also when the bot was off: an earlier removal may have failed, and after this the token is gone
    this.removeCommands(oldToken, before);
    await this.reconnect();
    return this.view();
  }

  // Asks Discord whether token, application and Discord server fit, and connects again if the bot is on but not connected
  test(): Promise<DiscordTestResult> {
    this.testing ??= this.runTest().finally(() => {
      this.testing = null;
    });
    return this.testing;
  }

  private async runTest(): Promise<DiscordTestResult> {
    const config = await this.settings.load();
    if (config.applicationId === null || config.guildId === null || !(await this.settings.hasToken())) throw incomplete();
    let result: DiscordTestResult;
    let botName: string | null = null;
    try {
      const token = await this.settings.token();
      if (token === null) throw incomplete();
      const rest = this.newRest();
      botName = await this.checkApplication(rest, token, config.applicationId);
      await rest.checkGuild(token, config.applicationId, config.guildId);
      result = { ok: true, botName, problem: null };
    } catch (error) {
      // removed while the test was starting
      if (error instanceof AppError) throw error;
      result = { ok: false, botName, problem: problemOf(error) };
    }
    if (config.enabled && this.state.phase !== 'connected' && result.ok) await this.reconnect();
    return result;
  }

  private reconnect(): Promise<void> {
    this.tail = this.tail
      .then(() => this.connect())
      .catch((error: unknown) => {
        this.options.logger.error({ err: error }, 'The Discord bot could not be started');
        this.state = { ...OFF, phase: 'error', problem: 'unreachable' };
      });
    return this.tail;
  }

  // A registration that is under way goes on: Discord carries it out even when the call is aborted here
  private disconnect(): void {
    const { running } = this;
    this.turn += 1;
    this.running = null;
    this.state = OFF;
    running?.gateway.stop();
    running?.rest.abort();
  }

  private async connect(): Promise<void> {
    this.disconnect();
    if (this.stopped) return;
    const { turn } = this;
    const { applicationId, guildId, enabled } = await this.settings.load();
    if (!enabled || applicationId === null || guildId === null) return;
    let token: string | null;
    try {
      token = await this.settings.token();
    } catch {
      if (turn === this.turn) this.state = { ...OFF, phase: 'error', problem: 'secret' };
      return;
    }
    if (token === null || turn !== this.turn) return;
    const known = token;
    const rest = this.newRest();
    // its own, because disconnect() must not abort it
    const registration = this.newRest();
    const handler = new InteractionHandler({
      applicationId,
      config: () => this.settings.load(),
      servers: () => this.options.db.select({ id: servers.id, name: servers.name, game: servers.game }).from(servers),
      manager: this.options.manager,
      rest,
      activity: this.options.activity,
      logger: this.options.logger,
      now: this.clock,
    });
    let prepared = false;
    const gateway = new DiscordGateway({
      token,
      connect: this.options.connect ?? realSocket,
      prepare: async () => {
        // once per start; a new session later only needs the address
        if (!prepared) {
          await this.checkApplication(rest, known, applicationId);
          await this.inOrder(async () => {
            if (turn === this.turn) await registration.setCommands(known, applicationId, guildId, COMMANDS);
          });
          prepared = true;
        }
        return rest.gateway(known);
      },
      onInteraction: (data) => {
        const task = handler.handle(data);
        this.answering.add(task);
        void task.finally(() => this.answering.delete(task));
      },
      onState: (state) => {
        if (this.running?.gateway === gateway) this.state = state;
      },
      logger: this.options.logger,
      timings: { ...GATEWAY_TIMINGS, ...this.options.timings },
      now: this.now,
      clock: this.clock,
      random: this.options.random ?? Math.random,
    });
    this.running = { gateway, rest };
    gateway.start();
  }

  private newRest(): DiscordRest {
    return new DiscordRest({ fetch: this.fetch, clock: this.clock, signal: this.life.signal });
  }

  private async checkApplication(rest: DiscordRest, token: string, applicationId: string): Promise<string> {
    const application = await rest.application(token);
    if (application.id !== applicationId) throw new DiscordProblemError('application', true);
    // with an endpoint URL Discord sends the commands there and not over the gateway
    // (https://docs.discord.com/developers/interactions/receiving-and-responding, "Receiving an Interaction")
    if (application.interactions_endpoint_url != null && application.interactions_endpoint_url !== '') throw new DiscordProblemError('endpoint', true);
    return sanitizeUntrustedText(application.name);
  }

  // best effort, nobody waits for it
  private removeCommands(token: string | null, { applicationId, guildId }: DiscordConfig): void {
    if (token === null || applicationId === null || guildId === null) return;
    void this.inOrder(() => this.newRest().setCommands(token, applicationId, guildId, [])).catch((error: unknown) => this.options.logger.info({ problem: problemOf(error) }, 'The commands of the Discord bot could not be removed from Discord'));
  }

  private inOrder(task: () => Promise<void>): Promise<void> {
    const result = this.commands.then(task);
    this.commands = result.catch(() => undefined);
    return result;
  }
}

// waits until all of them have ended, but not longer than this
async function settled(tasks: readonly Promise<unknown>[], ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const enough = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([Promise.allSettled(tasks), enough]);
  clearTimeout(timer);
}

const problemOf = (error: unknown): DiscordProblem => (error instanceof DiscordProblemError ? error.problem : error instanceof Error && error.name === 'SecretUnreadableError' ? 'secret' : 'unreachable');

function realSocket(address: string): GatewaySocket {
  return new WebSocket(address) as unknown as GatewaySocket;
}
