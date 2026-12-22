import { z } from 'zod';
import { readVersion } from '../lib/version.js';
import { parseRetryAfterMs } from '../notify/format.js';
import { DiscordProblemError } from './problem.js';

// The only host of the HTTP API; no setting changes it, and redirects are not followed.
// https://docs.discord.com/developers/reference ("API Versioning")
const API = 'https://discord.com/api/v10';
const MAX_ANSWER_BYTES = 256 * 1024;
const TIMEOUT_MS = 10_000;
// The first answer must arrive within 3 seconds of the event, or Discord drops the token of the interaction.
// https://docs.discord.com/developers/interactions/receiving-and-responding ("Interaction Callback")
const CALLBACK_TIMEOUT_MS = 2_500;
const MAX_WAIT_MS = 60 * 60_000;
// the longest wait for one more attempt to deliver a message
const MESSAGE_RETRY_MS = 10_000;

// Never holds an address: the addresses of answers contain the token of the interaction
export class DiscordRestError extends Error {
  constructor(
    readonly call: string,
    readonly status: number | null,
    readonly retryAfterMs: number | null = null,
  ) {
    super(`Discord did not accept "${call}" (${status ?? 'no answer'})`);
    this.name = 'DiscordRestError';
  }
}

const ApplicationSchema = z.object({
  id: z.string().max(30),
  name: z.string().max(200),
  interactions_endpoint_url: z.string().max(2000).nullish(),
});

const GatewaySchema = z.object({
  url: z.string().max(300),
  session_start_limit: z.object({ remaining: z.number(), reset_after: z.number() }),
});

export interface GatewayInfo {
  url: string;
  // new sessions left today, and when the count starts again
  remaining: number;
  resetAfterMs: number;
}

export interface MessageBody {
  content: string;
  flags?: number;
}

export interface DiscordRestOptions {
  fetch: typeof fetch;
  // milliseconds that only go forward
  clock: () => number;
  // ends every call as well, for the calls nobody aborts one by one
  signal?: AbortSignal;
}

interface Request {
  // what the call is named in logs and errors
  call: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH';
  path: string;
  body?: unknown;
  token?: string;
  timeoutMs?: number;
}

export class DiscordRest {
  // calls that hit a limit are not sent again before it is over: refused requests count towards a ban of the address.
  // https://docs.discord.com/developers/topics/rate-limits ("Invalid Request Limit")
  private readonly blocked = new Map<string, number>();
  private readonly stopped = new AbortController();
  private readonly signal: AbortSignal;

  constructor(private readonly options: DiscordRestOptions) {
    this.signal = options.signal === undefined ? this.stopped.signal : AbortSignal.any([this.stopped.signal, options.signal]);
  }

  // ends every call that is still running
  abort(): void {
    this.stopped.abort();
  }

  async application(token: string): Promise<z.infer<typeof ApplicationSchema>> {
    return this.parse(ApplicationSchema, 'application', await this.control({ call: 'application', method: 'GET', path: '/applications/@me', token }));
  }

  // https://docs.discord.com/developers/events/gateway ("Get Gateway Bot")
  async gateway(token: string): Promise<GatewayInfo> {
    const answer = this.parse(GatewaySchema, 'gateway', await this.control({ call: 'gateway', method: 'GET', path: '/gateway/bot', token }));
    return { url: answer.url, remaining: answer.session_start_limit.remaining, resetAfterMs: answer.session_start_limit.reset_after };
  }

  // Replaces all commands of the application on this one Discord server.
  // https://docs.discord.com/developers/interactions/application-commands ("Bulk Overwrite Guild Application Commands")
  async setCommands(token: string, applicationId: string, guildId: string, commands: readonly unknown[]): Promise<void> {
    await this.control({ call: 'commands', method: 'PUT', path: `/applications/${enc(applicationId)}/guilds/${enc(guildId)}/commands`, body: commands, token });
  }

  // fails when the bot is not on the Discord server
  async checkGuild(token: string, applicationId: string, guildId: string): Promise<void> {
    await this.control({ call: 'commands', method: 'GET', path: `/applications/${enc(applicationId)}/guilds/${enc(guildId)}/commands`, token });
  }

  // The answers below need no bot token; the token of the interaction in the address is the permission.
  async respond(interactionId: string, interactionToken: string, body: unknown): Promise<void> {
    await this.send({ call: 'answer', method: 'POST', path: `/interactions/${enc(interactionId)}/${enc(interactionToken)}/callback`, body, timeoutMs: CALLBACK_TIMEOUT_MS });
  }

  async editOriginal(applicationId: string, interactionToken: string, body: MessageBody): Promise<void> {
    await this.message({ call: 'edit', method: 'PATCH', path: `/webhooks/${enc(applicationId)}/${enc(interactionToken)}/messages/@original`, body: withoutMentions(body) });
  }

  async followUp(applicationId: string, interactionToken: string, body: MessageBody): Promise<void> {
    await this.message({ call: 'follow-up', method: 'POST', path: `/webhooks/${enc(applicationId)}/${enc(interactionToken)}`, body: withoutMentions(body) });
  }

  // one more attempt after a short rate limit
  private async message(request: Request): Promise<void> {
    try {
      await this.send(request);
    } catch (error) {
      if (!(error instanceof DiscordRestError) || error.status !== 429 || error.retryAfterMs === null || error.retryAfterMs > MESSAGE_RETRY_MS) throw error;
      await sleep(error.retryAfterMs, this.signal);
      await this.send(request);
    }
  }

  // calls with the bot token; failures become the problem the owner sees
  private async control(request: Request): Promise<unknown> {
    const now = this.options.clock();
    const until = Math.max(this.blocked.get(request.call) ?? 0, this.blocked.get('*') ?? 0);
    if (until > now) throw new DiscordProblemError('rateLimited', false, until - now);
    try {
      return await this.send(request);
    } catch (error) {
      if (!(error instanceof DiscordRestError)) throw error;
      if (error.status === 401) throw new DiscordProblemError('token', true);
      if (error.status === 403 || error.status === 404) {
        // "Missing Access" and "Unknown Guild": not invited yet, removed, or a wrong id. Looked at again once a minute.
        if (request.call === 'commands') throw new DiscordProblemError('guild', false, 60_000);
      }
      if (error.status === 429) throw new DiscordProblemError('rateLimited', false, error.retryAfterMs ?? 60_000);
      throw new DiscordProblemError('unreachable', false);
    }
  }

  private parse<T>(schema: z.ZodType<T>, call: string, value: unknown): T {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new DiscordProblemError(call === 'gateway' ? 'gateway' : 'unreachable', false);
    return parsed.data;
  }

  private async send(request: Request): Promise<unknown> {
    const { call, method, path, body, token, timeoutMs = TIMEOUT_MS } = request;
    let response: Response;
    let text: string;
    // not AbortSignal.timeout(): its timer would go on after the answer and after abort()
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    try {
      response = await this.options.fetch(`${API}${path}`, {
        method,
        redirect: 'error',
        headers: {
          // https://docs.discord.com/developers/reference ("User Agent")
          'User-Agent': `DiscordBot (https://github.com/dxvro/WorldFoundry, ${readVersion()})`,
          ...(token === undefined ? {} : { Authorization: `Bot ${token}` }),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.any([this.signal, timeout.signal]),
      });
      text = await readText(response);
    } catch {
      // the cause is dropped on purpose: it could carry the address
      throw new DiscordRestError(call, null);
    } finally {
      clearTimeout(timer);
    }
    const wait = response.status === 429 ? retryAfter(response, text) : null;
    if (token !== undefined) this.noteLimits(call, response, wait);
    if (!response.ok) throw new DiscordRestError(call, response.status, wait);
    if (text === '') return undefined;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new DiscordRestError(call, response.status);
    }
  }

  // https://docs.discord.com/developers/topics/rate-limits ("Header Format")
  private noteLimits(call: string, response: Response, refusedFor: number | null): void {
    const now = this.options.clock();
    if (refusedFor !== null) {
      this.blocked.set(response.headers.get('x-ratelimit-global')?.toLowerCase() === 'true' ? '*' : call, now + refusedFor);
    } else if (response.headers.get('x-ratelimit-remaining') === '0') {
      const wait = parseRetryAfterMs(response.headers.get('x-ratelimit-reset-after'), Date.now(), MAX_WAIT_MS);
      if (wait !== null) this.blocked.set(call, now + wait);
    }
  }
}

const enc = encodeURIComponent;

const withoutMentions = (body: MessageBody): unknown => ({ ...body, allowed_mentions: { parse: [] } });

// the header, or without one the field of the body ("Exceeding A Rate Limit")
function retryAfter(response: Response, text: string): number {
  const header = parseRetryAfterMs(response.headers.get('retry-after'), Date.now(), MAX_WAIT_MS);
  if (header !== null) return header;
  try {
    const seconds = (JSON.parse(text) as { retry_after?: unknown }).retry_after;
    if (typeof seconds === 'number' && seconds > 0) return Math.min(MAX_WAIT_MS, Math.ceil(seconds * 1000));
  } catch {
    // no usable body
  }
  return 60_000;
}

async function readText(response: Response): Promise<string> {
  if (response.body === null) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_ANSWER_BYTES) {
      await reader.cancel();
      throw new Error('The answer is too large.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    }, ms);
    const stop = (): void => {
      clearTimeout(timer);
      reject(new Error('stopped'));
    };
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
}
