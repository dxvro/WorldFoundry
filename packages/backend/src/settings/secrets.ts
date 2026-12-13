import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createClient, type Client } from '@libsql/client';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import * as schema from '../db/schema.js';
import { silentLogger, type Logger } from '../lib/logger.js';
import { SettingsStore } from './store.js';

const PREFIX = 'enc:v1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

export const SECRET_KEY_FILE = 'secret.key';

// A sealed value that cannot be opened: the key file is missing, another one, or the value was changed
export class SecretUnreadableError extends Error {
  constructor(message = 'A stored secret cannot be decrypted with the key file of this installation.') {
    super(message);
    this.name = 'SecretUnreadableError';
  }
}

export const isSealed = (stored: string): boolean => stored.startsWith(PREFIX);

// Encrypts secrets (API keys, webhook addresses, the key of two-step login, and game passwords in database copies)
// before they go into the database or a backup copy, with AES-256-GCM and a key file next to it (<DATA_DIR>/secret.key,
// created on first use, readable only by the service). A copy of the database alone, such as the daily one on a NAS or
// in the cloud, then holds no usable secret.
export class SecretBox {
  private key: Promise<Buffer> | null = null;

  constructor(private readonly keyFile: string) {}

  static inDataDir(dataDir: string): SecretBox {
    return new SecretBox(path.join(dataDir, SECRET_KEY_FILE));
  }

  private loadKey(): Promise<Buffer> {
    this.key ??= (async () => {
      try {
        return decodeKey(await readFile(this.keyFile, 'utf8'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      await mkdir(path.dirname(this.keyFile), { recursive: true });
      const fresh = randomBytes(KEY_BYTES);
      try {
        // wx: never replace a key another process wrote in the meantime
        await writeFile(this.keyFile, `${fresh.toString('base64')}\n`, { mode: 0o600, flag: 'wx' });
        return fresh;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        return decodeKey(await readFile(this.keyFile, 'utf8'));
      }
    })().catch((error: unknown) => {
      this.key = null;
      throw error;
    });
    return this.key;
  }

  async seal(plain: string): Promise<string> {
    const key = await this.loadKey();
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
  }

  // A value written before secrets were encrypted is returned as it is
  async open(stored: string): Promise<string> {
    if (!isSealed(stored)) return stored;
    const raw = Buffer.from(stored.slice(PREFIX.length), 'base64');
    if (raw.length < IV_BYTES + TAG_BYTES) throw new SecretUnreadableError();
    let key: Buffer;
    try {
      key = await this.loadKey();
    } catch {
      throw new SecretUnreadableError();
    }
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, IV_BYTES));
      decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
    } catch {
      throw new SecretUnreadableError();
    }
  }
}

function decodeKey(text: string): Buffer {
  const key = Buffer.from(text.trim(), 'base64');
  if (key.length !== KEY_BYTES) throw new Error('The key file for secrets is damaged.');
  return key;
}

// Settings that hold a secret. Without a box (tests, the command line) values are stored as they are. A value still
// stored in plain text is encrypted the first time it is read.
export class SecretSettings {
  private readonly settings: SettingsStore;

  constructor(
    db: Db,
    private readonly box: SecretBox | null,
    now?: () => number,
  ) {
    this.settings = new SettingsStore(db, now);
  }

  // throws SecretUnreadableError when the value cannot be decrypted
  async get(key: string): Promise<string | null> {
    const stored = await this.settings.get(key);
    if (stored === null || this.box === null) return stored;
    const plain = await this.box.open(stored);
    if (!isSealed(stored)) await this.settings.set(key, await this.box.seal(plain));
    return plain;
  }

  async set(key: string, value: string | null): Promise<void> {
    await this.settings.set(key, value === null || this.box === null ? value : await this.box.seal(value));
  }

  async getJson<T>(key: string): Promise<T | null> {
    const raw = await this.get(key);
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }
}

const isPasswordKey = (key: string): boolean => key.toLowerCase().endsWith('password');

const FALLBACK_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const FALLBACK_LENGTH = 16;

// Deterministic 16-character alphanumeric stand-in derived from an unreadable sealed password.
function sealedPasswordFallback(sealed: string): string {
  const digest = createHash('sha256').update(sealed).digest();
  let out = '';
  for (let index = 0; index < FALLBACK_LENGTH; index++) {
    out += FALLBACK_CHARS.charAt((digest[index] ?? 0) % FALLBACK_CHARS.length);
  }
  return out;
}

// Replaces sealed strings under password keys with a stable stand-in while parsing game settings,
// so servers restored with another or missing key file still validate, start and accept new settings.
export function replaceSealedPasswords(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => replaceSealedPasswords(entry));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (isPasswordKey(key) && typeof entry === 'string' && isSealed(entry)) {
        out[key] = sealedPasswordFallback(entry);
      } else {
        out[key] = replaceSealedPasswords(entry);
      }
    }
    return out;
  }
  return value;
}

// The values of all password fields in stored game settings, for example to mask them in a log
export function passwordValues(gameSettings: string): string[] {
  const found: string[] = [];
  const walk = (value: unknown): void => {
    if (value === null || typeof value !== 'object') return;
    for (const [key, entry] of Object.entries(value)) {
      if (typeof entry === 'string') {
        if (isPasswordKey(key) && entry !== '') found.push(entry);
      } else walk(entry);
    }
  };
  try {
    walk(JSON.parse(gameSettings));
  } catch {
    // damaged settings hold no readable password
  }
  return found;
}

async function transformPasswordFields(
  value: unknown,
  visit: (key: string, current: string) => Promise<string>,
): Promise<{ value: unknown; changed: boolean }> {
  if (Array.isArray(value)) {
    let changed = false;
    const out: unknown[] = [];
    for (const entry of value) {
      const next = await transformPasswordFields(entry, visit);
      if (next.changed) changed = true;
      out.push(next.value);
    }
    return changed ? { value: out, changed: true } : { value, changed: false };
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      if (isPasswordKey(key) && typeof entry === 'string') {
        const next = await visit(key, entry);
        if (next !== entry) changed = true;
        out[key] = next;
      } else {
        const next = await transformPasswordFields(entry, visit);
        if (next.changed) changed = true;
        out[key] = next.value;
      }
    }
    return changed ? { value: out, changed: true } : { value, changed: false };
  }
  return { value, changed: false };
}

// Seals every non-empty game password inside a standalone database copy without touching the live database.
// Uses DELETE journal mode, secure_delete and VACUUM so no plaintext bytes survive in overwritten, free or WAL pages.
export async function sealDatabaseCopy(file: string, box: SecretBox): Promise<void> {
  // Attached to a database in memory and not opened itself: a closed client keeps its file open until the garbage
  // collection, and Windows can neither delete nor replace an open file. DETACH closes it at once.
  const client = createClient({ url: ':memory:' });
  try {
    await client.execute({ sql: 'ATTACH DATABASE ? AS copy', args: [file] });
    try {
      await sealAttached(client, box);
    } finally {
      await client.execute('DETACH DATABASE copy');
    }
  } finally {
    client.close();
  }
}

async function sealAttached(client: Client, box: SecretBox): Promise<void> {
  const updates: Array<{ sql: string; args: string[] }> = [];
  const rows = (await client.execute('SELECT id, game_settings FROM copy.servers')).rows as unknown as Array<{ id: string; game_settings: string }>;
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.game_settings);
    } catch {
      throw new Error('The stored game settings could not be read as JSON.');
    }
    const next = await transformPasswordFields(parsed, async (_key, current) => {
      if (current === '' || isSealed(current)) return current;
      return box.seal(current);
    });
    if (next.changed) updates.push({ sql: 'UPDATE copy.servers SET game_settings = ? WHERE id = ?', args: [JSON.stringify(next.value), row.id] });
  }
  if (updates.length === 0) return;
  await client.execute('PRAGMA copy.journal_mode=DELETE');
  await client.execute('PRAGMA copy.secure_delete=ON');
  await client.batch(updates, 'write');
  // rebuild every page from the live sealed rows so overwritten cells and free pages hold no plaintext
  await client.execute('VACUUM copy');
}

// Restores sealed game passwords in servers.game_settings to plain text at start-up, in one transaction.
// Values that cannot be decrypted with the current key file stay as they are and produce one warning per server.
export async function unsealGameSettings(db: Db, box: SecretBox, logger: Logger = silentLogger): Promise<number> {
  const rows = await db.select({ id: schema.servers.id, name: schema.servers.name, gameSettings: schema.servers.gameSettings }).from(schema.servers);
  const updates: Array<{ id: string; gameSettings: string }> = [];
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.gameSettings);
    } catch {
      continue;
    }
    let unreadable = false;
    const next = await transformPasswordFields(parsed, async (_key, current) => {
      if (!isSealed(current)) return current;
      try {
        return await box.open(current);
      } catch (error) {
        if (error instanceof SecretUnreadableError) {
          unreadable = true;
          return current;
        }
        throw error;
      }
    });
    if (unreadable) {
      logger.warn(
        { serverId: row.id, serverName: row.name },
        `Game passwords of server "${row.name}" could not be decrypted with the key file and must be set again.`,
      );
    }
    if (next.changed) {
      updates.push({ id: row.id, gameSettings: JSON.stringify(next.value) });
    }
  }
  if (updates.length > 0) {
    await db.transaction(async (tx) => {
      for (const update of updates) {
        await tx.update(schema.servers).set({ gameSettings: update.gameSettings }).where(eq(schema.servers.id, update.id));
      }
    });
  }
  return updates.length;
}
