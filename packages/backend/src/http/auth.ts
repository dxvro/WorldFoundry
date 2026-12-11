import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { posix } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { DEFAULT_COST, hashPassword, validateNewPassword, verifyPassword, type ScryptCost } from '../auth/password.js';
import type { AuthRole, AuthStatus } from '../contract.js';
import { AppError } from './errors.js';
import { dropUpgradeAfterResponse } from './upgrade.js';

export const SESSION_COOKIE = 'cm_session';
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 3600;
// a session unused this long is gone; using it moves the end, at most once per SESSION_TOUCH_MS (one write an hour)
export const SESSION_IDLE_MS = SESSION_MAX_AGE_SECONDS * 1000;
const SESSION_TOUCH_MS = 3_600_000;
// sessions kept per credential; the oldest go first (a script that logs in again and again cannot fill the table)
const MAX_SESSIONS = 200;

// Keys are "METHOD route-pattern" of the matched route, never the requested path, so percent-encoding or
// dot segments cannot turn a protected route into a public one. Every other matched route needs a login.
// The last four entries are the catch-all patterns of the static frontend.
export const PUBLIC_ROUTES: ReadonlySet<string> = new Set([
  'GET /api/health',
  'HEAD /api/health',
  'POST /api/auth/login',
  'GET /api/auth/status',
  'POST /api/auth/logout',
  'GET /',
  'HEAD /',
  'GET /*',
  'HEAD /*',
]);

// What a guest may do besides the public routes: see the servers (without settings) and start, stop or restart them
const GUEST_ROUTES: ReadonlySet<string> = new Set([
  'GET /api/guest/servers',
  'POST /api/servers/:serverId/start',
  'POST /api/servers/:serverId/stop',
  'POST /api/servers/:serverId/restart',
]);
const CATCH_ALL_ROUTES: ReadonlySet<string> = new Set(['GET /*', 'HEAD /*']);

// Unmatched requests are answered 404, but anything that could be meant as an API path (after decoding
// and normalising) is treated as protected, so a probe cannot tell which API paths exist.
export function targetsApi(url: string): boolean {
  let path = url.split('?')[0] ?? '';
  try {
    path = decodeURIComponent(path);
  } catch {
    return true;
  }
  const normalized = posix.normalize(path.replaceAll('\\', '/')).toLowerCase();
  return normalized === '/api' || normalized.startsWith('/api/');
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const raw of (header ?? '').split(';')) {
    const part = raw.trim();
    const index = part.indexOf('=');
    if (index < 1) continue;
    const name = part.slice(0, index).trim();
    let value = part.slice(index + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      cookies[name] ??= decodeURIComponent(value);
    } catch {
      cookies[name] ??= value;
    }
  }
  return cookies;
}

export interface LoginLimiterOptions {
  maxFailures?: number;
  windowMs?: number;
  now?: () => number;
}

interface Attempts {
  failures: number;
  windowStart: number;
}

export class LoginLimiter {
  private readonly attempts = new Map<string, Attempts>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(options: LoginLimiterOptions = {}) {
    this.maxFailures = options.maxFailures ?? 5;
    this.windowMs = options.windowMs ?? 5 * 60_000;
    this.now = options.now ?? Date.now;
  }

  // seconds until the next attempt is allowed, 0 if allowed now
  retryAfterSeconds(key: string): number {
    const entry = this.attempts.get(key);
    if (entry === undefined) return 0;
    const remaining = entry.windowStart + this.windowMs - this.now();
    if (remaining <= 0) {
      this.attempts.delete(key);
      return 0;
    }
    return entry.failures >= this.maxFailures ? Math.ceil(remaining / 1000) : 0;
  }

  recordFailure(key: string): void {
    if (this.attempts.size > 1000) this.prune();
    const entry = this.attempts.get(key);
    if (entry === undefined || entry.windowStart + this.windowMs <= this.now()) {
      this.attempts.set(key, { failures: 1, windowStart: this.now() });
    } else {
      entry.failures++;
    }
  }

  reset(key: string): void {
    this.attempts.delete(key);
  }

  private prune(): void {
    for (const [key, entry] of this.attempts) {
      if (entry.windowStart + this.windowMs <= this.now()) this.attempts.delete(key);
    }
  }
}

// Where the password record lives (the database); tests and standalone use run without one
export interface CredentialSource {
  load(): Promise<string | null>;
  save(record: string): Promise<void>;
}

export interface GuestCredentialSource {
  load(): Promise<string | null>;
  save(record: string | null): Promise<void>;
}

export interface AuthOptions {
  // AUTH_TOKEN of the config file: the machine credential (Authorization: Bearer) and the initial web password
  token: string | undefined;
  limiter?: LoginLimiter;
  failureDelayMs?: number;
  store?: CredentialSource;
  sessions?: SessionSource;
  // the guest password (start, stop and restart only); without a store there are no guests
  guestStore?: GuestCredentialSource;
  cost?: ScryptCost;
  // how long a loaded password record counts as current (a reset from the command line shows up within this time)
  refreshMs?: number;
  now?: () => number;
}

// A signed-in browser. The id is the SHA-256 of the cookie value; `credential` names the password or token it was opened with.
export interface SessionRecord {
  id: string;
  credential: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
}

// Where sessions survive a restart (the database); without one they live in memory only
export interface SessionSource {
  load(): Promise<SessionRecord[]>;
  insert(record: SessionRecord): Promise<void>;
  touch(id: string, lastSeenAt: number, expiresAt: number): Promise<void>;
  remove(ids: readonly string[]): Promise<void>;
  removeAll(): Promise<void>;
}

export type CredentialKind = AuthStatus['credential'];

export class Auth {
  private readonly tokenDigest: Buffer | null;
  private readonly token: string | undefined;
  private readonly store: CredentialSource | null;
  private readonly cost: ScryptCost;
  private readonly refreshMs: number;
  private readonly now: () => number;
  private record: string | null = null;
  private readonly guestStore: GuestCredentialSource | null;
  private guestRecord: string | null = null;
  private loaded = false;
  private lastRefresh = Number.NEGATIVE_INFINITY;
  private refreshing: Promise<void> | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly sessionStore: SessionSource | null;
  private readonly sessions = new Map<string, SessionRecord>();
  private sessionsLoaded = false;
  readonly limiter: LoginLimiter;
  readonly failureDelayMs: number;

  constructor(options: AuthOptions) {
    this.token = options.token;
    this.tokenDigest = options.token === undefined ? null : digest(options.token);
    this.store = options.store ?? null;
    this.sessionStore = options.sessions ?? null;
    this.guestStore = options.guestStore ?? null;
    this.cost = options.cost ?? DEFAULT_COST;
    this.refreshMs = options.refreshMs ?? 1000;
    this.now = options.now ?? Date.now;
    this.limiter = options.limiter ?? new LoginLimiter();
    this.failureDelayMs = options.failureDelayMs ?? 400;
  }

  get enabled(): boolean {
    return this.tokenDigest !== null || this.record !== null;
  }

  // what the login form asks for: a password chosen in the UI replaces the token as the web login
  get credential(): CredentialKind {
    if (this.record !== null) return 'password';
    return this.tokenDigest === null ? 'none' : 'token';
  }

  // Reads the stored password record. Another process (the reset command) may have changed it: when the record
  // differs, every session and open socket of the old one is revoked.
  refresh(): Promise<void> {
    if (this.store === null) return this.loadSessions();
    this.refreshing ??= (async () => {
      try {
        await this.loadSessions();
        const record = await this.store?.load();
        this.guestRecord = (await this.guestStore?.load()) ?? null;
        this.lastRefresh = this.now();
        if (record === undefined) return;
        const changed = this.loaded && record !== this.record;
        this.record = record;
        this.loaded = true;
        if (changed) this.notify();
      } catch {
        // an unreadable database keeps the last known state
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  async refreshIfStale(): Promise<void> {
    if (this.store !== null && (!this.loaded || this.now() - this.lastRefresh >= this.refreshMs)) await this.refresh();
    else if (!this.sessionsLoaded) await this.loadSessions();
  }

  // The sessions of the last run, once. Expired ones and those of an older password are dropped on the way.
  private async loadSessions(): Promise<void> {
    if (this.sessionsLoaded || this.sessionStore === null) {
      this.sessionsLoaded = true;
      return;
    }
    try {
      const rows = await this.sessionStore.load();
      this.sessionsLoaded = true;
      for (const row of rows) if (!this.sessions.has(row.id)) this.sessions.set(row.id, row);
    } catch {
      // an unreadable database: no restored sessions, a fresh login works
      this.sessionsLoaded = true;
    }
  }

  private credentialTag(): string {
    return this.sessionValue();
  }

  // names the current guest password; '' when there is none (or no login at all, where guests make no sense)
  private guestTag(): string {
    return this.guestRecord === null || !this.enabled ? '' : digest(`worldfoundry-guest:${this.guestRecord}`).toString('hex');
  }

  private roleOfRecord(record: SessionRecord): AuthRole | null {
    if (record.expiresAt <= this.now()) return null;
    const owner = this.credentialTag();
    if (owner !== '' && record.credential === owner) return 'owner';
    const guest = this.guestTag();
    return guest !== '' && record.credential === guest ? 'guest' : null;
  }

  private isLive(record: SessionRecord): boolean {
    return this.roleOfRecord(record) !== null;
  }

  get guestsEnabled(): boolean {
    return this.guestTag() !== '';
  }

  // drops what can never be used again: expired sessions and those of an older password, and the oldest beyond the limit
  private prune(): string[] {
    const dead: string[] = [];
    for (const [id, record] of this.sessions) {
      if (!this.isLive(record)) {
        this.sessions.delete(id);
        dead.push(id);
      }
    }
    const live = [...this.sessions.values()].sort((a, b) => a.lastSeenAt - b.lastSeenAt);
    for (const record of live.slice(0, Math.max(0, live.length - MAX_SESSIONS + 1))) {
      this.sessions.delete(record.id);
      dead.push(record.id);
    }
    return dead;
  }

  private persist(task: (store: SessionSource) => Promise<void>): Promise<void> {
    if (this.sessionStore === null) return Promise.resolve();
    return task(this.sessionStore).catch(() => undefined);
  }

  // A new session for a browser that just signed in; returns the cookie value
  async createSession(role: AuthRole = 'owner'): Promise<string> {
    await this.loadSessions();
    const dead = this.prune();
    const value = randomBytes(32).toString('hex');
    const now = this.now();
    const record: SessionRecord = { id: digest(value).toString('hex'), credential: role === 'guest' ? this.guestTag() : this.credentialTag(), createdAt: now, lastSeenAt: now, expiresAt: now + SESSION_IDLE_MS };
    this.sessions.set(record.id, record);
    await this.persist(async (store) => {
      await store.remove(dead);
      await store.insert(record);
    });
    return value;
  }

  // Signing out of one browser: its session is gone for good
  async endSession(cookie: string | undefined): Promise<void> {
    if (cookie === undefined) return;
    const id = digest(cookie).toString('hex');
    if (!this.sessions.delete(id)) return;
    await this.persist((store) => store.remove([id]));
  }

  // Signing out everywhere: every session ends and every open socket closes
  async endAllSessions(): Promise<void> {
    this.sessions.clear();
    await this.persist((store) => store.removeAll());
    this.notify();
  }

  onCredentialChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // a faulty subscriber must not stop the others
      }
    }
  }

  // The machine credential: Authorization: Bearer <AUTH_TOKEN>. It keeps working after a password was chosen.
  verifyToken(candidate: string): boolean {
    return this.tokenDigest !== null && timingSafeEqual(digest(candidate), this.tokenDigest);
  }

  // The web login: the stored password when there is one, otherwise the token
  async verifyLogin(candidate: string): Promise<boolean> {
    await this.refresh();
    if (this.record !== null) return verifyPassword(candidate, this.record);
    return this.verifyToken(candidate);
  }

  // The guest login: only when a guest password is set and a login is in place
  async verifyGuest(candidate: string): Promise<boolean> {
    await this.refresh();
    return this.guestsEnabled && this.guestRecord !== null && verifyPassword(candidate, this.guestRecord);
  }

  // A new guest password (every guest session of the old one ends) or none (guests can no longer sign in)
  async setGuestPassword(password: string | null): Promise<void> {
    if (this.guestStore === null) throw new Error('No store for the guest password is available.');
    const record = password === null ? null : await hashPassword(password, this.cost);
    await this.guestStore.save(record);
    this.guestRecord = record;
    const dead = this.prune();
    await this.persist((store) => store.remove(dead));
  }

  async setPassword(password: string): Promise<void> {
    if (this.store === null) throw new Error('No store for the password is available.');
    const record = await hashPassword(password, this.cost);
    await this.store.save(record);
    this.record = record;
    this.loaded = true;
    this.lastRefresh = this.now();
    // the sessions of the old password can never be used again
    this.sessions.clear();
    await this.persist((store) => store.removeAll());
    this.notify();
  }

  // Names the current web login (a new password has a new salt): sessions opened with another one are dead.
  sessionValue(): string {
    const material = this.record !== null ? `pw:${this.record}` : this.token;
    return material === undefined ? '' : digest(`worldfoundry-session:${material}`).toString('hex');
  }

  private sessionRole(candidate: string): AuthRole | null {
    const record = this.sessions.get(digest(candidate).toString('hex'));
    const role = record === undefined ? null : this.roleOfRecord(record);
    if (record === undefined || role === null) return null;
    const now = this.now();
    if (now - record.lastSeenAt >= SESSION_TOUCH_MS) {
      record.lastSeenAt = now;
      record.expiresAt = now + SESSION_IDLE_MS;
      void this.persist((store) => store.touch(record.id, record.lastSeenAt, record.expiresAt));
    }
    return role;
  }

  // who sent the request: the owner (bearer token, owner session, or anyone when there is no login), a guest, or nobody
  roleOf(request: FastifyRequest): AuthRole | null {
    if (!this.enabled) return 'owner';
    const header = request.headers.authorization;
    if (header !== undefined) {
      const match = /^Bearer\s+(.+)$/i.exec(header);
      if (match?.[1] !== undefined && this.verifyToken(match[1].trim())) return 'owner';
    }
    const cookie = parseCookies(request.headers.cookie)[SESSION_COOKIE];
    return cookie === undefined ? null : this.sessionRole(cookie);
  }

  isAuthenticated(request: FastifyRequest): boolean {
    return this.roleOf(request) !== null;
  }

  // secure: the browser reached WorldFoundry over HTTPS (through a trusted proxy), so the cookie never travels in plain text
  async loginCookie(secure = false, role: AuthRole = 'owner'): Promise<string> {
    return `${SESSION_COOKIE}=${await this.createSession(role)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}${secure ? '; Secure' : ''}`;
  }

  clearCookie(secure = false): string {
    return `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;
  }
}

const loginBody = z
  .object({ token: z.string().min(1).max(500).optional(), password: z.string().min(1).max(500).optional() })
  .refine((value) => value.token !== undefined || value.password !== undefined, { message: 'Password is missing' });
const passwordBody = z.object({ currentPassword: z.string().max(500).optional(), newPassword: z.string().max(500) });
const guestBody = z.object({ password: z.string().max(500).nullable() }).strict();
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function registerAuth(app: FastifyInstance, auth: Auth): void {
  app.addHook('onRequest', async (request, reply) => {
    await auth.refreshIfStale();
    const role = auth.roleOf(request);
    if (role === 'owner') return;
    if (role === 'guest') {
      const route = `${request.method} ${request.routeOptions.url ?? ''}`;
      if (GUEST_ROUTES.has(route) || (PUBLIC_ROUTES.has(route) && !(CATCH_ALL_ROUTES.has(route) && targetsApi(request.url)))) return;
      if (request.is404 && !targetsApi(request.url)) return;
      dropUpgradeAfterResponse(request, reply);
      throw new AppError(403, 'GUEST_FORBIDDEN', 'Guests can only start, stop and restart servers.');
    }
    if (request.is404) {
      if (!targetsApi(request.url)) return;
    } else {
      const route = `${request.method} ${request.routeOptions.url ?? ''}`;
      // the static catch-all also matches /api/... paths that have no route of their own; those stay protected
      if (PUBLIC_ROUTES.has(route) && !(CATCH_ALL_ROUTES.has(route) && targetsApi(request.url))) return;
    }
    dropUpgradeAfterResponse(request, reply);
    throw new AppError(401, 'UNAUTHORIZED', 'Sign-in required. Please sign in.');
  });

  const status = (request: FastifyRequest): AuthStatus => ({
    authRequired: auth.enabled,
    authenticated: auth.isAuthenticated(request),
    credential: auth.credential,
    role: auth.roleOf(request),
  });

  const throttle = (request: FastifyRequest, reply: FastifyReply): void => {
    const retryAfter = auth.limiter.retryAfterSeconds(request.ip);
    if (retryAfter > 0) {
      void reply.header('Retry-After', String(retryAfter));
      throw new AppError(429, 'TOO_MANY_ATTEMPTS', `Too many failed sign-in attempts. Please try again in ${retryAfter} seconds.`, {
        retryAfterSeconds: retryAfter,
      }, { seconds: retryAfter });
    }
  };

  app.get('/api/auth/status', async (request): Promise<AuthStatus> => status(request));

  app.post('/api/auth/login', async (request, reply) => {
    const body = loginBody.parse(request.body);
    const candidate = body.password ?? body.token ?? '';
    if (!auth.enabled) return { authRequired: false, authenticated: true, credential: 'none', role: 'owner' } satisfies AuthStatus;
    throttle(request, reply);
    const role = (await auth.verifyLogin(candidate)) ? 'owner' : (await auth.verifyGuest(candidate)) ? 'guest' : null;
    if (role === null) {
      auth.limiter.recordFailure(request.ip);
      await wait(auth.failureDelayMs);
      throw new AppError(401, 'INVALID_TOKEN', auth.credential === 'password' ? 'The password is invalid.' : 'The access token is invalid.');
    }
    auth.limiter.reset(request.ip);
    void reply.header('Set-Cookie', await auth.loginCookie(request.protocol === 'https', role));
    return { authRequired: true, authenticated: true, credential: auth.credential, role } satisfies AuthStatus;
  });

  // Choose or change the web password. With a login in place the current password (or, before the first change,
  // the access token) must be given again, and a wrong one counts like a wrong login. Success revokes every other
  // session: the cookie value follows the password, and the response carries the new one for this browser.
  app.post('/api/auth/password', async (request, reply) => {
    const body = passwordBody.parse(request.body ?? {});
    const problem = validateNewPassword(body.newPassword);
    if (problem !== null) throw new AppError(422, 'PASSWORD_TOO_WEAK', problem);
    await auth.refresh();
    if (auth.enabled) {
      throttle(request, reply);
      if (body.currentPassword === undefined || !(await auth.verifyLogin(body.currentPassword))) {
        auth.limiter.recordFailure(request.ip);
        await wait(auth.failureDelayMs);
        throw new AppError(403, 'CURRENT_PASSWORD_WRONG', auth.credential === 'password' ? 'The current password is wrong.' : 'The current password (or the access token) is wrong.');
      }
      auth.limiter.reset(request.ip);
      if (body.currentPassword === body.newPassword) {
        throw new AppError(422, 'PASSWORD_UNCHANGED', 'The new password must differ from the current one.');
      }
    }
    await auth.setPassword(body.newPassword);
    void reply.header('Set-Cookie', await auth.loginCookie(request.protocol === 'https'));
    return { authRequired: true, authenticated: true, credential: 'password', role: 'owner' } satisfies AuthStatus;
  });

  // the guest password: friends sign in with it and may only start, stop and restart servers
  app.get('/api/auth/guest', async () => ({ enabled: auth.guestsEnabled, available: auth.enabled }));
  app.put('/api/auth/guest', async (request) => {
    const body = guestBody.parse(request.body ?? {});
    if (!auth.enabled) throw new AppError(409, 'GUEST_NEEDS_LOGIN', 'Guests need a login: set a password for WorldFoundry first.');
    if (body.password !== null) {
      const problem = validateNewPassword(body.password);
      if (problem !== null) throw new AppError(422, 'PASSWORD_TOO_WEAK', problem);
      if (await auth.verifyLogin(body.password)) throw new AppError(422, 'GUEST_PASSWORD_SAME', 'The guest password must differ from your own password.');
    }
    await auth.setGuestPassword(body.password);
    return { enabled: auth.guestsEnabled, available: true };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    await auth.endSession(parseCookies(request.headers.cookie)[SESSION_COOKIE]);
    void reply.header('Set-Cookie', auth.clearCookie(request.protocol === 'https'));
    return { authenticated: false };
  });

  // every browser has to sign in again (a lost phone, a shared computer); the access token for scripts stays valid
  app.post('/api/auth/logout-all', async (request, reply) => {
    await auth.endAllSessions();
    void reply.header('Set-Cookie', auth.clearCookie(request.protocol === 'https'));
    return { authenticated: false };
  });
}
