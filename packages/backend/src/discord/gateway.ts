import { z } from 'zod';
import type { DiscordBotState } from '../contract.js';
import type { Logger } from '../lib/logger.js';
import { sanitizeUntrustedText } from '../notify/format.js';
import { DiscordProblemError } from './problem.js';
import type { GatewayInfo } from './rest.js';

// One connection to the Discord gateway, version 10, JSON, without intents: only interactions arrive, no messages.
// https://docs.discord.com/developers/events/gateway

// the part of the WebSocket of Node that is used here (tests pass a fake)
export interface GatewaySocket {
  send(data: string): void;
  close(code?: number): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export interface GatewayTimings {
  // waits before the next attempts, the last one repeats; each is shortened by up to half at random
  delaysMs: readonly number[];
  // time between two new sessions: Discord allows max_concurrency (1) per 5 seconds
  identifyGapMs: number;
  // a connection that lasted this long starts the waits from the beginning again. With a shorter time a connection
  // that keeps breaking could use up the 1000 new sessions a day, after which Discord resets the token.
  stableMs: number;
  // no Hello in this time: the connection is dead
  helloMs: number;
  // no Ready or Resumed in this time after the Hello. Longer, because Discord asks bots to stay connected during an outage
  // ("Heartbeat Interval" of the gateway page), but not without an end.
  readyMs: number;
  // lower limit for the interval Discord names
  minHeartbeatMs: number;
}

export const GATEWAY_TIMINGS: GatewayTimings = {
  delaysMs: [2_000, 5_000, 15_000, 30_000, 60_000, 120_000, 300_000],
  identifyGapMs: 5_500,
  stableMs: 10 * 60_000,
  helloMs: 20_000,
  readyMs: 60_000,
  minHeartbeatMs: 5_000,
};

const MAX_FRAME_CHARS = 1024 * 1024;
const MAX_HEARTBEAT_MS = 10 * 60_000;
const MAX_DELAY_MS = 24 * 3600_000;
// new sessions that stay in reserve for the owner
const SESSION_RESERVE = 20;

// https://docs.discord.com/developers/topics/opcodes-and-status-codes ("Gateway Opcodes")
const OP = { dispatch: 0, heartbeat: 1, identify: 2, resume: 6, reconnect: 7, invalidSession: 9, hello: 10, heartbeatAck: 11 } as const;

// Close codes marked "Reconnect: false" on the same page
const FATAL_CODES: ReadonlyMap<number, DiscordProblemError['problem']> = new Map([
  [4004, 'token'],
  [4010, 'gateway'],
  [4011, 'gateway'],
  [4012, 'gateway'],
  [4013, 'intents'],
  [4014, 'intents'],
]);
// not authenticated or session gone, wrong sequence number, session timed out: only a new session helps
const SESSION_GONE_CODES: ReadonlySet<number> = new Set([4003, 4007, 4009]);
// 1000 and 1001 would end the session; any other code keeps it for the resume
const CLOSE_KEEP_SESSION = 4000;

// a heartbeat answer has only "op"
const FrameSchema = z.object({ op: z.number().int(), d: z.unknown().optional(), s: z.number().int().nonnegative().nullish(), t: z.string().max(100).nullish() });
const HelloSchema = z.object({ heartbeat_interval: z.number().positive() });
const ReadySchema = z.object({
  session_id: z.string().min(1).max(200),
  resume_gateway_url: z.string().max(300),
  user: z.object({ username: z.string().max(200) }),
});

// Only encrypted addresses of Discord itself, so that the token goes nowhere else
export function gatewayAddress(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'wss:' || !url.hostname.endsWith('.discord.gg') || url.port !== '' || url.username !== '' || url.password !== '') return null;
  return `wss://${url.hostname}/?v=10&encoding=json`;
}

export interface GatewayOptions {
  token: string;
  // everything that has to be done before a new session, and the address for it
  prepare: () => Promise<GatewayInfo>;
  connect: (address: string) => GatewaySocket;
  onInteraction: (data: unknown) => void;
  onState: (state: DiscordBotState) => void;
  logger: Logger;
  timings: GatewayTimings;
  // the time of day, only for what the owner reads
  now: () => number;
  // milliseconds that only go forward, also when the clock of the computer is set
  clock: () => number;
  random: () => number;
}

interface Connection {
  socket: GatewaySocket;
  resuming: boolean;
  greeted: boolean;
  // Ready or Resumed has arrived
  ready: boolean;
  waitingForAck: boolean;
  timers: Set<NodeJS.Timeout>;
}

export class DiscordGateway {
  private connection: Connection | null = null;
  private session: { id: string; address: string } | null = null;
  private sequence: number | null = null;
  private attempts = 0;
  private lastIdentify = Number.NEGATIVE_INFINITY;
  private retryTimer: NodeJS.Timeout | null = null;
  private botName: string | null = null;
  private stopped = false;

  constructor(private readonly options: GatewayOptions) {}

  start(): void {
    this.report('connecting');
    void this.open();
  }

  // ends the session, so the bot goes offline at once
  stop(): void {
    this.stopped = true;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.release(1000);
  }

  private async open(): Promise<void> {
    if (this.stopped) return;
    const { session } = this;
    try {
      let address: string | null;
      if (session !== null) address = session.address;
      else {
        const info = await this.options.prepare();
        if (this.stopped) return;
        if (info.remaining <= SESSION_RESERVE) throw new DiscordProblemError('rateLimited', false, Math.max(info.resetAfterMs, 60_000));
        address = gatewayAddress(info.url);
        if (address === null) throw new DiscordProblemError('gateway', false);
      }
      this.attach(this.options.connect(address), session !== null);
    } catch (error) {
      if (this.stopped) return;
      this.session = null;
      if (error instanceof DiscordProblemError) this.failed(error);
      else this.failed(new DiscordProblemError('unreachable', false));
    }
  }

  private attach(socket: GatewaySocket, resuming: boolean): void {
    const connection: Connection = { socket, resuming, greeted: false, ready: false, waitingForAck: false, timers: new Set() };
    this.connection = connection;
    this.after(connection, this.options.timings.helloMs, () => {
      if (!connection.greeted) this.lost(connection);
    });
    socket.onmessage = (event) => {
      if (this.connection !== connection) return;
      try {
        this.receive(connection, event.data);
      } catch (error) {
        // never a reason for WorldFoundry to stop
        this.options.logger.warn({ reason: error instanceof Error ? error.name : 'unknown' }, 'A message of the Discord gateway could not be processed');
      }
    };
    socket.onclose = (event) => {
      if (this.connection !== connection) return;
      this.closed(connection, event.code);
    };
    // The WebSocket of Node 22 reports a connection that could not be opened with an error and no close event. Later on
    // the close event follows and carries the code.
    socket.onerror = () => {
      if (!connection.greeted) this.lost(connection);
    };
  }

  private receive(connection: Connection, data: unknown): void {
    if (typeof data !== 'string') return;
    if (data.length > MAX_FRAME_CHARS) {
      this.lost(connection);
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      return;
    }
    const parsed = FrameSchema.safeParse(raw);
    if (!parsed.success) return;
    const { op, d, s, t } = parsed.data;
    switch (op) {
      case OP.hello:
        this.hello(connection, d);
        return;
      case OP.dispatch:
        if (s != null) this.sequence = s;
        this.dispatch(connection, t ?? '', d);
        return;
      case OP.heartbeat:
        this.beat(connection);
        return;
      case OP.heartbeatAck:
        connection.waitingForAck = false;
        return;
      case OP.reconnect:
        this.lost(connection);
        return;
      case OP.invalidSession:
        // d says whether the session can still be resumed
        if (d !== true) this.forgetSession();
        this.lost(connection);
        return;
      default:
        return;
    }
  }

  private hello(connection: Connection, d: unknown): void {
    if (connection.greeted) return;
    const parsed = HelloSchema.safeParse(d);
    if (!parsed.success) {
      this.lost(connection);
      return;
    }
    connection.greeted = true;
    this.after(connection, this.options.timings.readyMs, () => {
      if (!connection.ready) this.lost(connection);
    });
    const interval = Math.min(Math.max(parsed.data.heartbeat_interval, this.options.timings.minHeartbeatMs), MAX_HEARTBEAT_MS);
    const tick = (): void => {
      // no answer since the last one: a dead connection ("Heartbeat Interval" of the gateway page)
      if (connection.waitingForAck) {
        this.lost(connection);
        return;
      }
      connection.waitingForAck = true;
      // first the timer: a beat that cannot be sent releases the connection with all its timers
      this.after(connection, interval, tick);
      this.beat(connection);
    };
    // the first one after a random part of the interval
    this.after(connection, interval * this.options.random(), tick);
    if (connection.resuming && this.session !== null) {
      this.send(connection, { op: OP.resume, d: { token: this.options.token, session_id: this.session.id, seq: this.sequence } });
      return;
    }
    this.lastIdentify = this.options.clock();
    this.send(connection, {
      op: OP.identify,
      d: { token: this.options.token, intents: 0, properties: { os: process.platform, browser: 'WorldFoundry', device: 'WorldFoundry' } },
    });
  }

  private dispatch(connection: Connection, type: string, d: unknown): void {
    if (type === 'READY') {
      const parsed = ReadySchema.safeParse(d);
      if (parsed.success) {
        const address = gatewayAddress(parsed.data.resume_gateway_url);
        this.session = address === null ? null : { id: parsed.data.session_id, address };
        this.botName = sanitizeUntrustedText(parsed.data.user.username);
      }
      this.connected(connection);
    } else if (type === 'RESUMED') this.connected(connection);
    else if (type === 'INTERACTION_CREATE') this.options.onInteraction(d);
  }

  private connected(connection: Connection): void {
    connection.resuming = false;
    connection.ready = true;
    this.after(connection, this.options.timings.stableMs, () => {
      this.attempts = 0;
    });
    this.report('connected');
    this.options.logger.info({}, 'The Discord bot is connected');
  }

  private closed(connection: Connection, code: number): void {
    const fatal = FATAL_CODES.get(code);
    if (fatal !== undefined) {
      this.release();
      this.failed(new DiscordProblemError(fatal, true));
      return;
    }
    if (SESSION_GONE_CODES.has(code)) this.forgetSession();
    this.options.logger.info({ code }, 'The connection to Discord was closed');
    this.lost(connection);
  }

  // The connection is over; the session stays usable unless the resume itself failed
  private lost(connection: Connection): void {
    if (this.connection !== connection) return;
    if (connection.resuming) this.forgetSession();
    this.release(CLOSE_KEEP_SESSION);
    this.failed(new DiscordProblemError('unreachable', false));
  }

  private forgetSession(): void {
    this.session = null;
    this.sequence = null;
  }

  private release(code?: number): void {
    const { connection } = this;
    this.connection = null;
    if (connection === null) return;
    for (const timer of connection.timers) clearTimeout(timer);
    connection.timers.clear();
    try {
      if (code !== undefined) connection.socket.close(code);
    } catch {
      // already closed
    }
  }

  private failed(error: DiscordProblemError): void {
    if (this.stopped) return;
    if (error.fatal) {
      this.stopped = true;
      this.options.logger.warn({ problem: error.problem }, 'The Discord bot cannot connect and does not try again until its settings change');
      this.report('error', error.problem);
      return;
    }
    const { delaysMs, identifyGapMs } = this.options.timings;
    const base = delaysMs[Math.min(this.attempts, delaysMs.length - 1)] ?? 60_000;
    let delay = base * (0.5 + this.options.random() / 2);
    this.attempts += 1;
    if (this.session === null) delay = Math.max(delay, this.lastIdentify + identifyGapMs - this.options.clock());
    delay = Math.min(Math.ceil(Math.max(delay, error.retryAfterMs ?? 0)), MAX_DELAY_MS);
    // Discord ends connections now and then; that alone is nothing the owner has to know
    const short = error.problem === 'unreachable' && this.attempts <= 2;
    if (!short) this.options.logger.warn({ problem: error.problem, retryInMs: delay }, 'The Discord bot is not connected and tries again later');
    this.report(short ? 'connecting' : 'error', short ? null : error.problem, this.options.now() + delay);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.open();
    }, delay);
    this.retryTimer.unref();
  }

  // the last sequence number, or null before the first event
  private beat(connection: Connection): void {
    this.send(connection, { op: OP.heartbeat, d: this.sequence });
  }

  private send(connection: Connection, payload: unknown): void {
    try {
      connection.socket.send(JSON.stringify(payload));
    } catch {
      this.lost(connection);
    }
  }

  private after(connection: Connection, ms: number, task: () => void): void {
    const timer = setTimeout(() => {
      connection.timers.delete(timer);
      if (this.connection === connection) task();
    }, ms);
    timer.unref();
    connection.timers.add(timer);
  }

  private report(phase: DiscordBotState['phase'], problem: DiscordBotState['problem'] = null, retryAt: number | null = null): void {
    this.options.onState({ phase, botName: this.botName, problem, retryAt });
  }
}
