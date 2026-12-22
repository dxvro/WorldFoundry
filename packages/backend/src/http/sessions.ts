import type { FastifyRequest } from 'fastify';

export const SESSION_COOKIE = 'cm_session';
export const SESSION_MAX_AGE_SECONDS = 30 * 24 * 3600;
// a session unused this long is gone; using it moves the end, at most once per SESSION_TOUCH_MS (one write an hour)
export const SESSION_IDLE_MS = SESSION_MAX_AGE_SECONDS * 1000;
export const SESSION_TOUCH_MS = 3_600_000;
// a session ends this long after the sign-in however much it is used, so a stolen cookie does not work forever
export const SESSION_MAX_LIFETIME_MS = 90 * 24 * 3_600_000;
// sessions kept per credential; the oldest go first (a script that logs in again and again cannot fill the table)
export const MAX_SESSIONS = 200;

export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const raw of (header ?? '').split(';')) {
    const part = raw.trim();
    const index = part.indexOf('=');
    if (index < 1) continue;
    const name = part.slice(0, index).trim();
    let value = part.slice(index + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      cookies[name] ??= decodeURIComponent(value);
    } catch {
      cookies[name] ??= value;
    }
  }
  return cookies;
}

// A signed-in browser. The id is the SHA-256 of the cookie value; `credential` names the password or token it was opened with.
export interface SessionRecord {
  id: string;
  credential: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  userAgent?: string | null;
  ip?: string | null;
}

// where a browser signs in from, for the list of signed-in devices
export interface SessionOrigin {
  userAgent: string | null;
  ip: string | null;
}

export const originOf = (request: FastifyRequest): SessionOrigin => {
  const agent = request.headers['user-agent'];
  return { userAgent: typeof agent === 'string' && agent !== '' ? agent.slice(0, 300) : null, ip: request.ip };
};

// Where sessions survive a restart (the database); without one they live in memory only
export interface SessionSource {
  load(): Promise<SessionRecord[]>;
  insert(record: SessionRecord): Promise<void>;
  touch(id: string, lastSeenAt: number, expiresAt: number): Promise<void>;
  remove(ids: readonly string[]): Promise<void>;
  removeAll(): Promise<void>;
}
