import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ActivityLog } from '../../activity/log.js';
import { validateNewPassword } from '../../auth/password.js';
import { CreateMemberSchema, UpdateMemberSchema, toMemberView, type UserStore } from '../../auth/users.js';
import type { AccountView, AuthStatus, SessionView } from '../../contract.js';
import type { EventBus } from '../../events/bus.js';
import { registerAccess } from '../access.js';
import { signedInStatus, type Auth, type GuessTarget } from '../auth.js';
import { AppError } from '../errors.js';
import { acquireAttempt, attemptOr429, type LoginAttempt } from '../login-limiter.js';
import { OWNER, SHARED_GUEST, actorOf, principalOfMember, type Principal } from '../permissions.js';
import { SESSION_COOKIE, originOf, parseCookies } from '../sessions.js';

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

export interface AuthExtras {
  users?: UserStore;
  activity?: ActivityLog;
  // tells about addresses that were blocked after too many failed sign-ins (notifications)
  bus?: EventBus;
}

export function registerAuth(app: FastifyInstance, auth: Auth, extras: AuthExtras = {}): void {
  const { users, activity, bus } = extras;
  // records a failed attempt and reports the one that blocks the address (with the full client IP)
  const fail = (attempt: LoginAttempt, ip: string): void => {
    if (attempt.fail()) bus?.emit({ type: 'auth.blocked', ip, minutes: auth.limiter.blockMinutes });
  };
  // whether a new password of a guest or a friend is the owner's
  const isOwnPassword = (password: string, reply: FastifyReply): Promise<boolean> => {
    attemptOr429(auth.acquireComparison(), reply);
    return auth.verifyLogin(password);
  };
  registerAccess(app, auth, extras);

  const status = (request: FastifyRequest): AuthStatus => {
    const { principal } = request;
    return {
      authRequired: auth.enabled,
      authenticated: principal !== null,
      credential: auth.credential,
      role: principal?.role ?? null,
      name: principal?.name ?? null,
      servers: principal?.servers === null || principal === null ? null : [...principal.servers],
    };
  };

  const signedIn = (principal: Principal): AuthStatus => signedInStatus(auth, principal);

  // counts for the address and for the account; both refuse with the same answer
  const beginAttempt = (request: FastifyRequest, reply: FastifyReply, target: GuessTarget = { scope: 'confirm', name: '' }): LoginAttempt => {
    const address = acquireAttempt(auth.limiter, request, reply);
    let account: LoginAttempt;
    try {
      account = attemptOr429(auth.acquireAccount(request, target), reply);
    } catch (error) {
      address.release();
      throw error;
    }
    return {
      fail: () => {
        account.fail();
        return address.fail();
      },
      // the failures of an account stay: a sign-in of the owner must not give someone who is guessing a fresh start
      reset: () => {
        account.release();
        address.reset();
      },
      release: () => {
        account.release();
        address.release();
      },
    };
  };

  app.get('/api/auth/status', async (request): Promise<AuthStatus> => status(request));

  app.post('/api/auth/login', async (request, reply) => {
    const body = LoginSchema.parse(request.body);
    const candidate = body.password ?? body.token ?? '';
    if (!auth.enabled) return { authRequired: false, authenticated: true, credential: 'none', role: 'owner', name: null, servers: null } satisfies AuthStatus;
    const username = body.username?.trim() ?? '';
    const attempt = beginAttempt(request, reply, { scope: 'login', name: username });
    let principal: Principal | null = null;
    try {
      if (username !== '') {
        const member = await auth.verifyMember(username, candidate);
        if (member !== null) principal = principalOfMember(member);
      } else if (await auth.verifyLogin(candidate)) principal = OWNER;
      else if (await auth.verifyGuest(candidate)) principal = SHARED_GUEST;
      if (principal === null) {
        fail(attempt, request.ip);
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
          fail(attempt, request.ip);
          await activity?.record({ actorKind: 'anonymous', action: 'login.failed', detail: { ip: request.ip, step: 'code' } });
          await wait(auth.failureDelayMs);
          throw new AppError(401, 'TOTP_INVALID', 'The code is wrong or was already used. Enter the current code of your authenticator app.');
        }
      }
      // only the owner clears prior failures so friends or guests cannot reset owner-password guesses
      if (principal.kind === 'owner') attempt.reset();
    } finally {
      attempt.release();
    }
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
      const attempt = beginAttempt(request, reply);
      try {
        if (body.currentPassword === undefined || !(await auth.verifyLogin(body.currentPassword))) {
          fail(attempt, request.ip);
          await wait(auth.failureDelayMs);
          throw new AppError(403, 'CURRENT_PASSWORD_WRONG', auth.credential === 'password' ? 'The current password is wrong.' : 'The current password (or the access token) is wrong.');
        }
        attempt.reset();
      } finally {
        attempt.release();
      }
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
  const needsLogin = (): void => {
    if (!auth.enabled || !auth.totpAvailable) throw new AppError(409, 'TOTP_NEEDS_LOGIN', 'Two-step login needs a password for WorldFoundry.');
  };
  const alreadyEnabled = (): AppError => new AppError(409, 'TOTP_ALREADY_ENABLED', 'Two-step login is already enabled. Switch it off first.');
  app.get('/api/auth/totp', async () => {
    await auth.refresh();
    return { enabled: auth.totpEnabled, available: auth.enabled && auth.totpAvailable };
  });
  app.post('/api/auth/totp/setup', async (request, reply) => {
    const body = TotpSetupSchema.parse(request.body ?? {});
    await auth.refresh();
    needsLogin();
    if (auth.totpEnabled) throw alreadyEnabled();
    const attempt = beginAttempt(request, reply);
    try {
      if (!(await auth.verifyLogin(body.currentPassword))) {
        fail(attempt, request.ip);
        await wait(auth.failureDelayMs);
        throw new AppError(403, 'CURRENT_PASSWORD_WRONG', auth.credential === 'password' ? 'The current password is wrong.' : 'The current password (or the access token) is wrong.');
      }
      attempt.reset();
    } finally {
      attempt.release();
    }
    // re-check after the async password verification so a concurrent enable cannot be overwritten
    if (auth.totpEnabled) throw alreadyEnabled();
    return auth.beginTotp('owner');
  });
  app.post('/api/auth/totp/enable', async (request, reply) => {
    const body = TotpEnableSchema.parse(request.body ?? {});
    await auth.refresh();
    needsLogin();
    if (auth.totpEnabled) throw alreadyEnabled();
    const attempt = beginAttempt(request, reply);
    try {
      const outcome = await auth.enableTotp(body.code);
      if (outcome === 'already-enabled') throw alreadyEnabled();
      if (outcome === 'invalid') {
        fail(attempt, request.ip);
        await wait(auth.failureDelayMs);
        throw new AppError(422, 'TOTP_INVALID', 'The code is wrong or was already used. Enter the current code of your authenticator app.');
      }
    } finally {
      attempt.release();
    }
    await activity?.record({ actorKind: 'owner', action: 'totp.enabled' });
    return { enabled: true, available: true };
  });
  app.post('/api/auth/totp/disable', async (request, reply) => {
    const body = TotpDisableSchema.parse(request.body ?? {});
    await auth.refresh();
    needsLogin();
    const attempt = beginAttempt(request, reply);
    try {
      if (!(await auth.verifyLogin(body.currentPassword))) {
        fail(attempt, request.ip);
        await wait(auth.failureDelayMs);
        throw new AppError(403, 'CURRENT_PASSWORD_WRONG', auth.credential === 'password' ? 'The current password is wrong.' : 'The current password (or the access token) is wrong.');
      }
      if (auth.totpEnabled && !(await auth.verifyTotp(body.code))) {
        fail(attempt, request.ip);
        await wait(auth.failureDelayMs);
        throw new AppError(422, 'TOTP_INVALID', 'The code is wrong or was already used. Enter the current code of your authenticator app.');
      }
      attempt.reset();
    } finally {
      attempt.release();
    }
    await auth.disableTotp();
    await activity?.record({ actorKind: 'owner', action: 'totp.disabled' });
    return { enabled: false, available: true };
  });

  // the guest password: friends sign in with it and may only start, stop and restart servers
  app.get('/api/auth/guest', async () => ({ enabled: auth.guestsEnabled, available: auth.enabled }));
  app.put('/api/auth/guest', async (request, reply) => {
    const body = GuestPasswordSchema.parse(request.body ?? {});
    if (!auth.enabled) throw new AppError(409, 'GUEST_NEEDS_LOGIN', 'Guests need a login: set a password for WorldFoundry first.');
    if (body.password !== null) {
      const problem = validateNewPassword(body.password);
      if (problem !== null) throw new AppError(422, 'PASSWORD_TOO_WEAK', problem);
      if (await isOwnPassword(body.password, reply)) throw new AppError(422, 'GUEST_PASSWORD_SAME', 'The guest password must differ from your own password.');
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
      if (await isOwnPassword(body.password, reply)) throw new AppError(422, 'ACCOUNT_PASSWORD_SAME', 'The password of an account must differ from your own password.');
      const created = await users.create(body);
      await auth.reloadMembers();
      await activity?.record({ actorKind: 'owner', action: 'account.created', detail: { name: created.name, role: created.role } });
      void reply.code(201);
      return created;
    });
    app.patch('/api/auth/users/:userId', async (request, reply): Promise<AccountView> => {
      const { userId } = userParams.parse(request.params);
      const body = UpdateMemberSchema.parse(request.body ?? {});
      if (body.password !== undefined && (await isOwnPassword(body.password, reply))) {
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
    app.post('/api/auth/users/:userId/logout', async (request): Promise<{ ended: number }> => {
      const { userId } = userParams.parse(request.params);
      const name = (await users.all()).find((row) => row.id === userId)?.name;
      if (name === undefined) throw new AppError(404, 'USER_NOT_FOUND', 'The account was not found.');
      const ended = await auth.endMemberSessions(userId);
      await activity?.record({ actorKind: 'owner', action: 'account.signed-out', detail: { name } });
      return { ended };
    });
    // a friend changes the password of their own account; the other sessions of the account end
    app.post('/api/auth/me/password', async (request, reply): Promise<AuthStatus> => {
      const principal = request.principal;
      if (principal?.kind !== 'member' || principal.userId === null) throw new AppError(403, 'ACCOUNT_FORBIDDEN', 'Only accounts of friends change their password here.');
      const body = OwnPasswordSchema.parse(request.body ?? {});
      const attempt = beginAttempt(request, reply, { scope: 'confirm', name: principal.name ?? '' });
      try {
        if ((await auth.verifyMember(principal.name ?? '', body.currentPassword)) === null) {
          fail(attempt, request.ip);
          await wait(auth.failureDelayMs);
          throw new AppError(403, 'CURRENT_PASSWORD_WRONG', 'The current password is wrong.');
        }
      } finally {
        attempt.release();
      }
      if (body.currentPassword === body.newPassword) throw new AppError(422, 'PASSWORD_UNCHANGED', 'The new password must differ from the current one.');
      await users.update(principal.userId, { password: body.newPassword });
      await auth.reloadMembers();
      await activity?.record({ ...actorOf(principal), action: 'password.changed' });
      const member = (await users.members()).find((entry) => entry.id === principal.userId);
      if (member === undefined) throw new AppError(404, 'USER_NOT_FOUND', 'The account was not found.');
      const fresh = principalOfMember(member);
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
