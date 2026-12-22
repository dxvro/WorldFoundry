import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ActivityLog } from '../../activity/log.js';
import { AcceptInviteSchema, CheckInviteSchema, CreateInviteSchema, type InviteStore } from '../../auth/invites.js';
import type { AuthStatus, InviteCreated, InvitePreview, InviteView } from '../../contract.js';
import { signedInStatus, type Auth } from '../auth.js';
import { AppError } from '../errors.js';
import { LoginLimiter, acquireAttempt } from '../login-limiter.js';
import { actorOf, principalOfMember } from '../permissions.js';
import { originOf } from '../sessions.js';

const inviteParams = z.object({ inviteId: z.string().min(1).max(64) });

// Invitation links for friends. The owner makes and takes them back; checking and accepting one is public, because the
// friend has no account yet (PUBLIC_ROUTES in access.ts).
export function registerInviteRoutes(app: FastifyInstance, { auth, invites, activity }: { auth: Auth; invites: InviteStore; activity: ActivityLog }): void {
  const needsLogin = (): void => {
    if (!auth.enabled) throw new AppError(409, 'ACCOUNTS_NEED_LOGIN', 'Accounts need a login: set a password for WorldFoundry first.');
  };

  // a limiter of its own: a friend with an old link must not block the sign-in of everybody behind the same address
  const limiter = new LoginLimiter({ maxFailures: 10 });
  const limited = async <T>(request: FastifyRequest, reply: FastifyReply, task: () => Promise<T>): Promise<T> => {
    const attempt = acquireAttempt(limiter, request, reply);
    try {
      return await task();
    } catch (error) {
      // only a wrong link counts, not a password that is too short
      if (error instanceof AppError && error.code === 'INVITE_INVALID') attempt.fail();
      throw error;
    } finally {
      attempt.release();
    }
  };

  app.get('/api/auth/invites', async (): Promise<InviteView[]> => invites.list());

  app.post('/api/auth/invites', async (request, reply): Promise<InviteCreated> => {
    needsLogin();
    const created = await invites.create(CreateInviteSchema.parse(request.body ?? {}));
    await activity.record({ actorKind: 'owner', action: 'invite.created', detail: { name: created.invite.name, role: created.invite.role } });
    void reply.code(201);
    return created;
  });

  app.delete('/api/auth/invites/:inviteId', async (request, reply) => {
    const removed = await invites.remove(inviteParams.parse(request.params).inviteId);
    await activity.record({ actorKind: 'owner', action: 'invite.removed', detail: { name: removed.name } });
    return reply.code(204).send();
  });

  // the token travels in the body, so it appears in no log of addresses
  app.post('/api/auth/invites/check', async (request, reply): Promise<InvitePreview> => {
    const { token } = CheckInviteSchema.parse(request.body ?? {});
    needsLogin();
    const { name, role, expiresAt } = await limited(request, reply, () => invites.check(token));
    return { name, role, expiresAt };
  });

  // Creates the account and signs the friend in. Unlike for accounts the owner makes, the password is not compared with
  // the owner's: the answer would tell an invited friend whether a guess of it was right.
  app.post('/api/auth/invites/accept', async (request, reply): Promise<AuthStatus> => {
    const body = AcceptInviteSchema.parse(request.body ?? {});
    await auth.refresh();
    needsLogin();
    const member = await limited(request, reply, () => invites.accept(body.token, body.password));
    await auth.reloadMembers();
    const principal = principalOfMember(member);
    await activity.record({ ...actorOf(principal), action: 'invite.accepted', detail: { ip: request.ip } });
    void reply.header('Set-Cookie', await auth.loginCookie(request.protocol === 'https', principal, originOf(request)));
    return signedInStatus(auth, principal);
  });
}
