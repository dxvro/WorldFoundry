import type { NotificationEvent, NotificationFormat } from '../contract.js';

export const MAX_RETRY_AFTER_MS = 10 * 60_000;
const DISCORD_MAX_CONTENT = 2000;
const MAX_SHOWN_PLAYERS = 20;
const MIN_HINT_SEGMENT_LENGTH = 10;

// Informational events use an info tag on ntfy; alerts and failures use warning
const INFO_EVENTS: ReadonlySet<NotificationEvent | 'test'> = new Set([
  'update',
  'modUpdates',
  'test',
  'serverStarted',
  'serverStopped',
  'playerJoined',
  'playerLeft',
]);

export interface Notice {
  event: NotificationEvent | 'test';
  serverId: string | null;
  serverName: string | null;
  // plain text for ntfy and JSON; untrusted names are already sanitized
  text: string;
  // optional Discord-formatted content with untrusted names escaped
  discordText?: string;
}

// Never expose credentials, query tokens or full webhook paths in API responses or logs.
export function maskWebhookUrl(raw: string): { host: string; hint: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { host: '', hint: '…' };
  }
  const host = parsed.host;
  const origin = `${parsed.protocol}//${host}`;
  const segments = parsed.pathname.split('/').filter(Boolean);
  const hasQueryOrHash = parsed.search !== '' || parsed.hash !== '';
  const suffix = hasQueryOrHash ? '?…' : '';
  if (segments.length === 0) {
    return { host, hint: `${origin}/${hasQueryOrHash ? '?…' : '…'}` };
  }
  const last = segments[segments.length - 1] ?? '';
  if (last.length >= MIN_HINT_SEGMENT_LENGTH) {
    const prefix = segments.length > 1 ? '/…/…' : '/…';
    return { host, hint: `${origin}${prefix}${last.slice(-4)}${suffix}` };
  }
  return { host, hint: `${origin}/…${suffix}` };
}

// Strips control and bidi override characters from untrusted names so they cannot spoof lines or directionality.
export function sanitizeUntrustedText(raw: string, maxLength = 64): string {
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
    .trim();
  return cleaned === '' ? 'unknown' : cleaned;
}

// Escapes Discord Markdown, masked links, auto-linked URLs, emoji codes and mention syntax in untrusted text.
export function escapeDiscordText(text: string): string {
  return text.replace(/[\\*_~`|<>[\]()@#:]/g, '\\$&');
}

function formatNameList(names: readonly string[], transform: (name: string) => string): string {
  const shown = names.slice(0, MAX_SHOWN_PLAYERS).map((name) => transform(name)).join(', ');
  const more = names.length > MAX_SHOWN_PLAYERS ? ` and ${names.length - MAX_SHOWN_PLAYERS} more` : '';
  return `${shown}${more}`;
}

function formatPlayerBundleText(serverName: string, joined: readonly string[], left: readonly string[], transform: (name: string) => string): string {
  if (joined.length > 0 && left.length > 0) {
    return `Server "${serverName}": ${formatNameList(joined, transform)} joined; ${formatNameList(left, transform)} left.`;
  }
  if (joined.length > 0) {
    return `${formatNameList(joined, transform)} joined "${serverName}".`;
  }
  return `${formatNameList(left, transform)} left "${serverName}".`;
}

// Builds one bundled notice for player join/leave activity on a single server.
export function buildPlayerNotice(serverId: string, serverName: string, joined: readonly string[], left: readonly string[]): Notice {
  const safeServer = sanitizeUntrustedText(serverName, 120);
  const text = formatPlayerBundleText(safeServer, joined, left, sanitizeUntrustedText);
  const discordText = formatPlayerBundleText(escapeDiscordText(safeServer), joined, left, (name) => escapeDiscordText(sanitizeUntrustedText(name)));
  return {
    event: joined.length > 0 ? 'playerJoined' : 'playerLeft',
    serverId,
    serverName,
    text,
    discordText,
  };
}

// Parses an HTTP Retry-After header (delta-seconds or HTTP-date), capped at maxMs.
export function parseRetryAfterMs(header: string | null, now: number, maxMs = MAX_RETRY_AFTER_MS): number | null {
  if (header === null) return null;
  const trimmed = header.trim();
  if (trimmed === '') return null;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds <= 0) return null;
    return Math.min(maxMs, Math.ceil(seconds * 1000));
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return null;
  const delta = parsed - now;
  if (delta <= 0) return null;
  return Math.min(maxMs, delta);
}

export function requestFor(format: NotificationFormat, notice: Notice, time: string): { headers: Record<string, string>; body: string } {
  switch (format) {
    case 'discord':
      return {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'WorldFoundry',
          content: (notice.discordText ?? notice.text).slice(0, DISCORD_MAX_CONTENT),
          allowed_mentions: { parse: [] },
        }),
      };
    case 'ntfy':
      return {
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          Title: 'WorldFoundry',
          Tags: INFO_EVENTS.has(notice.event) ? 'information_source' : 'warning',
        },
        body: notice.text,
      };
    case 'json':
      return {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: 'worldfoundry',
          event: notice.event,
          serverId: notice.serverId,
          serverName: notice.serverName,
          text: notice.text,
          time,
        }),
      };
  }
}
