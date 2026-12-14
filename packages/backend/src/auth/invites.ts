import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { eq, lte } from 'drizzle-orm';
import { z } from 'zod';
import type { InviteView } from '../contract.js';
import type { Db } from '../db/client.js';
import { MEMBER_ROLES } from '../db/enums.js';
import { invites, users, type InviteRow, type UserRow } from '../db/schema.js';
import { AppError } from '../http/errors.js';
import { DEFAULT_COST, hashPassword, type ScryptCost } from './password.js';
import { assertStrongPassword, nameField, nameKeyOf, parseServers, serversField, toMember, type Member } from './users.js';

// Invitations: the owner chooses name, role and servers, the friend opens the link and chooses the password. A link
// works once and for a limited time. Its token has 256 random bits, so it cannot be guessed; the routes still
// limit wrong ones per address (http/routes/invites.ts).

export const MAX_INVITES = 50;
export const MAX_INVITE_HOURS = 30 * 24;

const tokenField = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'This is not an invitation link.');

export const CreateInviteSchema = z
  .object({ name: nameField, role: z.enum(MEMBER_ROLES), servers: serversField.default(null), hours: z.number().int().min(1).max(MAX_INVITE_HOURS).default(72) })
  .strict();
export const CheckInviteSchema = z.object({ token: tokenField }).strict();
export const AcceptInviteSchema = z.object({ token: tokenField, password: z.string().max(500) }).strict();
export type CreateInviteInput = z.infer<typeof CreateInviteSchema>;

const hashToken = (token: string): string => createHash('sha256').update(`worldfoundry-invite:${token}`).digest('hex');
const invalid = (): AppError => new AppError(404, 'INVITE_INVALID', 'This invitation has expired, was already used or was taken back. Ask for a new one.');
const nameTaken = (name: string): AppError => new AppError(409, 'USER_NAME_TAKEN', `An account named "${name}" already exists.`, undefined, { name });

const toView = (row: InviteRow): InviteView => ({
  id: row.id,
  name: row.name,
  role: row.role,
  servers: parseServers(row.servers),
  createdAt: row.createdAt.getTime(),
  expiresAt: row.expiresAt.getTime(),
});

export class InviteStore {
  constructor(
    private readonly db: Db,
    private readonly cost: ScryptCost = DEFAULT_COST,
    private readonly now: () => number = Date.now,
  ) {}

  // the open invitations, the newest first; expired ones are removed on the way
  async list(): Promise<InviteView[]> {
    await this.db.transaction((tx) => tx.delete(invites).where(lte(invites.expiresAt, new Date(this.now()))));
    const rows = await this.db.select().from(invites);
    return rows.map(toView).sort((a, b) => b.createdAt - a.createdAt);
  }

  // The token is returned here and nowhere else: only its hash is stored
  async create(input: CreateInviteInput): Promise<{ invite: InviteView; token: string }> {
    const now = this.now();
    const token = randomBytes(32).toString('base64url');
    const nameKey = nameKeyOf(input.name);
    const row: InviteRow = {
      id: randomUUID(),
      tokenHash: hashToken(token),
      name: input.name,
      nameKey,
      role: input.role,
      servers: input.servers === null ? null : JSON.stringify([...new Set(input.servers)]),
      createdAt: new Date(now),
      expiresAt: new Date(now + input.hours * 3_600_000),
    };
    await this.db.transaction(async (tx) => {
      await tx.delete(invites).where(lte(invites.expiresAt, new Date(now)));
      if ((await tx.select({ id: users.id }).from(users).where(eq(users.nameKey, nameKey))).length > 0) throw nameTaken(input.name);
      const open = await tx.select({ nameKey: invites.nameKey }).from(invites);
      if (open.some((entry) => entry.nameKey === nameKey)) {
        throw new AppError(409, 'INVITE_EXISTS', `There is already an open invitation for "${input.name}". Take it back first.`, undefined, { name: input.name });
      }
      if (open.length >= MAX_INVITES) throw new AppError(409, 'INVITE_LIMIT', `At most ${MAX_INVITES} invitations can be open at once.`, undefined, { max: MAX_INVITES });
      await tx.insert(invites).values(row);
    });
    return { invite: toView(row), token };
  }

  async remove(id: string): Promise<InviteView> {
    const removed = await this.db.transaction((tx) => tx.delete(invites).where(eq(invites.id, id)).returning());
    if (removed[0] === undefined) throw new AppError(404, 'INVITE_NOT_FOUND', 'The invitation was not found. It may have been used or taken back.');
    return toView(removed[0]);
  }

  private async live(token: string): Promise<InviteRow> {
    const row = (await this.db.select().from(invites).where(eq(invites.tokenHash, hashToken(token))))[0];
    if (row === undefined || row.expiresAt.getTime() <= this.now()) throw invalid();
    return row;
  }

  async check(token: string): Promise<InviteView> {
    return toView(await this.live(token));
  }

  // Turns the invitation into an account. Deleting the invitation and creating the account are one transaction, so a
  // link that is opened twice at the same moment still makes one account. A rejected password leaves the link valid.
  async accept(token: string, password: string): Promise<Member> {
    const { id } = await this.live(token);
    assertStrongPassword(password);
    const passwordHash = await hashPassword(password, this.cost);
    const now = new Date(this.now());
    return this.db.transaction(async (tx) => {
      // read again: while the password was hashed the owner may have taken the invitation back or a server was deleted
      const invite = (await tx.delete(invites).where(eq(invites.id, id)).returning())[0];
      if (invite === undefined || invite.expiresAt.getTime() <= now.getTime()) throw invalid();
      if ((await tx.select({ id: users.id }).from(users).where(eq(users.nameKey, invite.nameKey))).length > 0) throw nameTaken(invite.name);
      const row: UserRow = {
        id: randomUUID(),
        name: invite.name,
        nameKey: invite.nameKey,
        passwordHash,
        role: invite.role,
        servers: invite.servers,
        createdAt: now,
        updatedAt: now,
        lastLoginAt: now,
      };
      await tx.insert(users).values(row);
      return toMember(row);
    });
  }

  // a deleted server leaves every invitation it was in
  async forgetServer(serverId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      for (const row of await tx.select().from(invites)) {
        const list = parseServers(row.servers);
        if (list === null || !list.includes(serverId)) continue;
        await tx.update(invites).set({ servers: JSON.stringify(list.filter((id) => id !== serverId)) }).where(eq(invites.id, row.id));
      }
    });
  }
}
