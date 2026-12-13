import { systemApi } from './endpoints';
import type { HealthInfo } from './types';
import { useQuery } from './useQuery';

const stripBrackets = (host: string): string => (host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host);

export function lanHost(url: string): string {
  try {
    return stripBrackets(new URL(url).hostname);
  } catch {
    return stripBrackets(url.trim());
  }
}

// Formats a host and port as a join address; IPv6 literals are wrapped in brackets once.
export function formatJoinAddress(host: string, port: number): string {
  const bare = stripBrackets(host.trim());
  return bare.includes(':') ? `[${bare}]:${port}` : `${bare}:${port}`;
}

export function browserHost(): string | null {
  if (typeof window === 'undefined') return null;
  const host = stripBrackets(window.location.hostname.trim());
  return host === '' ? null : host;
}

// Preferred host players connect to: configured publicAddress (via health.joinHost), else the first LAN address,
// else the hostname the browser opened the UI with.
export function resolveJoinHost(health: HealthInfo | null | undefined, fallback: string | null = browserHost()): string | null {
  const configured = health?.joinHost?.trim();
  if (configured !== undefined && configured !== '') return stripBrackets(configured);
  const url = (health?.lanUrls ?? [])[0];
  if (url !== undefined) {
    const host = lanHost(url);
    if (host !== '') return host;
  }
  return fallback === null || fallback.trim() === '' ? null : stripBrackets(fallback.trim());
}

// The preferred join host for "join at <host>:<port>" across Overview, ServerPage and GuestHome.
export function useLanHost(): string | null {
  const health = useQuery<HealthInfo | null>(() => systemApi.health().catch(() => null), []);
  return resolveJoinHost(health.data);
}
