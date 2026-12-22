import type { GatewaySocket } from '../src/discord/gateway.js';
import type { ServiceOptions } from '../src/services.js';
import { waitFor } from './server-env.js';

// Stands in for Discord: the HTTP API behind fetch, and the gateway behind a WebSocket. No test reaches the real one.

// not in the form of a real token, so that no secret scanner stops at it
export const BOT_TOKEN = 'this-is-not-a-real-token.only-for.the-tests-of-the-bot-Zq9x';
export const APP_ID = '198622483471925248';
export const GUILD_ID = '81384788765712384';

export interface FakeCall {
  method: string;
  path: string;
  auth: string | null;
  body: unknown;
}

interface Frame {
  op: number;
  d: unknown;
}

export class FakeGatewaySocket implements GatewaySocket {
  readonly sent: Frame[] = [];
  closedWith: number | undefined;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(
    readonly address: string,
    private readonly discord: FakeDiscord,
  ) {
    if (discord.greets) queueMicrotask(() => this.frame({ op: 10, d: { heartbeat_interval: discord.heartbeatMs } }));
  }

  send(data: string): void {
    const frame = JSON.parse(data) as Frame;
    this.sent.push(frame);
    queueMicrotask(() => {
      if (frame.op === 1 && this.discord.acknowledges) this.frame({ op: 11 });
      if (frame.op === 2 && this.discord.readies) {
        this.dispatch('READY', { v: 10, session_id: 'session-1', resume_gateway_url: this.discord.resumeUrl, user: { id: APP_ID, username: 'Test*Bot' }, guilds: [], application: { id: APP_ID, flags: 0 } });
      }
      if (frame.op === 6 && this.discord.resumes) this.dispatch('RESUMED', {});
    });
  }

  close(code?: number): void {
    this.closedWith = code;
  }

  frame(frame: object): void {
    this.raw(JSON.stringify(frame));
  }

  raw(data: unknown): void {
    this.onmessage?.({ data });
  }

  dispatch(type: string, data: unknown): void {
    this.discord.sequence += 1;
    this.frame({ op: 0, t: type, s: this.discord.sequence, d: data });
  }

  // Discord closes the connection
  drop(code: number): void {
    this.onclose?.({ code });
  }

  ops(op: number): Frame[] {
    return this.sent.filter((frame) => frame.op === op);
  }
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

export class FakeDiscord {
  readonly calls: FakeCall[] = [];
  readonly sockets: FakeGatewaySocket[] = [];
  greets = true;
  acknowledges = true;
  readies = true;
  resumes = true;
  heartbeatMs = 45_000;
  sequence = 0;
  remaining = 900;
  gatewayUrl = 'wss://gateway.discord.gg/';
  resumeUrl = 'wss://gateway-us-east1-b.discord.gg';
  now: (() => number) | undefined;
  // replaces the answer to a call; undefined: the normal one
  answer: (call: FakeCall) => Response | Error | undefined = () => undefined;
  // holds back the answers to this path until the promise ends
  held: { path: string; until: Promise<void> } | undefined;
  // how long Discord works on a call
  delayMs: (call: FakeCall) => number = () => 0;
  // the names of the commands people see on the Discord server
  commands: string[] = [];
  // calls the bot still waits for
  waiting = 0;
  private nextId = 1_000_000_000_000_000_000n;

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.origin !== 'https://discord.com' || init?.redirect !== 'error') throw new Error(`Unexpected request to ${url.origin}`);
    // like the real fetch: nothing is sent once the caller has given up
    init.signal?.throwIfAborted();
    const call: FakeCall = {
      method: init.method ?? 'GET',
      path: url.pathname.replace('/api/v10', ''),
      auth: new Headers(init.headers).get('authorization'),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    this.calls.push(call);
    this.waiting += 1;
    // like the real one: aborting ends the call for the bot, but Discord carries out what it has received
    const { signal } = init;
    let stop: () => void = () => undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      stop = () => reject(new DOMException('aborted', 'AbortError'));
      signal?.addEventListener('abort', stop, { once: true });
    });
    try {
      return await Promise.race([this.process(call), aborted]);
    } finally {
      signal?.removeEventListener('abort', stop);
      this.waiting -= 1;
    }
  };

  private async process(call: FakeCall): Promise<Response> {
    const special = this.answer(call);
    if (special instanceof Error) throw special;
    if (special !== undefined) return special;
    if (this.held?.path === call.path) await this.held.until;
    const delay = this.delayMs(call);
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    if (call.path.startsWith('/interactions/')) return new Response(null, { status: 204 });
    if (call.path.startsWith('/webhooks/')) return json(200, { id: '1' });
    if (call.auth !== `Bot ${BOT_TOKEN}`) return json(401, { message: '401: Unauthorized', code: 0 });
    if (call.path === '/applications/@me') return json(200, { id: APP_ID, name: 'Test Bot', interactions_endpoint_url: null });
    if (call.path === '/gateway/bot') return json(200, { url: this.gatewayUrl, shards: 1, session_start_limit: { total: 1000, remaining: this.remaining, reset_after: 14_400_000, max_concurrency: 1 } });
    if (call.path === `/applications/${APP_ID}/guilds/${GUILD_ID}/commands`) {
      if (call.method === 'PUT') this.commands = (call.body as { name: string }[]).map((command) => command.name);
      return json(200, []);
    }
    return json(404, { message: 'Unknown Guild', code: 10004 });
  }

  readonly connect = (address: string): GatewaySocket => {
    const socket = new FakeGatewaySocket(address, this);
    this.sockets.push(socket);
    return socket;
  };

  options(timings: NonNullable<ServiceOptions['discord']>['timings'] = {}): NonNullable<ServiceOptions['discord']> {
    return {
      fetch: this.fetch,
      connect: this.connect,
      timings: { delaysMs: [10, 10, 20], identifyGapMs: 0, stableMs: 60_000, helloMs: 2_000, readyMs: 5_000, minHeartbeatMs: 10, ...timings },
      now: () => this.now?.() ?? Date.now(),
    };
  }

  get socket(): FakeGatewaySocket {
    const socket = this.sockets.at(-1);
    if (socket === undefined) throw new Error('No connection to the gateway yet');
    return socket;
  }

  callsTo(part: string): FakeCall[] {
    return this.calls.filter((call) => call.path.includes(part));
  }

  id(): string {
    this.nextId += 1n;
    return String(this.nextId);
  }

  interaction(userId: string, name: string, server?: string, overrides: Record<string, unknown> = {}): Record<string, unknown> & { id: string; token: string } {
    const id = this.id();
    return {
      id,
      application_id: APP_ID,
      type: 2,
      token: `interaction-token-${id}`,
      version: 1,
      guild_id: GUILD_ID,
      channel_id: '81384788765712999',
      member: { user: { id: userId, username: 'whoever' }, permissions: '8' },
      data: { id: '1', name, type: 1, ...(server === undefined ? {} : { options: [{ type: 3, name: 'server', value: server }] }) },
      ...overrides,
    };
  }

  // sends a slash command and waits until it is answered
  async command(userId: string, name: string, server?: string, overrides: Record<string, unknown> = {}): Promise<{ first: unknown; text: string; public: string[] }> {
    const interaction = this.interaction(userId, name, server, overrides);
    this.socket.dispatch('INTERACTION_CREATE', interaction);
    const edit = await waitFor(() => this.calls.find((call) => call.method === 'PATCH' && call.path.includes(`/${interaction.token}/`)), 5_000, `answer to /${name}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const first = this.calls.find((call) => call.path === `/interactions/${interaction.id}/${interaction.token}/callback`)?.body;
    const followUps = this.calls.filter((call) => call.method === 'POST' && call.path.endsWith(`/webhooks/${APP_ID}/${interaction.token}`));
    return { first, text: (edit.body as { content: string }).content, public: followUps.map((call) => (call.body as { content: string }).content) };
  }

  // what the client is offered while somebody types
  async suggestions(userId: string, name: string, typed = '', overrides: Record<string, unknown> = {}): Promise<Array<{ name: string; value: string }>> {
    const interaction = this.interaction(userId, name, undefined, { type: 4, data: { id: '1', name, type: 1, options: [{ type: 3, name: 'server', value: typed, focused: true }] }, ...overrides });
    this.socket.dispatch('INTERACTION_CREATE', interaction);
    const call = await waitFor(() => this.calls.find((entry) => entry.path.includes(interaction.token)), 5_000, 'suggestions');
    const body = call.body as { type: number; data: { choices: Array<{ name: string; value: string }> } };
    if (body.type !== 8) throw new Error(`Unexpected answer of type ${body.type}`);
    return body.data.choices;
  }
}
