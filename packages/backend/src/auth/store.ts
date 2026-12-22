import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { sessions } from '../db/schema.js';
import type { CredentialSource } from '../http/auth.js';
import type { SessionRecord, SessionSource } from '../http/sessions.js';
import { SettingsStore } from '../settings/store.js';

export const KEY_PASSWORD = 'auth.password';

// The scrypt record of the web password in app_settings (one transaction per write)
export class PasswordStore implements CredentialSource {
  private readonly settings: SettingsStore;

  constructor(db: Db, now?: () => number) {
    this.settings = new SettingsStore(db, now);
  }

  load(): Promise<string | null> {
    return this.settings.get(KEY_PASSWORD);
  }

  save(record: string): Promise<void> {
    return this.settings.set(KEY_PASSWORD, record);
  }
}

export const KEY_GUEST_PASSWORD = 'auth.guestPassword';

// The scrypt record of the guest password (friends who may only start, stop and restart servers); none: no guests
export class GuestPasswordStore implements CredentialSource {
  private readonly settings: SettingsStore;

  constructor(db: Db, now?: () => number) {
    this.settings = new SettingsStore(db, now);
  }

  load(): Promise<string | null> {
    return this.settings.get(KEY_GUEST_PASSWORD);
  }

  save(record: string | null): Promise<void> {
    return this.settings.set(KEY_GUEST_PASSWORD, record);
  }
}

// The sessions of signed-in browsers (table sessions)
export class SessionStore implements SessionSource {
  constructor(private readonly db: Db) {}

  async load(): Promise<SessionRecord[]> {
    const rows = await this.db.select().from(sessions);
    return rows.map((row) => ({
      id: row.id,
      credential: row.credential,
      createdAt: row.createdAt.getTime(),
      lastSeenAt: row.lastSeenAt.getTime(),
      expiresAt: row.expiresAt.getTime(),
      userAgent: row.userAgent,
      ip: row.ip,
    }));
  }

  async insert(record: SessionRecord): Promise<void> {
    await this.db.transaction((tx) =>
      tx.insert(sessions).values({
        id: record.id,
        credential: record.credential,
        createdAt: new Date(record.createdAt),
        lastSeenAt: new Date(record.lastSeenAt),
        expiresAt: new Date(record.expiresAt),
        userAgent: record.userAgent ?? null,
        ip: record.ip ?? null,
      }),
    );
  }

  async touch(id: string, lastSeenAt: number, expiresAt: number): Promise<void> {
    await this.db.transaction((tx) => tx.update(sessions).set({ lastSeenAt: new Date(lastSeenAt), expiresAt: new Date(expiresAt) }).where(eq(sessions.id, id)));
  }

  async remove(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.db.transaction(async (tx) => {
      for (const id of ids) await tx.delete(sessions).where(eq(sessions.id, id));
    });
  }

  async removeAll(): Promise<void> {
    await this.db.transaction((tx) => tx.delete(sessions));
  }
}
