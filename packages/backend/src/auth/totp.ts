import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { SecretSettings, SecretUnreadableError, type SecretBox } from '../settings/secrets.js';
import type { Db } from '../db/client.js';

// Time-based one-time codes (RFC 6238 with the defaults every authenticator app uses: SHA-1, 30 seconds, 6 digits)
export const TOTP_STEP_SECONDS = 30;
const DIGITS = 6;
// one step before and after: the clock of a phone may be a little off
const WINDOW = 1;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Buffer {
  const clean = text.replace(/[\s=-]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = ALPHABET.indexOf(char);
    if (index < 0) throw new Error('Invalid base32 text');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

// 160 random bits, the size RFC 4226 recommends
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function totpCode(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const offset = (hmac[hmac.length - 1] ?? 0) & 15;
  const binary = ((hmac[offset] ?? 0) & 0x7f) << 24 | (hmac[offset + 1] ?? 0) << 16 | (hmac[offset + 2] ?? 0) << 8 | (hmac[offset + 3] ?? 0);
  return String(binary % 10 ** DIGITS).padStart(DIGITS, '0');
}

export const stepAt = (nowMs: number): number => Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);

// The step a code belongs to, or null. A step at or before `usedStep` is refused: a code works only once.
export function matchTotp(secret: string, code: string, nowMs: number, usedStep: number | null): number | null {
  const candidate = code.replace(/\s/g, '');
  // no key (it could not be decrypted): no code fits
  if (secret === '' || !/^\d{6}$/.test(candidate)) return null;
  const current = stepAt(nowMs);
  for (let step = current - WINDOW; step <= current + WINDOW; step++) {
    if (usedStep !== null && step <= usedStep) continue;
    if (timingSafeEqual(Buffer.from(totpCode(secret, step)), Buffer.from(candidate))) return step;
  }
  return null;
}

// what authenticator apps read from a link or QR code
export function otpauthUri(secret: string, account: string, issuer = 'WorldFoundry'): string {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${TOTP_STEP_SECONDS}`;
}

export interface TotpRecord {
  secret: string;
  // the step of the last code that was accepted
  usedStep: number | null;
  enabledAt: number;
}

export interface TotpSource {
  load(): Promise<TotpRecord | null>;
  save(record: TotpRecord | null): Promise<void>;
}

export const KEY_TOTP = 'auth.totp';

// The second step of the owner's login, in app_settings (encrypted with the box of the installation)
export class TotpStore implements TotpSource {
  private readonly settings: SecretSettings;

  constructor(db: Db, box: SecretBox | null = null, now?: () => number) {
    this.settings = new SecretSettings(db, box, now);
  }

  async load(): Promise<TotpRecord | null> {
    let record: TotpRecord | null;
    try {
      record = await this.settings.getJson<TotpRecord>(KEY_TOTP);
    } catch (error) {
      // switched on but unreadable (the key file is gone): it stays on and no code fits, until reset-password
      if (error instanceof SecretUnreadableError) return { secret: '', usedStep: null, enabledAt: 0 };
      throw error;
    }
    return record !== null && typeof record.secret === 'string' && record.secret !== '' ? record : null;
  }

  save(record: TotpRecord | null): Promise<void> {
    return this.settings.set(KEY_TOTP, record === null ? null : JSON.stringify(record));
  }
}
