import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { posix } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { DEFAULT_COST, hashPassword, validateNewPassword, verifyPassword, type ScryptCost } from '../auth/password.js';
import type { AccountView, AuthRole, AuthStatus, SessionView } from '../contract.js';
import { generateTotpSecret, matchTotp, otpauthUri, type TotpRecord, type TotpSource } from '../auth/totp.js';
import { CreateMemberSchema, UpdateMemberSchema, toMemberView, type Member, type UserStore } from '../auth/users.js';
import type { ActivityLog } from '../activity/log.js';
import type { EventBus } from '../events/bus.js';
import { AppError } from './errors.js';
import { OWNER, SHARED_GUEST, permits, seesServer, type Principal } from './permissions.js';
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

  // true when this failure is the one that blocks the address
  recordFailure(key: string): boolean {
    if (this.attempts.size > 1000) this.prune();
    const entry = this.attempts.get(key);
    if (entry === undefined || entry.windowStart + this.windowMs <= this.now()) {
      this.attempts.set(key, { failures: 1, windowStart: this.now() });
      return this.maxFailures <= 1;
    }
    entry.failures++;
    return entry.failures === this.maxFailures;
  }

  get blockMinutes(): number {
    return Math.ceil(this.windowMs / 60_000);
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

// The accounts of friends (table users); without a source there are none
export interface MemberSource {
  members(): Promise<Member[]>;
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
  users?: MemberSource;
  // the second step of the owner's login (codes of an authenticator app); without a source there is none
  totp?: TotpSource;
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
  userAgent?: string | null;
  ip?: string | null;
}

// where a browser signs in from, for the list of signed-in devices
export interface SessionOrigin {
  userAgent: string | null;
  ip: string | null;
}

export const originOf = (request: FastifyRequest): SessionOrigin => {
  const agent = request.headers['user-agent'];
  return { userAgent: typeof agent === 'string' && agent !== '' ? agent.slice(0, 300) : null, ip: request.ip };
};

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
  private readonly sessionListeners = new Set<() => void>();
  private readonly memberSource: MemberSource | null;
  private members: Member[] = [];
  // checked against for unknown account names, so a wrong name costs as long as a wrong password
  private dummyRecord: Promise<string> | null = null;
  private readonly sessionStore: SessionSource | null;
  private readonly sessions = new Map<string, SessionRecord>();
  private sessionsLoaded = false;
  private readonly totpSource: TotpSource | null;
  private totpRecord: TotpRecord | null = null;
  // a key shown for setting up the authenticator app, until a code of it confirms it
  private pendingTotp: { secret: string; expiresAt: number } | null = null;
  readonly limiter: LoginLimiter;
  readonly failureDelayMs: number;

  constructor(options: AuthOptions) {
    this.token = options.token;
    this.tokenDigest = options.token === undefined ? null : digest(options.token);
    this.store = options.store ?? null;
    this.sessionStore = options.sessions ?? null;
    this.guestStore = options.guestStore ?? null;
    this.memberSource = options.users ?? null;
    this.totpSource = options.totp ?? null;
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
    if (this.store === null) return this.loadSessions().then(() => this.loadMembers()).then(() => this.loadTotp());
    this.refreshing ??= (async () => {
      try {
        await this.loadSessions();
        await this.loadMembers();
        await this.loadTotp();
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

  private async loadTotp(): Promise<void> {
    if (this.totpSource === null) return;
    try {
      this.totpRecord = await this.totpSource.load();
    } catch {
      // keeps the last known state
    }
  }

  // whether the owner's login asks for a code of the authenticator app
  get totpEnabled(): boolean {
    return this.totpRecord !== null;
  }

  get totpAvailable(): boolean {
    return this.totpSource !== null;
  }

  // Checks a code of the owner's authenticator app; each code works only once
  async verifyTotp(code: string): Promise<boolean> {
    await this.loadTotp();
    const record = this.totpRecord;
    if (record === null || this.totpSource === null) return false;
    const step = matchTotp(record.secret, code, this.now(), record.usedStep);
    if (step === null) return false;
    this.totpRecord = { ...record, usedStep: step };
    await this.totpSource.save(this.totpRecord);
    return true;
  }

  // A new key for the authenticator app; it counts only once a code of it was confirmed
  beginTotp(account: string): { secret: string; uri: string } {
    const secret = generateTotpSecret();
    this.pendingTotp = { secret, expiresAt: this.now() + 15 * 60_000 };
    return { secret, uri: otpauthUri(secret, account) };
  }

  async enableTotp(code: string): Promise<boolean> {
    const pending = this.pendingTotp;
    if (pending === null || pending.expiresAt < this.now() || this.totpSource === null) return false;
    const step = matchTotp(pending.secret, code, this.now(), null);
    if (step === null) return false;
    this.totpRecord = { secret: pending.secret, usedStep: step, enabledAt: this.now() };
    this.pendingTotp = null;
    await this.totpSource.save(this.totpRecord);
    return true;
  }

  async disableTotp(): Promise<void> {
    if (this.totpSource === null) return;
    this.totpRecord = null;
    this.pendingTotp = null;
    await this.totpSource.save(null);
  }

  private async loadMembers(): Promise<void> {
    if (this.memberSource === null) return;
    try {
      this.members = await this.memberSource.members();
    } catch {
      // an unreadable database keeps the last known accounts
    }
  }

  // After an account was created, changed or deleted: sessions of an old password or a deleted account end, and every
  // open socket reconnects so a narrower server list applies at once.
  async reloadMembers(): Promise<void> {
    await this.loadMembers();
    const dead = this.prune();
    await this.persist((store) => store.remove(dead));
    this.notify();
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

  private memberTag(member: Member): string {
    return digest(`worldfoundry-member:${member.id}:${member.passwordHash}`).toString('hex');
  }

  private principalOfRecord(record: SessionRecord): Principal | null {
    if (record.expiresAt <= this.now()) return null;
    const owner = this.credentialTag();
    if (owner !== '' && record.credential === owner) return OWNER;
    const guest = this.guestTag();
    if (guest !== '' && record.credential === guest) return SHARED_GUEST;
    // accounts of friends need a login of the owner in place, like the guest password
    if (!this.enabled) return null;
    const member = this.members.find((entry) => this.memberTag(entry) === record.credential);
    return member === undefined ? null : { role: member.role, kind: 'member', userId: member.id, name: member.name, servers: member.servers };
  }

  private isLive(record: SessionRecord): boolean {
    return this.principalOfRecord(record) !== null;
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
  async createSession(principal: Principal = OWNER, origin: SessionOrigin | null = null): Promise<string> {
    await this.loadSessions();
    const dead = this.prune();
    const value = randomBytes(32).toString('hex');
    const now = this.now();
    const member = principal.kind === 'member' ? this.members.find((entry) => entry.id === principal.userId) : undefined;
    const credential = member !== undefined ? this.memberTag(member) : principal.kind === 'guest' ? this.guestTag() : this.credentialTag();
    const record: SessionRecord = {
      id: digest(value).toString('hex'),
      credential,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + SESSION_IDLE_MS,
      userAgent: origin?.userAgent ?? null,
      ip: origin?.ip ?? null,
    };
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

  // The browsers that are signed in now, newest activity first
  async listSessions(): Promise<Array<SessionRecord & { principal: Principal }>> {
    await this.loadSessions();
    const live: Array<SessionRecord & { principal: Principal }> = [];
    for (const record of this.sessions.values()) {
      const principal = this.principalOfRecord(record);
      if (principal !== null) live.push({ ...record, principal });
    }
    return live.sort((a, b) => b.lastSeenAt - a.lastSeenAt);
  }

  // Signs out one browser (by the id the list shows); its open sockets close
  async endSessionById(id: string): Promise<boolean> {
    await this.loadSessions();
    if (!this.sessions.delete(id)) return false;
    await this.persist((store) => store.remove([id]));
    for (const listener of [...this.sessionListeners]) {
      try {
        listener();
      } catch {
        // a faulty subscriber must not stop the others
      }
    }
    return true;
  }

  // the id of the session a request carries, or null
  sessionIdOf(request: FastifyRequest): string | null {
    const cookie = parseCookies(request.headers.cookie)[SESSION_COOKIE];
    return cookie === undefined ? null : digest(cookie).toString('hex');
  }

  // called when single sessions were ended (the open sockets have to sign in again)
  onSessionEnded(listener: () => void): () => void {
    this.sessionListeners.add(listener);
    return () => this.sessionListeners.delete(listener);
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

  // The login of a friend's account: name and own password. Returns the account, or null.
  async verifyMember(name: string, candidate: string): Promise<Member | null> {
    await this.refresh();
    if (!this.enabled) return null;
    const key = name.trim().toLocaleLowerCase('en-US');
    const member = this.members.find((entry) => entry.name.toLocaleLowerCase('en-US') === key);
    // a password check also for unknown names, so the answer time does not tell which names exist
    this.dummyRecord ??= hashPassword(randomBytes(16).toString('hex'), this.cost);
    const ok = await verifyPassword(candidate, member?.passwordHash ?? (await this.dummyRecord));
    return ok && member !== undefined ? member : null;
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

  private sessionPrincipal(candidate: string): Principal | null {
    const record = this.sessions.get(digest(candidate).toString('hex'));
    const principal = record === undefined ? null : this.principalOfRecord(record);
    if (record === undefined || principal === null) return null;
    const now = this.now();
    if (now - record.lastSeenAt >= SESSION_TOUCH_MS) {
      record.lastSeenAt = now;
      record.expiresAt = now + SESSION_IDLE_MS;
      void this.persist((store) => store.touch(record.id, record.lastSeenAt, record.expiresAt));
    }
    return principal;
  }

  // who sent the request: the owner (bearer token, owner session, or anyone when there is no login), a guest, a friend's
  // account, or nobody
  principalOf(request: FastifyRequest): Principal | null {
    if (!this.enabled) return OWNER;
    const header = request.headers.authorization;
    if (header !== undefined) {
      const match = /^Bearer\s+(.+)$/i.exec(header);
      if (match?.[1] !== undefined && this.verifyToken(match[1].trim())) return OWNER;
    }
    const cookie = parseCookies(request.headers.cookie)[SESSION_COOKIE];
    return cookie === undefined ? null : this.sessionPrincipal(cookie);
  }

  roleOf(request: FastifyRequest): AuthRole | null {
    return this.principalOf(request)?.role ?? null;
  }

  isAuthenticated(request: FastifyRequest): boolean {
    return this.roleOf(request) !== null;
  }

  // secure: the browser reached WorldFoundry over HTTPS (through a trusted proxy), so the cookie never travels in plain text
  async loginCookie(secure = false, principal: Principal = OWNER, origin: SessionOrigin | null = null): Promise<string> {
    return `${SESSION_COOKIE}=${await this.createSession(principal, origin)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}${secure ? '; Secure' : ''}`;
  }

  clearCookie(secure = false): string {
    return `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;
  }
}

export const LoginSchema = z
  .object({
    token: z.string().min(1).max(500).optional(),
    password: z.string().min(1).max(500).optional(),
    username: z.string().max(64).optional(),
    // the code of the owner's authenticator app, when two-step login is on
    code: z.string().max(16).optional(),
  })
  .refine((value) => value.token !== undefined || value.password !== undefined, { message: 'Password is missing' });
export const PasswordChangeSchema = z.object({ currentPassword: z.string().max(500).optional(), newPassword: z.string().max(500) });
export const OwnPasswordSchema = z.object({ currentPassword: z.string().max(500), newPassword: z.string().max(500) }).strict();
export const TotpSetupSchema = z.object({ currentPassword: z.string().max(500) }).strict();
export const TotpEnableSchema = z.object({ code: z.string().max(16) }).strict();
export const TotpDisableSchema = z.object({ currentPassword: z.string().max(500), code: z.string().max(16) }).strict();
export const GuestPasswordSchema = z.object({ password: z.string().max(500).nullable() }).strict();
const userParams = z.object({ userId: z.string().min(1).max(64) });
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

declare module 'fastify' {
  interface FastifyRequest {
    // who sent the request; null: nobody signed in (only public routes get that far)
    principal: Principal | null;
  }
}

export interface AuthExtras {
  users?: UserStore;
  activity?: ActivityLog;
  // tells about addresses that were blocked after too many failed sign-ins (notifications)
  bus?: EventBus;
}

const serverIdOf = (request: FastifyRequest): string | undefined => {
  const params = request.params as Record<string, unknown> | undefined;
  const value = params?.serverId;
  return typeof value === 'string' ? value : undefined;
};

export function actorOf(principal: Principal | null): { actorKind: 'owner' | 'guest' | 'member' | 'anonymous'; actorName: string | null } {
  if (principal === null) return { actorKind: 'anonymous', actorName: null };
  return { actorKind: principal.kind, actorName: principal.name };
}

export function registerAuth(app: FastifyInstance, auth: Auth, extras: AuthExtras = {}): void {
  const { users, activity, bus } = extras;
  // a failed sign-in; the one that blocks the address is reported
  const failed = (ip: string): void => {
    if (auth.limiter.recordFailure(ip)) bus?.emit({ type: 'auth.blocked', ip, minutes: auth.limiter.blockMinutes });
  };
  app.decorateRequest('principal', null);
  app.addHook('onRequest', async (request, reply) => {
    await auth.refreshIfStale();
    const principal = auth.principalOf(request);
    request.principal = principal;
    if (principal?.role === 'owner') return;
    const route = `${request.method} ${request.routeOptions.url ?? ''}`;
    // the static catch-all also matches /api/... paths that have no route of their own; those stay protected
    const isPublic = !request.is404 && PUBLIC_ROUTES.has(route) && !(CATCH_ALL_ROUTES.has(route) && targetsApi(request.url));
    if (isPublic || (request.is404 && !targetsApi(request.url))) return;
    if (principal === null) {
      dropUpgradeAfterResponse(request, reply);
      throw new AppError(401, 'UNAUTHORIZED', 'Sign-in required. Please sign in.');
    }
    if (request.is404 || !permits(principal, request.method, request.routeOptions.url ?? '')) {
      dropUpgradeAfterResponse(request, reply);
      if (principal.role === 'guest') throw new AppError(403, 'GUEST_FORBIDDEN', 'Guests can only start, stop and restart servers.');
      throw new AppError(403, 'ACCOUNT_FORBIDDEN', 'Your account may not do this. Ask the owner of WorldFoundry.');
    }
    const serverId = serverIdOf(request);
    if (serverId !== undefined && !seesServer(principal, serverId)) {
      dropUpgradeAfterResponse(request, reply);
      throw new AppError(403, 'SERVER_FORBIDDEN', 'Your account has no access to this server.');
    }
  });

  // every change made through the API lands in the activity log, with who made it
  if (activity !== undefined) {
    app.addHook('onResponse', async (request, reply) => {
      if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') return;
      const route = request.routeOptions.url ?? '';
      if (!route.startsWith('/api/') || route.startsWith('/api/auth/') || reply.statusCode >= 400) return;
      await activity.record({
        ...actorOf(request.principal),
        action: `${request.method} ${route}`,
        serverId: serverIdOf(request) ?? null,
        detail: { status: reply.statusCode },
      });
    });
  }

  const status = (request: FastifyRequest): AuthStatus => {
    const principal = auth.principalOf(request);
    return {
      authRequired: auth.enabled,
      authenticated: principal !== null,
      credential: auth.credential,
      role: principal?.role ?? null,
      name: principal?.name ?? null,
      servers: principal?.servers === null || principal === null ? null : [...principal.servers],
    };
  };

  const signedIn = (principal: Principal): AuthStatus => ({
    authRequired: true,
    authenticated: true,
    credential: auth.credential,
    role: principal.role,
    name: principal.name,
    servers: principal.servers === null ? null : [...principal.servers],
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
    const body = LoginSchema.parse(request.body);
    const candidate = body.password ?? body.token ?? '';
    if (!auth.enabled) return { authRequired: false, authenticated: true, credential: 'none', role: 'owner', name: null, servers: null } satisfies AuthStatus;
    throttle(request, reply);
    const username = body.username?.trim() ?? '';
    let principal: Principal | null = null;
    if (username !== '') {
      const member = await auth.verifyMember(username, candidate);
      if (member !== null) principal = { role: member.role, kind: 'member', userId: member.id, name: member.name, servers: member.servers };
    } else if (await auth.verifyLogin(candidate)) principal = OWNER;
    else if (await auth.verifyGuest(candidate)) principal = SHARED_GUEST;
    if (principal === null) {
      failed(request.ip);
      await activity?.record({ actorKind: 'anonymous', action: 'login.failed', detail: { ip: request.ip, ...(username === '' ? {} : { name: username }) } });
      await wait(auth.failureDelayMs);
      if (username !== '') throw new AppError(401, 'INVALID_LOGIN', 'The name or the password is wrong.');
      throw new AppError(401, 'INVALID_TOKEN', auth.credential === 'password' ? 'The password is invalid.' : 'The access token is invalid.');
    }
    if (principal.kind === 'owner' && auth.totpEnabled) {
      const code = body.code?.trim() ?? '';
      // the password was right: the form asks for the code next
      if (code === '') throw new AppError(401, 'TOTP_REQUIRED', 'Enter the code of your authenticator app.');
      if (!(await auth.verifyTotp(code))) {
        failed(request.ip);
        await activity?.record({ actorKind: 'anonymous', action: 'login.failed', detail: { ip: request.ip, step: 'code' } });
        await wait(auth.failureDelayMs);
        throw new AppError(401, 'TOTP_INVALID', 'The code is wrong or was already used. Enter the current code of your authenticator app.');
      }
    }
    auth.limiter.reset(request.ip);
    if (principal.userId !== null) await users?.touchLogin(principal.userId);
    await activity?.record({ ...actorOf(principal), action: 'login', detail: { ip: request.ip } });
    void reply.header('Set-Cookie', await auth.loginCookie(request.protocol === 'https', principal, originOf(request)));
    return signedIn(principal);
  });

  // Choose or change the web password. With a login in place the current password (or, before the first change,
  // the access token) must be given again, and a wrong one counts like a wrong login. Success revokes every other
  // session: the cookie value follows the password, and the response carries the new one for this browser.
  app.post('/api/auth/password', async (request, reply) => {
    const body = PasswordChangeSchema.parse(request.body ?? {});
    const problem = validateNewPassword(body.newPassword);
    if (problem !== null) throw new AppError(422, 'PASSWORD_TOO_WEAK', problem);
    await auth.refresh();
    if (auth.enabled) {
      throttle(request, reply);
      if (body.currentPassword === undefined || !(await auth.verifyLogin(body.currentPassword))) {
        failed(request.ip);
        await wait(auth.failureDelayMs);
        throw new AppError(403, 'CURRENT_PASSWORD_WRONG', auth.credential === 'password' ? 'The current password is wrong.' : 'The current password (or the access token) is wrong.');
      }
      auth.limiter.reset(request.ip);
      if (body.currentPassword === body.newPassword) {
        throw new AppError(422, 'PASSWORD_UNCHANGED', 'The new password must differ from the current one.');
      }
    }
    await auth.setPassword(body.newPassword);
    await activity?.record({ actorKind: 'owner', action: 'password.changed' });
    void reply.header('Set-Cookie', await auth.loginCookie(request.protocol === 'https', OWNER, originOf(request)));
    return { authRequired: true, authenticated: true, credential: 'password', role: 'owner', name: null, servers: null } satisfies AuthStatus;
  });

  // Two-step login of the owner: a code of an authenticator app after the password. Setting it up and switching it
  // off need the password again; a forgotten phone is handled by `worldfoundry reset-password` on the machine.
  const checkOwnerPassword = async (request: FastifyRequest, reply: FastifyReply, candidate: string): Promise<void> => {
    throttle(request, reply);
    if (!(await auth.verifyLogin(candidate))) {
      failed(request.ip);
      await wait(auth.failureDelayMs);
      throw new AppError(403, 'CURRENT_PASSWORD_WRONG', auth.credential === 'password' ? 'The current password is wrong.' : 'The current password (or the access token) is wrong.');
    }
  };
  const needsLogin = (): void => {
    if (!auth.enabled || !auth.totpAvailable) throw new AppError(409, 'TOTP_NEEDS_LOGIN', 'Two-step login needs a password for WorldFoundry.');
  };
  app.get('/api/auth/totp', async () => {
    await auth.refresh();
    return { enabled: auth.totpEnabled, available: auth.enabled && auth.totpAvailable };
  });
  app.post('/api/auth/totp/setup', async (request, reply) => {
    const body = TotpSetupSchema.parse(request.body ?? {});
    needsLogin();
    await checkOwnerPassword(request, reply, body.currentPassword);
    auth.limiter.reset(request.ip);
    return auth.beginTotp('owner');
  });
  app.post('/api/auth/totp/enable', async (request) => {
    const body = TotpEnableSchema.parse(request.body ?? {});
    needsLogin();
    if (!(await auth.enableTotp(body.code))) {
      throw new AppError(422, 'TOTP_INVALID', 'The code is wrong or was already used. Enter the current code of your authenticator app.');
    }
    await activity?.record({ actorKind: 'owner', action: 'totp.enabled' });
    return { enabled: true, available: true };
  });
  app.post('/api/auth/totp/disable', async (request, reply) => {
    const body = TotpDisableSchema.parse(request.body ?? {});
    needsLogin();
    await checkOwnerPassword(request, reply, body.currentPassword);
    if (auth.totpEnabled && !(await auth.verifyTotp(body.code))) {
      failed(request.ip);
      await wait(auth.failureDelayMs);
      throw new AppError(422, 'TOTP_INVALID', 'The code is wrong or was already used. Enter the current code of your authenticator app.');
    }
    auth.limiter.reset(request.ip);
    await auth.disableTotp();
    await activity?.record({ actorKind: 'owner', action: 'totp.disabled' });
    return { enabled: false, available: true };
  });

  // the guest password: friends sign in with it and may only start, stop and restart servers
  app.get('/api/auth/guest', async () => ({ enabled: auth.guestsEnabled, available: auth.enabled }));
  app.put('/api/auth/guest', async (request) => {
    const body = GuestPasswordSchema.parse(request.body ?? {});
    if (!auth.enabled) throw new AppError(409, 'GUEST_NEEDS_LOGIN', 'Guests need a login: set a password for WorldFoundry first.');
    if (body.password !== null) {
      const problem = validateNewPassword(body.password);
      if (problem !== null) throw new AppError(422, 'PASSWORD_TOO_WEAK', problem);
      if (await auth.verifyLogin(body.password)) throw new AppError(422, 'GUEST_PASSWORD_SAME', 'The guest password must differ from your own password.');
    }
    await auth.setGuestPassword(body.password);
    await activity?.record({ actorKind: 'owner', action: body.password === null ? 'guest-password.removed' : 'guest-password.set' });
    return { enabled: auth.guestsEnabled, available: true };
  });

  if (users !== undefined) {
    const needsLogin = (): void => {
      if (!auth.enabled) throw new AppError(409, 'ACCOUNTS_NEED_LOGIN', 'Accounts need a login: set a password for WorldFoundry first.');
    };
    // accounts of friends: the owner manages them
    app.get('/api/auth/users', async (): Promise<AccountView[]> => (await users.all()).map(toMemberView));
    app.post('/api/auth/users', async (request, reply): Promise<AccountView> => {
      needsLogin();
      const body = CreateMemberSchema.parse(request.body ?? {});
      if (await auth.verifyLogin(body.password)) throw new AppError(422, 'ACCOUNT_PASSWORD_SAME', 'The password of an account must differ from your own password.');
      const created = await users.create(body);
      await auth.reloadMembers();
      await activity?.record({ actorKind: 'owner', action: 'account.created', detail: { name: created.name, role: created.role } });
      void reply.code(201);
      return created;
    });
    app.patch('/api/auth/users/:userId', async (request): Promise<AccountView> => {
      const { userId } = userParams.parse(request.params);
      const body = UpdateMemberSchema.parse(request.body ?? {});
      if (body.password !== undefined && (await auth.verifyLogin(body.password))) {
        throw new AppError(422, 'ACCOUNT_PASSWORD_SAME', 'The password of an account must differ from your own password.');
      }
      const updated = await users.update(userId, body);
      await auth.reloadMembers();
      await activity?.record({ actorKind: 'owner', action: 'account.changed', detail: { name: updated.name, fields: Object.keys(body).filter((key) => key !== 'password').concat(body.password === undefined ? [] : ['password']) } });
      return updated;
    });
    app.delete('/api/auth/users/:userId', async (request, reply) => {
      const { userId } = userParams.parse(request.params);
      const name = (await users.all()).find((row) => row.id === userId)?.name ?? null;
      await users.remove(userId);
      await auth.reloadMembers();
      await activity?.record({ actorKind: 'owner', action: 'account.deleted', detail: { name } });
      return reply.code(204).send();
    });
    // a friend changes the password of their own account; the other sessions of the account end
    app.post('/api/auth/me/password', async (request, reply): Promise<AuthStatus> => {
      const principal = request.principal;
      if (principal?.kind !== 'member' || principal.userId === null) throw new AppError(403, 'ACCOUNT_FORBIDDEN', 'Only accounts of friends change their password here.');
      const body = OwnPasswordSchema.parse(request.body ?? {});
      throttle(request, reply);
      if ((await auth.verifyMember(principal.name ?? '', body.currentPassword)) === null) {
        failed(request.ip);
        await wait(auth.failureDelayMs);
        throw new AppError(403, 'CURRENT_PASSWORD_WRONG', 'The current password is wrong.');
      }
      auth.limiter.reset(request.ip);
      if (body.currentPassword === body.newPassword) throw new AppError(422, 'PASSWORD_UNCHANGED', 'The new password must differ from the current one.');
      if (await auth.verifyLogin(body.newPassword)) throw new AppError(422, 'ACCOUNT_PASSWORD_SAME', 'Please choose another password.');
      await users.update(principal.userId, { password: body.newPassword });
      await auth.reloadMembers();
      await activity?.record({ ...actorOf(principal), action: 'password.changed' });
      const member = (await users.members()).find((entry) => entry.id === principal.userId);
      if (member === undefined) throw new AppError(404, 'USER_NOT_FOUND', 'The account was not found.');
      const fresh: Principal = { role: member.role, kind: 'member', userId: member.id, name: member.name, servers: member.servers };
      void reply.header('Set-Cookie', await auth.loginCookie(request.protocol === 'https', fresh, originOf(request)));
      return signedIn(fresh);
    });
  }

  // the signed-in browsers (owner): who, which browser, from where, last seen; and signing out a single one
  const sessionParams = z.object({ sessionId: z.string().regex(/^[0-9a-f]{64}$/) });
  app.get('/api/auth/sessions', async (request): Promise<{ sessions: SessionView[] }> => {
    const current = auth.sessionIdOf(request);
    return {
      sessions: (await auth.listSessions()).map((record) => ({
        id: record.id,
        kind: record.principal.kind,
        role: record.principal.role,
        name: record.principal.name,
        createdAt: record.createdAt,
        lastSeenAt: record.lastSeenAt,
        userAgent: record.userAgent ?? null,
        ip: record.ip ?? null,
        current: record.id === current,
      })),
    };
  });
  app.delete('/api/auth/sessions/:sessionId', async (request, reply) => {
    const { sessionId } = sessionParams.parse(request.params);
    if (!(await auth.endSessionById(sessionId))) throw new AppError(404, 'SESSION_NOT_FOUND', 'This sign-in has already ended.');
    await activity?.record({ ...actorOf(request.principal), action: 'session.ended' });
    return reply.status(204).send();
  });

  app.post('/api/auth/logout', async (request, reply) => {
    await auth.endSession(parseCookies(request.headers.cookie)[SESSION_COOKIE]);
    void reply.header('Set-Cookie', auth.clearCookie(request.protocol === 'https'));
    return { authenticated: false };
  });

  // every browser has to sign in again (a lost phone, a shared computer); the access token for scripts stays valid
  app.post('/api/auth/logout-all', async (request, reply) => {
    await auth.endAllSessions();
    await activity?.record({ actorKind: 'owner', action: 'sessions.ended' });
    void reply.header('Set-Cookie', auth.clearCookie(request.protocol === 'https'));
    return { authenticated: false };
  });
}
