import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from '../db/client.js';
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

// Encrypts secrets (API keys, webhook addresses, the key of two-step login) before they go into the database, with
// AES-256-GCM and a key file next to it (<DATA_DIR>/secret.key, created on first use, readable only by the service).
// A copy of the database alone, such as the daily one on a NAS or in the cloud, then holds no usable secret.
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
