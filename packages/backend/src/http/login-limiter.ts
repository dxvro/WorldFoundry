import { isIPv6 } from 'node:net';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from './errors.js';

// Groups IPv6 clients by their /64 network (a client can pick any address in it) and unwraps IPv4-mapped IPv6
// addresses to IPv4 so both spellings share one bucket.
export function limiterKey(address: string): string {
  const zone = address.indexOf('%');
  const bare = zone === -1 ? address : address.slice(0, zone);
  if (!isIPv6(bare)) return address;
  let expanded = bare;
  if (expanded.includes('.')) {
    const split = expanded.lastIndexOf(':');
    const octets = expanded
      .slice(split + 1)
      .split('.')
      .map(Number);
    const [a = 0, b = 0, c = 0, d = 0] = octets;
    expanded = `${expanded.slice(0, split + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = expanded.split('::');
  let groups: number[];
  if (halves.length === 2) {
    const left = halves[0] === '' ? [] : (halves[0] ?? '').split(':').map((part) => parseInt(part, 16));
    const right = halves[1] === '' ? [] : (halves[1] ?? '').split(':').map((part) => parseInt(part, 16));
    groups = [...left, ...new Array<number>(Math.max(0, 8 - left.length - right.length)).fill(0), ...right];
  } else {
    groups = expanded.split(':').map((part) => parseInt(part, 16));
  }
  if (groups.length !== 8) return address;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
  }
  return `${g0.toString(16)}:${g1.toString(16)}:${g2.toString(16)}:${g3.toString(16)}::/64`;
}

export interface LoginLimiterOptions {
  maxFailures?: number;
  windowMs?: number;
  // most keys kept at a time; needed where the client chooses the key. Default: no limit
  maxKeys?: number;
  now?: () => number;
}

export interface LoginAttempt {
  // finishes this attempt as a failure; true when it is the one that blocks the address
  fail(): boolean;
  // finishes this attempt as an owner success, clearing prior failures for the address
  reset(): void;
  // releases the in-flight slot without recording a failure (safe to call in finally)
  release(): void;
}

interface Attempts {
  failures: number;
  inFlight: number;
  windowStart: number;
}

export class LoginLimiter {
  private readonly attempts = new Map<string, Attempts>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(options: LoginLimiterOptions = {}) {
    this.maxFailures = options.maxFailures ?? 5;
    this.windowMs = options.windowMs ?? 5 * 60_000;
    this.maxKeys = options.maxKeys ?? Number.POSITIVE_INFINITY;
    this.now = options.now ?? Date.now;
  }

  private current(normalized: string, now: number): Attempts | undefined {
    const entry = this.attempts.get(normalized);
    if (entry === undefined) return undefined;
    if (entry.failures > 0 && entry.windowStart + this.windowMs <= now) {
      entry.failures = 0;
      if (entry.inFlight === 0) {
        this.attempts.delete(normalized);
        return undefined;
      }
    }
    return entry;
  }

  // seconds until the next attempt is allowed, 0 if allowed now
  retryAfterSeconds(key: string): number {
    const now = this.now();
    const entry = this.current(limiterKey(key), now);
    if (entry === undefined) return 0;
    if (entry.failures >= this.maxFailures) {
      return Math.max(1, Math.ceil((entry.windowStart + this.windowMs - now) / 1000));
    }
    return entry.failures + entry.inFlight >= this.maxFailures ? 1 : 0;
  }

  // Reserves one attempt slot so parallel checks cannot exceed maxFailures together with recorded failures.
  acquire(key: string): { ok: true; attempt: LoginAttempt } | { ok: false; retryAfter: number } {
    const now = this.now();
    const normalized = limiterKey(key);
    if (this.attempts.size > 1000) this.prune(now);
    const entry = this.current(normalized, now);
    if (entry !== undefined) {
      if (entry.failures >= this.maxFailures) {
        return { ok: false, retryAfter: Math.max(1, Math.ceil((entry.windowStart + this.windowMs - now) / 1000)) };
      }
      if (entry.failures + entry.inFlight >= this.maxFailures) {
        return { ok: false, retryAfter: 1 };
      }
      entry.inFlight++;
    } else {
      if (this.maxFailures <= 0) return { ok: false, retryAfter: 1 };
      this.add(normalized, { failures: 0, inFlight: 1, windowStart: now });
    }
    let finished = false;
    return {
      ok: true,
      attempt: {
        fail: (): boolean => {
          if (finished) return false;
          finished = true;
          const failNow = this.now();
          const current = this.current(normalized, failNow);
          if (current === undefined) {
            this.add(normalized, { failures: 1, inFlight: 0, windowStart: failNow });
            return this.maxFailures <= 1;
          }
          if (current.inFlight > 0) current.inFlight--;
          if (current.failures === 0) current.windowStart = failNow;
          current.failures++;
          return current.failures === this.maxFailures;
        },
        reset: (): void => {
          if (finished) return;
          finished = true;
          const current = this.attempts.get(normalized);
          if (current === undefined) return;
          if (current.inFlight > 0) current.inFlight--;
          current.failures = 0;
          if (current.inFlight === 0) this.attempts.delete(normalized);
        },
        release: (): void => {
          if (finished) return;
          finished = true;
          const current = this.attempts.get(normalized);
          if (current === undefined) return;
          if (current.inFlight > 0) current.inFlight--;
          if (current.inFlight === 0 && current.failures === 0) this.attempts.delete(normalized);
        },
      },
    };
  }

  // true when this failure is the one that blocks the address
  recordFailure(key: string): boolean {
    const now = this.now();
    const normalized = limiterKey(key);
    if (this.attempts.size > 1000) this.prune(now);
    const entry = this.current(normalized, now);
    if (entry === undefined) {
      this.add(normalized, { failures: 1, inFlight: 0, windowStart: now });
      return this.maxFailures <= 1;
    }
    if (entry.failures === 0) entry.windowStart = now;
    entry.failures++;
    return entry.failures === this.maxFailures;
  }

  get size(): number {
    return this.attempts.size;
  }

  // When it is full, the key with the fewest failures makes room (the oldest of them): freeing a key that is nearly
  // blocked would take as many failures for every other key.
  private add(key: string, entry: Attempts): void {
    if (this.attempts.size >= this.maxKeys) {
      let weakest: [string, Attempts] | null = null;
      for (const candidate of this.attempts) {
        if (candidate[1].inFlight === 0 && (weakest === null || candidate[1].failures < weakest[1].failures)) weakest = candidate;
      }
      if (weakest !== null) this.attempts.delete(weakest[0]);
    }
    this.attempts.set(key, entry);
  }

  get blockMinutes(): number {
    return Math.ceil(this.windowMs / 60_000);
  }

  reset(key: string): void {
    const normalized = limiterKey(key);
    const entry = this.attempts.get(normalized);
    if (entry === undefined) return;
    entry.failures = 0;
    if (entry.inFlight === 0) this.attempts.delete(normalized);
  }

  private prune(now: number): void {
    for (const [key, entry] of this.attempts) {
      if (entry.inFlight === 0 && entry.windowStart + this.windowMs <= now) this.attempts.delete(key);
    }
  }
}

// One attempt of this address, or 429 when it had too many failed ones
export const acquireAttempt = (limiter: LoginLimiter, request: FastifyRequest, reply: FastifyReply): LoginAttempt => attemptOr429(limiter.acquire(request.ip), reply);

export function attemptOr429(result: ReturnType<LoginLimiter['acquire']>, reply: FastifyReply): LoginAttempt {
  if (result.ok) return result.attempt;
  void reply.header('Retry-After', String(result.retryAfter));
  throw new AppError(
    429,
    'TOO_MANY_ATTEMPTS',
    `Too many failed attempts. Please try again in ${result.retryAfter} seconds.`,
    { retryAfterSeconds: result.retryAfter },
    { seconds: result.retryAfter },
  );
}
