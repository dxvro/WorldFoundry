import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './client.js';

// src/db and dist/db are equally deep, so ../../drizzle resolves in both
export const MIGRATIONS_FOLDER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'drizzle');

// A database that is created here is marked as a new installation, in a number SQLite keeps in the file itself: it can be
// set before the first table exists, so a start that is interrupted at any point leaves the mark. One that is merely
// unused, was restored from a backup or comes from an older version has tables and never gets it.
export async function runMigrations(db: Db): Promise<void> {
  const empty = (await db.all(sql`SELECT 1 FROM sqlite_master LIMIT 1`)).length === 0;
  if (empty) await db.run(sql`PRAGMA user_version = 1`);
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}

export async function isNewInstallation(db: Db): Promise<boolean> {
  return (await db.all<{ user_version: number }>(sql`PRAGMA user_version`))[0]?.user_version === 1;
}

// everything that is different in a new installation is decided
export async function finishNewInstallation(db: Db): Promise<void> {
  await db.transaction((tx) => tx.run(sql`PRAGMA user_version = 0`));
}
