import { z } from 'zod';
import type { ActivityLog } from '../activity/log.js';
import type { DiscordAccess, DiscordPerson, ServerState } from '../contract.js';
import { gameDefinition } from '../games/registry.js';
import { AppError } from '../http/errors.js';
import type { Logger } from '../lib/logger.js';
import { escapeDiscordText, sanitizeUntrustedText } from '../notify/format.js';
import type { ProcessManager } from '../process/manager.js';
import type { DiscordRest } from './rest.js';
import { snowflake, type DiscordConfig } from './settings.js';

// Answers to slash commands. Everybody on the Discord server can send them, so nothing in them is trusted: who asked and
// what they may do is looked up for every single one, and whoever may not do something learns only that.
// https://docs.discord.com/developers/interactions/receiving-and-responding

const TYPE_COMMAND = 2;
const TYPE_AUTOCOMPLETE = 4;
const ANSWER_MESSAGE = 4;
const ANSWER_LATER = 5;
const ANSWER_CHOICES = 8;
// only the person who asked sees the message
const EPHEMERAL = 1 << 6;

const MAX_CHOICES = 25;
// Discord allows 2000 characters
const MAX_CONTENT = 1900;
const MAX_SEEN = 5_000;
const MAX_RUNNING = 20;
const MINUTE = 60_000;

export const LIMITS = {
  commands: { max: 10, windowMs: MINUTE },
  suggestions: { max: 60, windowMs: MINUTE },
  actions: { max: 6, windowMs: 5 * MINUTE },
} as const;

// The one answer for strangers, other Discord servers, servers that do not exist and rights that are missing
export const REFUSAL = 'There is nothing here that you can use. If you think this is wrong, ask the owner.';
const TOO_MANY = 'That was too many commands. Please wait a few minutes.';
// the notes themselves can name paths, ports and versions
const NOTES = ' There are notes about this start; the owner finds them in WorldFoundry.';
const FAILED = 'That did not work. The owner finds the reason in WorldFoundry.';

// Own texts for the errors that can be explained without a path, a port, an address or another server
const ERRORS: Readonly<Record<string, string>> = {
  SERVER_ALREADY_RUNNING: 'The server is already running or starting.',
  SERVER_NOT_RUNNING: 'The server is not running.',
  SERVER_NOT_INSTALLED: 'The server is not completely installed yet.',
  SERVER_BUSY: 'WorldFoundry is changing this server right now. Please try again later.',
  BACKUP_IN_PROGRESS: 'A backup of this server is running. Please try again later.',
  INSTALL_IN_PROGRESS: 'The server is being installed right now. Please try again later.',
  WORLD_RESET_IN_PROGRESS: 'The world of this server is being reset right now. Please try again later.',
  PORT_IN_USE: 'The server cannot start because its port is already in use. The owner can change that.',
  UPDATE_IN_PROGRESS: 'WorldFoundry is being updated. Please try again in a few minutes.',
  SHUTTING_DOWN: 'WorldFoundry is shutting down. Please try again in a few minutes.',
  START_CANCELLED: 'The start was cancelled.',
  DISK_FULL: 'There is not enough disk space on the computer.',
};

const STATES: Readonly<Record<ServerState, string>> = {
  offline: 'offline',
  preparing: 'getting ready',
  starting: 'starting',
  online: 'online',
  stopping: 'stopping',
  crashed: 'crashed',
};

const UserSchema = z.object({ id: snowflake });
const InteractionSchema = z.object({
  id: snowflake,
  application_id: snowflake,
  type: z.number().int(),
  token: z.string().min(1).max(1000),
  guild_id: snowflake.nullish(),
  member: z.object({ user: UserSchema }).nullish(),
  data: z
    .object({
      name: z.string().max(32),
      options: z
        .array(z.object({ name: z.string().max(32), value: z.unknown().optional() }))
        .max(25)
        .nullish(),
    })
    .nullish(),
});
type Interaction = z.infer<typeof InteractionSchema>;

const LEVEL: Readonly<Record<DiscordAccess, number>> = { view: 0, start: 1, manage: 2 };
const NEEDED: ReadonlyMap<string, DiscordAccess> = new Map([
  ['servers', 'view'],
  ['status', 'view'],
  ['start', 'start'],
  ['stop', 'manage'],
  ['restart', 'manage'],
]);

export interface BotServer {
  id: string;
  name: string;
  game: string;
}

export interface InteractionOptions {
  applicationId: string;
  // read again for every interaction
  config: () => Promise<DiscordConfig>;
  servers: () => Promise<BotServer[]>;
  manager: Pick<ProcessManager, 'status' | 'start' | 'stop' | 'restart'>;
  rest: Pick<DiscordRest, 'respond' | 'editOriginal' | 'followUp'>;
  activity: Pick<ActivityLog, 'record'>;
  logger: Logger;
  now: () => number;
}

// Counts per user in fixed windows. The number of remembered users is bounded; the oldest go first.
export class UserLimiter {
  private readonly users = new Map<string, { since: number; count: number }>();

  constructor(
    private readonly limit: { max: number; windowMs: number },
    private readonly now: () => number,
    private readonly maxUsers = 1_000,
  ) {}

  // how often the user came in this window, this time included
  hit(userId: string): number {
    const now = this.now();
    let entry = this.users.get(userId);
    if (entry === undefined || now - entry.since >= this.limit.windowMs) {
      entry = { since: now, count: 0 };
      this.users.delete(userId);
      if (this.users.size >= this.maxUsers) {
        const oldest = this.users.keys().next();
        if (oldest.done !== true) this.users.delete(oldest.value);
      }
      this.users.set(userId, entry);
    }
    entry.count += 1;
    return entry.count;
  }
}

// half of a character pair, left over from cutting a name, would make Discord refuse the whole answer
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const plain = (name: string): string => sanitizeUntrustedText(name, 80).replace(LONE_SURROGATE, '').trim() || 'unknown';
const bold = (name: string): string => `**${escapeDiscordText(name)}**`;

// What a person reads for each of their servers: the name, and where several have the same one also the game and, if that
// is the same as well, a number. Only the servers passed in count, so nobody learns of others.
export function labels(servers: readonly BotServer[]): Map<string, string> {
  const count = (names: readonly string[]): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const name of names) counts.set(name.toLowerCase(), (counts.get(name.toLowerCase()) ?? 0) + 1);
    return counts;
  };
  const names = count(servers.map((server) => plain(server.name)));
  // a suggestion has at most 100 characters
  const withGame = servers.map((server) => {
    const name = plain(server.name);
    return names.get(name.toLowerCase()) === 1 ? name : `${plain(name.slice(0, 60))} (${gameName(server.game)})`;
  });
  const full = count(withGame);
  const used = new Map<string, number>();
  return new Map(
    servers.map((server, index) => {
      const label = withGame[index] ?? '';
      const key = label.toLowerCase();
      if (full.get(key) === 1) return [server.id, label];
      const number = (used.get(key) ?? 0) + 1;
      used.set(key, number);
      return [server.id, `${label} #${number}`];
    }),
  );
}

export class InteractionHandler {
  private readonly seen = new Set<string>();
  private readonly acting = new Set<string>();
  private readonly commands: UserLimiter;
  private readonly suggestions: UserLimiter;
  private readonly actions: UserLimiter;
  private running = 0;

  constructor(private readonly options: InteractionOptions) {
    this.commands = new UserLimiter(LIMITS.commands, options.now);
    this.suggestions = new UserLimiter(LIMITS.suggestions, options.now);
    this.actions = new UserLimiter(LIMITS.actions, options.now);
  }

  // never throws
  async handle(raw: unknown): Promise<void> {
    const parsed = InteractionSchema.safeParse(raw);
    if (!parsed.success) return;
    const interaction = parsed.data;
    if (interaction.application_id !== this.options.applicationId) return;
    if (interaction.type !== TYPE_COMMAND && interaction.type !== TYPE_AUTOCOMPLETE) return;
    // Discord sends events again after a resume. An answered interaction could not be answered twice anyway, and
    // nothing is done before the first answer was accepted.
    if (this.seen.has(interaction.id) || this.running >= MAX_RUNNING) return;
    this.remember(interaction.id);
    this.running += 1;
    try {
      if (interaction.type === TYPE_AUTOCOMPLETE) await this.suggest(interaction);
      else await this.command(interaction);
    } catch (error) {
      // the message of a Discord error names no address and no token
      this.options.logger.warn({ reason: error instanceof Error ? error.message : 'unknown' }, 'A Discord command could not be answered');
    } finally {
      this.running -= 1;
    }
  }

  private remember(id: string): void {
    if (this.seen.size >= MAX_SEEN) {
      const oldest = this.seen.values().next();
      if (oldest.done !== true) this.seen.delete(oldest.value);
    }
    this.seen.add(id);
  }

  // Who asked and what they see; null for everybody who is not on the list, and outside the Discord server of the bot
  private async rights(interaction: Interaction): Promise<{ person: DiscordPerson; servers: BotServer[]; config: DiscordConfig } | null> {
    const userId = interaction.member?.user.id;
    const config = await this.options.config();
    if (!config.enabled || config.guildId === null || interaction.guild_id !== config.guildId || userId === undefined) return null;
    const person = config.people.find((entry) => entry.userId === userId);
    if (person === undefined) return null;
    const servers = (await this.options.servers()).filter((server) => person.servers.includes(server.id));
    return { person, servers, config };
  }

  private async suggest(interaction: Interaction): Promise<void> {
    const userId = interaction.member?.user.id ?? '';
    let choices: Array<{ name: string; value: string }> = [];
    if (this.suggestions.hit(userId) <= LIMITS.suggestions.max) {
      const needed = NEEDED.get(interaction.data?.name ?? '');
      const rights = needed === undefined ? null : await this.rights(interaction);
      if (rights !== null && needed !== undefined && LEVEL[rights.person.access] >= LEVEL[needed]) {
        const typed = this.serverOption(interaction).toLowerCase();
        const names = labels(rights.servers);
        choices = rights.servers
          .map((server) => ({ name: names.get(server.id) ?? plain(server.name), value: server.id }))
          .filter((choice) => choice.name.toLowerCase().includes(typed))
          .slice(0, MAX_CHOICES);
      }
    } else return;
    await this.options.rest.respond(interaction.id, interaction.token, { type: ANSWER_CHOICES, data: { choices } });
  }

  private async command(interaction: Interaction): Promise<void> {
    const { rest, applicationId } = this.options;
    const hits = this.commands.hit(interaction.member?.user.id ?? '');
    if (hits > LIMITS.commands.max) {
      // told once; after that a flood gets no answer, so it costs nothing
      if (hits === LIMITS.commands.max + 1) {
        await rest.respond(interaction.id, interaction.token, { type: ANSWER_MESSAGE, data: { content: TOO_MANY, flags: EPHEMERAL, allowed_mentions: { parse: [] } } });
      }
      return;
    }
    // Everybody gets the same first answer, within the 3 seconds Discord gives. When Discord does not accept it (too late,
    // or answered before), nothing is done.
    await rest.respond(interaction.id, interaction.token, { type: ANSWER_LATER, data: { flags: EPHEMERAL } });
    let answer: { text: string; announce?: string };
    try {
      answer = await this.run(interaction);
    } catch (error) {
      answer = { text: (error instanceof AppError ? ERRORS[error.code] : undefined) ?? FAILED };
      if (!(error instanceof AppError)) this.options.logger.error({ err: error }, 'A Discord command failed');
    }
    await rest.editOriginal(applicationId, interaction.token, { content: answer.text.slice(0, MAX_CONTENT) });
    // after the edit: directly after the first answer a follow-up would replace it instead of being public
    // ("Create Followup Message")
    if (answer.announce !== undefined) await rest.followUp(applicationId, interaction.token, { content: answer.announce.slice(0, MAX_CONTENT) });
  }

  private async run(interaction: Interaction): Promise<{ text: string; announce?: string }> {
    const name = interaction.data?.name ?? '';
    const needed = NEEDED.get(name);
    const rights = await this.rights(interaction);
    if (rights === null || needed === undefined || LEVEL[rights.person.access] < LEVEL[needed] || rights.servers.length === 0) return { text: REFUSAL };
    const { person, servers, config } = rights;
    if (name === 'servers') return { text: this.list(servers) };

    const wanted = this.serverOption(interaction);
    const matches = this.find(servers, wanted);
    const server = matches[0];
    if (server === undefined) return { text: REFUSAL };
    if (matches.length > 1) return { text: 'Several of your servers have this name. Please pick one from the suggestions.' };
    if (name === 'status') return { text: this.describe(server) };

    if (this.actions.hit(person.userId) > LIMITS.actions.max) return { text: TOO_MANY };
    if (this.acting.has(server.id)) return { text: 'Somebody is already starting or stopping this server. Please wait a moment.' };
    this.acting.add(server.id);
    try {
      return await this.act(name, server, person, config.announceStarts);
    } finally {
      this.acting.delete(server.id);
    }
  }

  // the same calls as the routes of the web interface, with the same entry in the activity log
  private async act(name: string, server: BotServer, person: DiscordPerson, announce: boolean): Promise<{ text: string; announce?: string }> {
    const { manager, activity } = this.options;
    const label = bold(plain(server.name));
    let text: string;
    if (name === 'start') {
      const { warnings } = await manager.start(server.id);
      text = `${label} is starting.${warnings.length > 0 ? NOTES : ''}`;
    } else if (name === 'stop') {
      await manager.stop(server.id);
      text = `${label} is stopping.`;
    } else {
      const { warnings } = await manager.restart(server.id);
      text = `${label} is starting again.${warnings.length > 0 ? NOTES : ''}`;
    }
    await activity.record({
      actorKind: 'discord',
      actorName: `Discord: ${person.name} (${person.userId})`,
      action: `POST /api/servers/:serverId/${name}`,
      serverId: server.id,
      detail: { status: 200 },
    });
    return name === 'start' && announce ? { text, announce: `${label} is starting (${escapeDiscordText(plain(person.name))}).` } : { text };
  }

  private serverOption(interaction: Interaction): string {
    const value = interaction.data?.options?.find((option) => option.name === 'server')?.value;
    return typeof value === 'string' ? value.slice(0, 200).trim() : '';
  }

  // Suggestions are only a help: the client can send any text. It is compared with the servers this person sees and
  // with nothing else.
  private find(servers: readonly BotServer[], wanted: string): BotServer[] {
    if (wanted === '') return [];
    const byId = servers.find((server) => server.id === wanted);
    if (byId !== undefined) return [byId];
    const typed = wanted.toLowerCase();
    const names = labels(servers);
    return servers.filter((server) => plain(server.name).toLowerCase() === typed || names.get(server.id)?.toLowerCase() === typed);
  }

  private state(server: BotServer): string {
    const status = this.options.manager.status(server.id);
    if (status.state !== 'online') return STATES[status.state];
    const players = status.players.length > 0 ? status.players.length : (status.playerCount ?? 0);
    return `${STATES.online}, ${players} ${players === 1 ? 'player' : 'players'}`;
  }

  private list(servers: readonly BotServer[]): string {
    const names = labels(servers);
    let text = '';
    for (const [index, server] of servers.entries()) {
      const line = `${bold(names.get(server.id) ?? plain(server.name))}: ${this.state(server)}\n`;
      if (text.length + line.length > MAX_CONTENT - 30) return `${text}and ${servers.length - index} more`;
      text += line;
    }
    return text.trimEnd();
  }

  private describe(server: BotServer): string {
    const { startedAt, state } = this.options.manager.status(server.id);
    // a time every reader sees in their own time zone (https://docs.discord.com/developers/reference, "Timestamps")
    const since = state === 'online' && startedAt !== null ? `, running since <t:${Math.floor(startedAt / 1000)}:R>` : '';
    return `${bold(plain(server.name))} (${gameName(server.game)}): ${this.state(server)}${since}`;
  }
}

function gameName(game: string): string {
  try {
    return gameDefinition(game as Parameters<typeof gameDefinition>[0]).name;
  } catch {
    return 'unknown game';
  }
}
