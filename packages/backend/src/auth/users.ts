import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { AccountView } from '../contract.js';
import type { Db } from '../db/client.js';
import { MEMBER_ROLES, type MemberRole } from '../db/enums.js';
import { users, type UserRow } from '../db/schema.js';
import { AppError } from '../http/errors.js';
import { DEFAULT_COST, hashPassword, validateNewPassword, type ScryptCost } from './password.js';

// Accounts of friends. The owner is not one of them: the owner signs in with the password (or AUTH_TOKEN) alone.

export interface Member {
  id: string;
  name: string;
  role: MemberRole;
  // the servers the account may see and use; null: all servers
  servers: string[] | null;
  passwordHash: string;
}

export type MemberView = AccountView;

// letters, digits, space, dot, dash and underscore; what a friend would type as their name
export const nameField = z
  .string()
  .trim()
  .min(2)
  .max(32)
  .regex(/^[\p{L}\p{N} ._-]+$/u, 'Letters, digits, spaces, dots, dashes and underscores only.');
export const serversField = z.array(z.string().min(1).max(64)).max(200).nullable();

export const CreateMemberSchema = z.object({ name: nameField, password: z.string().max(500), role: z.enum(MEMBER_ROLES), servers: serversField.default(null) }).strict();
export const UpdateMemberSchema = z
  .object({ name: nameField, password: z.string().max(500), role: z.enum(MEMBER_ROLES), servers: serversField })
  .partial()
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'No change was provided.' });

export type CreateMemberInput = z.infer<typeof CreateMemberSchema>;
export type UpdateMemberInput = z.infer<typeof UpdateMemberSchema>;

export const nameKeyOf = (name: string): string => name.trim().toLocaleLowerCase('en-US');

export function parseServers(value: string | null): string[] | null {
  if (value === null) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    // an unreadable list grants nothing rather than everything
    return [];
  }
}

export const toMember = (row: UserRow): Member => ({ id: row.id, name: row.name, role: row.role, servers: parseServers(row.servers), passwordHash: row.passwordHash });

export const toMemberView = (row: UserRow): MemberView => ({
  id: row.id,
  name: row.name,
  role: row.role,
  servers: parseServers(row.servers),
  createdAt: row.createdAt.getTime(),
  lastLoginAt: row.lastLoginAt?.getTime() ?? null,
});

export const assertStrongPassword = (password: string): void => {
  const problem = validateNewPassword(password);
  if (problem !== null) throw new AppError(422, 'PASSWORD_TOO_WEAK', problem);
};

export class UserStore {
  constructor(
    private readonly db: Db,
    private readonly cost: ScryptCost = DEFAULT_COST,
    private readonly now: () => number = Date.now,
  ) {}

  async all(): Promise<UserRow[]> {
    return this.db.select().from(users).orderBy(users.nameKey);
  }

  async members(): Promise<Member[]> {
    return (await this.all()).map(toMember);
  }

  async byName(name: string): Promise<Member | null> {
    const row = (await this.db.select().from(users).where(eq(users.nameKey, nameKeyOf(name))))[0];
    return row === undefined ? null : toMember(row);
  }

  private async row(id: string): Promise<UserRow> {
    const row = (await this.db.select().from(users).where(eq(users.id, id)))[0];
    if (row === undefined) throw new AppError(404, 'USER_NOT_FOUND', 'The account was not found.');
    return row;
  }

  private async assertNameFree(name: string, exceptId?: string): Promise<void> {
    const taken = (await this.db.select({ id: users.id }).from(users).where(eq(users.nameKey, nameKeyOf(name))))[0];
    if (taken !== undefined && taken.id !== exceptId) throw new AppError(409, 'USER_NAME_TAKEN', `An account named "${name}" already exists.`, undefined, { name });
  }

  async create(input: CreateMemberInput): Promise<MemberView> {
    assertStrongPassword(input.password);
    await this.assertNameFree(input.name);
    const now = new Date(this.now());
    const row: UserRow = {
      id: randomUUID(),
      name: input.name,
      nameKey: nameKeyOf(input.name),
      passwordHash: await hashPassword(input.password, this.cost),
      role: input.role,
      servers: input.servers === null ? null : JSON.stringify([...new Set(input.servers)]),
      createdAt: now,
      updatedAt: now,
      lastLoginAt: null,
    };
    await this.db.transaction((tx) => tx.insert(users).values(row));
    return toMemberView(row);
  }

  async update(id: string, input: UpdateMemberInput): Promise<MemberView> {
    await this.row(id);
    if (input.name !== undefined) await this.assertNameFree(input.name, id);
    if (input.password !== undefined) assertStrongPassword(input.password);
    const passwordHash = input.password === undefined ? undefined : await hashPassword(input.password, this.cost);
    await this.db.transaction((tx) =>
      tx
        .update(users)
        .set({
          ...(input.name === undefined ? {} : { name: input.name, nameKey: nameKeyOf(input.name) }),
          ...(passwordHash === undefined ? {} : { passwordHash }),
          ...(input.role === undefined ? {} : { role: input.role }),
          ...(input.servers === undefined ? {} : { servers: input.servers === null ? null : JSON.stringify([...new Set(input.servers)]) }),
          updatedAt: new Date(this.now()),
        })
        .where(eq(users.id, id)),
    );
    return toMemberView(await this.row(id));
  }

  async remove(id: string): Promise<void> {
    await this.row(id);
    await this.db.transaction((tx) => tx.delete(users).where(eq(users.id, id)));
  }

  async touchLogin(id: string): Promise<void> {
    await this.db.transaction((tx) => tx.update(users).set({ lastLoginAt: new Date(this.now()) }).where(eq(users.id, id)));
  }

  // a deleted server leaves every list it was in
  async forgetServer(serverId: string): Promise<void> {
    const changes = (await this.all()).flatMap((row) => {
      const list = parseServers(row.servers);
      return list !== null && list.includes(serverId) ? [{ id: row.id, servers: JSON.stringify(list.filter((id) => id !== serverId)) }] : [];
    });
    if (changes.length === 0) return;
    await this.db.transaction(async (tx) => {
      for (const change of changes) {
        await tx.update(users).set({ servers: change.servers }).where(eq(users.id, change.id));
      }
    });
  }
}
