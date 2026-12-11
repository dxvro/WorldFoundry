import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { matchTotp, stepAt, totpCode, TotpStore } from '../src/auth/totp.js';
import { appSettings } from '../src/db/schema.js';
import { NotifyService } from '../src/notify/service.js';
import { SecretBox, SecretSettings, SecretUnreadableError, SECRET_KEY_FILE } from '../src/settings/secrets.js';
import { SettingsStore } from '../src/settings/store.js';
import { createTestDb, type TestDb } from './helpers.js';
import { scratchDir, ServerEnv } from './server-env.js';

describe('the secret box', () => {
  it('creates its key file once, readable only by the owner, and opens what it sealed', async () => {
    const dir = await scratchDir('secrets-');
    const box = SecretBox.inDataDir(dir);
    const sealed = await box.seal('cf-key-0123456789');
    expect(sealed).toMatch(/^enc:v1:/);
    expect(sealed).not.toContain('cf-key');
    // a new IV every time
    expect(await box.seal('cf-key-0123456789')).not.toBe(sealed);
    expect(await box.open(sealed)).toBe('cf-key-0123456789');
    const file = path.join(dir, SECRET_KEY_FILE);
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
    // another instance (after a restart) reads the same key
    const key = await readFile(file, 'utf8');
    expect(await SecretBox.inDataDir(dir).open(sealed)).toBe('cf-key-0123456789');
    expect(await readFile(file, 'utf8')).toBe(key);
    // plain values from before are passed through
    expect(await box.open('plain value')).toBe('plain value');
  });

  it('refuses a changed value and a value of another key file', async () => {
    const sealed = await SecretBox.inDataDir(await scratchDir('secrets-')).seal('secret');
    const other = SecretBox.inDataDir(await scratchDir('secrets-'));
    await expect(other.open(sealed)).rejects.toBeInstanceOf(SecretUnreadableError);
    const mine = SecretBox.inDataDir(await scratchDir('secrets-'));
    const value = await mine.seal('secret');
    const tampered = value.slice(0, -4) + (value.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    await expect(mine.open(tampered)).rejects.toBeInstanceOf(SecretUnreadableError);
  });
});

describe('secret settings', () => {
  let t: TestDb;
  afterEach(async () => {
    await t.cleanup();
  });

  it('encrypt a value still stored in plain text the first time it is read', async () => {
    t = await createTestDb();
    const plain = new SettingsStore(t.db);
    await plain.set('curseforge.apiKey', 'old-plain-key-123');
    const secrets = new SecretSettings(t.db, SecretBox.inDataDir(t.dir));
    expect(await secrets.get('curseforge.apiKey')).toBe('old-plain-key-123');
    const row = await t.db.select().from(appSettings).where(eq(appSettings.key, 'curseforge.apiKey'));
    expect(row[0]?.value).toMatch(/^enc:v1:/);
    expect(await secrets.get('curseforge.apiKey')).toBe('old-plain-key-123');
  });
});

describe('a lost key file', () => {
  let env: ServerEnv;
  afterEach(async () => {
    await env?.close();
  });

  it('keeps two-step login on without any code fitting, and forgets the webhook address', async () => {
    env = await ServerEnv.create({ authToken: 'machine-token-123' });
    const owner = { authorization: 'Bearer machine-token-123' };
    await env.call('PUT', '/api/system/notifications', { url: 'https://discord.com/api/webhooks/1/secret-token' }, owner);
    const { secret } = (await env.call<{ secret: string }>('POST', '/api/auth/totp/setup', { currentPassword: 'machine-token-123' }, owner)).body;
    await env.call('POST', '/api/auth/totp/enable', { code: totpCode(secret, stepAt(Date.now())) }, owner);
    const rows = await env.t.db.select().from(appSettings);
    expect(rows.find((row) => row.key === 'auth.totp')?.value).toMatch(/^enc:v1:/);
    expect(rows.find((row) => row.key === 'notify.webhook')?.value).toMatch(/^enc:v1:/);
    expect(JSON.stringify(rows)).not.toContain('secret-token');
    expect(JSON.stringify(rows)).not.toContain(secret);

    // the database comes back on another machine without the key file
    const elsewhere = SecretBox.inDataDir(await scratchDir('secrets-'));
    const record = await new TotpStore(env.t.db, elsewhere).load();
    expect(record).toEqual({ secret: '', usedStep: null, enabledAt: 0 });
    expect(matchTotp(record?.secret ?? '', totpCode(secret, stepAt(Date.now())), Date.now(), null)).toBeNull();
    const notify = new NotifyService({ db: env.t.db, bus: env.services.bus, secrets: elsewhere });
    expect((await notify.get()).url).toBeNull();
  });
});
