import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { DEFAULT_COST, hashPassword, verifyPassword, type ScryptCost } from '../auth/password.js';
import type { AuthStatus } from '../contract.js';
import { generateTotpSecret, matchTotp, otpauthUri, type TotpRecord, type TotpSource } from '../auth/totp.js';
import type { Member } from '../auth/users.js';
import { isLocalAddress, isLoopbackAddress } from '../lib/network.js';
import { LoginLimiter, limiterKey } from './login-limiter.js';
import { OWNER, SHARED_GUEST, principalOfMember, type Principal } from './permissions.js';
import { MAX_SESSIONS, SESSION_COOKIE, SESSION_IDLE_MS, SESSION_MAX_AGE_SECONDS, SESSION_MAX_LIFETIME_MS, SESSION_TOUCH_MS, parseCookies, type SessionOrigin, type SessionRecord, type SessionSource } from './sessions.js';

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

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

// Which password a guess is for, for the limit per account: the sign-in, or the confirmation of someone signed in. They
// count apart, so strangers cannot keep a signed-in owner from changing the password. The name '' is the login without
// a name, which the owner and the guest password share.
export interface GuessTarget {
  scope: 'login' | 'confirm';
  name: string;
}

// What a request says with "Authorization: Bearer". retryAfter: seconds the address has to wait, its tokens are not looked
// at until then; reached: this wrong token is the one that filled the limit
export interface TokenCheck {
  valid: boolean;
  retryAfter: number;
  reached: boolean;
}

const NO_TOKEN: TokenCheck = { valid: false, retryAfter: 0, reached: false };

// a proxy in front adds one of these; programs on this computer do not
const FORWARDING_HEADERS = ['x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-real-ip', 'forwarded', 'via'] as const;

const accountName = (name: string): string => name.trim().toLocaleLowerCase('en-US');

export type CredentialKind = AuthStatus['credential'];
export type AuthMethod = 'none' | 'bearer' | 'session';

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
  private readonly sessionListeners = new Set<(sessionId: string) => void>();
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
  // guesses for one account from all addresses together (see acquireAccount)
  private readonly accountLimiter: LoginLimiter;
  // Wrong access tokens per address. Apart from the sign-in, so a script with an old token does not keep its owner out.
  private readonly tokenLimiter: LoginLimiter;
  // how often someone signed in may ask whether a password is the owner's (see acquireComparison)
  private readonly comparisons: LoginLimiter;
  // Requests through a public link. They may not use the access token (it has no second step), and
  // they are never the owner just because no login is set up.
  isFromInternet: (request: FastifyRequest) => boolean = () => false;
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
    this.accountLimiter = new LoginLimiter({ maxFailures: 30, windowMs: 15 * 60_000, maxKeys: 10_000, now: this.now });
    this.tokenLimiter = new LoginLimiter({ maxKeys: 10_000, now: this.now });
    this.comparisons = new LoginLimiter({ maxFailures: 30, windowMs: 15 * 60_000, now: this.now });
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

  async enableTotp(code: string): Promise<'enabled' | 'invalid' | 'already-enabled'> {
    await this.loadTotp();
    if (this.totpRecord !== null) {
      this.pendingTotp = null;
      return 'already-enabled';
    }
    const pending = this.pendingTotp;
    if (pending === null || pending.expiresAt < this.now() || this.totpSource === null) return 'invalid';
    const step = matchTotp(pending.secret, code, this.now(), null);
    if (step === null) return 'invalid';
    this.totpRecord = { secret: pending.secret, usedStep: step, enabledAt: this.now() };
    this.pendingTotp = null;
    await this.totpSource.save(this.totpRecord);
    return 'enabled';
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
    if (Math.min(record.expiresAt, record.createdAt + SESSION_MAX_LIFETIME_MS) <= this.now()) return null;
    const owner = this.credentialTag();
    if (owner !== '' && record.credential === owner) return OWNER;
    const guest = this.guestTag();
    if (guest !== '' && record.credential === guest) return SHARED_GUEST;
    // accounts of friends need a login of the owner in place, like the guest password
    if (!this.enabled) return null;
    const member = this.members.find((entry) => this.memberTag(entry) === record.credential);
    return member === undefined ? null : principalOfMember(member);
  }

  private isLive(record: SessionRecord): boolean {
    return this.principalOfRecord(record) !== null;
  }

  get guestsEnabled(): boolean {
    return this.guestTag() !== '';
  }

  // drops what can never be used again: expired sessions and those of an older password, and the oldest beyond the limit per credential
  private prune(addingCredential?: string): string[] {
    const dead: string[] = [];
    const byCredential = new Map<string, SessionRecord[]>();
    for (const [id, record] of this.sessions) {
      if (!this.isLive(record)) {
        this.sessions.delete(id);
        dead.push(id);
        continue;
      }
      let list = byCredential.get(record.credential);
      if (list === undefined) {
        list = [];
        byCredential.set(record.credential, list);
      }
      list.push(record);
    }
    for (const [credential, list] of byCredential) {
      const keep = credential === addingCredential ? MAX_SESSIONS - 1 : MAX_SESSIONS;
      if (list.length <= keep) continue;
      list.sort((a, b) => a.lastSeenAt - b.lastSeenAt);
      for (const record of list.slice(0, list.length - keep)) {
        this.sessions.delete(record.id);
        dead.push(record.id);
      }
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
    const member = principal.kind === 'member' ? this.members.find((entry) => entry.id === principal.userId) : undefined;
    const credential = member !== undefined ? this.memberTag(member) : principal.kind === 'guest' ? this.guestTag() : this.credentialTag();
    const dead = this.prune(credential);
    const value = randomBytes(32).toString('hex');
    const now = this.now();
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

  // Signing out of one browser: its session is gone for good and its open sockets close
  async endSession(cookie: string | undefined): Promise<void> {
    if (cookie === undefined) return;
    await this.loadSessions();
    const id = digest(cookie).toString('hex');
    if (this.sessions.delete(id)) await this.persist((store) => store.remove([id]));
    this.notifySessionEnded(id);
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

  // Signs out one browser (by the id the list shows); only its open sockets close
  async endSessionById(id: string): Promise<boolean> {
    await this.loadSessions();
    if (!this.sessions.delete(id)) return false;
    await this.persist((store) => store.remove([id]));
    this.notifySessionEnded(id);
    return true;
  }

  // Signs an account out everywhere; returns how many browsers that were
  async endMemberSessions(userId: string): Promise<number> {
    await this.loadSessions();
    const ids = [...this.sessions.values()].filter((record) => this.principalOfRecord(record)?.userId === userId).map((record) => record.id);
    for (const id of ids) this.sessions.delete(id);
    await this.persist((store) => store.remove(ids));
    for (const id of ids) this.notifySessionEnded(id);
    return ids.length;
  }

  // the id of the session a request carries, or null
  sessionIdOf(request: FastifyRequest): string | null {
    const cookie = parseCookies(request.headers.cookie)[SESSION_COOKIE];
    return cookie === undefined ? null : digest(cookie).toString('hex');
  }

  // Whether a session id is still valid right now, without extending its expiry (used by open sockets)
  isSessionLive(id: string): boolean {
    const record = this.sessions.get(id);
    return record !== undefined && this.isLive(record);
  }

  // called when a single session was ended (only its open sockets close)
  onSessionEnded(listener: (sessionId: string) => void): () => void {
    this.sessionListeners.add(listener);
    return () => this.sessionListeners.delete(listener);
  }

  private notifySessionEnded(sessionId: string): void {
    for (const listener of [...this.sessionListeners]) {
      try {
        listener(sessionId);
      } catch {
        // a faulty subscriber must not stop the others
      }
    }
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

  // One attempt for an account, whatever address it comes from: the limit per address alone gives someone with many
  // addresses many guesses. It must not lock the owner out, so where the client is known it only counts and never refuses.
  // Names nobody has are counted alike; the answer would otherwise tell which accounts exist.
  acquireAccount(request: FastifyRequest, target: GuessTarget): ReturnType<LoginLimiter['acquire']> {
    const name = accountName(target.name);
    // hashed: the client chooses the name
    const key = digest(`${target.scope}:${name}`).toString('hex');
    if (!this.isKnownClient(request, name)) return this.accountLimiter.acquire(key);
    return { ok: true, attempt: { fail: () => this.accountLimiter.recordFailure(key), reset: () => undefined, release: () => undefined } };
  }

  // Setting the password of a guest or a friend tells whether it is the owner's. A thief of a session could guess that way,
  // so every comparison counts, whatever its answer and wherever it comes from; only someone signed in as the owner gets here.
  acquireComparison(): ReturnType<LoginLimiter['acquire']> {
    const result = this.comparisons.acquire('owner');
    if (result.ok) result.attempt.fail();
    return result;
  }

  // the own network, or an address from where this account signed in and still is; for the login without a name only an
  // address of the owner, because a guest could guess the owner's password from theirs
  private isKnownClient(request: FastifyRequest, name: string): boolean {
    // A visitor through a public link whose address is not passed on seems to come from this computer; so do the
    // sessions of other people, which therefore say nothing either.
    if (isLocalAddress(request.ip)) return !this.isFromInternet(request);
    const address = limiterKey(request.ip);
    for (const record of this.sessions.values()) {
      if (record.ip == null || limiterKey(record.ip) !== address) continue;
      const principal = this.principalOfRecord(record);
      if (name === '' ? principal?.kind === 'owner' : principal?.kind === 'member' && accountName(principal.name ?? '') === name) return true;
    }
    return false;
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
    const key = accountName(name);
    const member = this.members.find((entry) => accountName(entry.name) === key);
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

  private sessionPrincipalById(id: string): Principal | null {
    const record = this.sessions.get(id);
    const principal = record === undefined ? null : this.principalOfRecord(record);
    if (record === undefined || principal === null) return null;
    const now = this.now();
    if (now - record.lastSeenAt >= SESSION_TOUCH_MS) {
      record.lastSeenAt = now;
      record.expiresAt = Math.min(now + SESSION_IDLE_MS, record.createdAt + SESSION_MAX_LIFETIME_MS);
      void this.persist((store) => store.touch(record.id, record.lastSeenAt, record.expiresAt));
    }
    return principal;
  }

  // Looks at the access token of a request and counts a wrong one; call it once per request. An address over the limit
  // cannot use the right token either, or a guesser would notice it.
  checkToken(request: FastifyRequest): TokenCheck {
    const header = request.headers.authorization;
    if (!this.enabled || header === undefined || this.isFromInternet(request)) return NO_TOKEN;
    const token = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim();
    if (token === undefined) return NO_TOKEN;
    // Programs on this computer are never refused: nobody else can have their address, except through a proxy that
    // is missing in TRUST_PROXY. Those requests share one place of their own in the limiter.
    const own = isLoopbackAddress(request.ip) || request.ip === request.socket.localAddress;
    const proxied = own && FORWARDING_HEADERS.some((name) => request.headers[name] !== undefined);
    if (own && !proxied) return { ...NO_TOKEN, valid: this.verifyToken(token) };
    const key = proxied ? 'proxy' : request.ip;
    const retryAfter = this.tokenLimiter.retryAfterSeconds(key);
    if (retryAfter > 0) return { ...NO_TOKEN, retryAfter };
    if (this.verifyToken(token)) return { ...NO_TOKEN, valid: true };
    return { ...NO_TOKEN, reached: this.tokenLimiter.recordFailure(key) };
  }

  // who sent the request, how it was authenticated, and the session id when a session cookie was used
  authenticate(request: FastifyRequest, token: TokenCheck = this.checkToken(request)): { principal: Principal; sessionId: string | null; method: AuthMethod } | null {
    if (!this.enabled) return this.isFromInternet(request) ? null : { principal: OWNER, sessionId: null, method: 'none' };
    if (token.valid) return { principal: OWNER, sessionId: null, method: 'bearer' };
    const cookie = parseCookies(request.headers.cookie)[SESSION_COOKIE];
    if (cookie === undefined) return null;
    const id = digest(cookie).toString('hex');
    const principal = this.sessionPrincipalById(id);
    return principal === null ? null : { principal, sessionId: id, method: 'session' };
  }

  // secure: the browser reached WorldFoundry over HTTPS (through a trusted proxy), so the cookie never travels in plain text
  async loginCookie(secure = false, principal: Principal = OWNER, origin: SessionOrigin | null = null): Promise<string> {
    return `${SESSION_COOKIE}=${await this.createSession(principal, origin)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_AGE_SECONDS}${secure ? '; Secure' : ''}`;
  }

  clearCookie(secure = false): string {
    return `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;
  }
}

export const signedInStatus = (auth: Auth, principal: Principal): AuthStatus => ({
  authRequired: true,
  authenticated: true,
  credential: auth.credential,
  role: principal.role,
  name: principal.name,
  servers: principal.servers === null ? null : [...principal.servers],
});
