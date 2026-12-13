import { getCurrentDictionary, getCurrentLocale } from '../i18n/current';

// Locale handling: I18nProvider mirrors the active language into i18n/current.ts, and every helper reads it per call,
// so call sites stay `formatInt(n)`. A component that formats should also call useI18n() to re-render on a language change.
const numberFormats = new Map<string, Intl.NumberFormat>();
const dateFormats = new Map<string, Intl.DateTimeFormat>();

type DateFormatKind = 'dateTime' | 'dayTime' | 'clock';

const DATE_FORMAT_OPTIONS: Record<DateFormatKind, Intl.DateTimeFormatOptions> = {
  dateTime: { dateStyle: 'short', timeStyle: 'medium' },
  dayTime: { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false },
  clock: { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false },
};

function dateFormat(kind: DateFormatKind): Intl.DateTimeFormat {
  const locale = getCurrentLocale();
  const key = `${locale}:${kind}`;
  let format = dateFormats.get(key);
  if (format === undefined) {
    format = new Intl.DateTimeFormat(locale, DATE_FORMAT_OPTIONS[kind]);
    dateFormats.set(key, format);
  }
  return format;
}

function numberFormat(maximumFractionDigits: number): Intl.NumberFormat {
  const locale = getCurrentLocale();
  const key = `${locale}:${maximumFractionDigits}`;
  let format = numberFormats.get(key);
  if (format === undefined) {
    format = new Intl.NumberFormat(locale, { maximumFractionDigits });
    numberFormats.set(key, format);
  }
  return format;
}

const decimal = (value: number): string => numberFormat(1).format(value);

export const formatInt = (value: number): string => numberFormat(0).format(value);

export function formatMb(mb: number): string {
  return mb >= 1024 ? `${decimal(mb / 1024)} GB` : `${formatInt(mb)} MB`;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${decimal(bytes / 1024 ** 3)} GB`;
  if (bytes >= 1024 ** 2) return `${decimal(bytes / 1024 ** 2)} MB`;
  if (bytes >= 1024) return `${decimal(bytes / 1024)} KB`;
  return `${formatInt(bytes)} B`;
}

export function formatCompact(value: number): string {
  const { units } = getCurrentDictionary().common;
  if (value >= 1_000_000) return `${decimal(value / 1_000_000)} ${units.million}`;
  if (value >= 1_000) return `${decimal(value / 1_000)} ${units.thousand}`;
  return formatInt(value);
}

export function formatPercent(value: number | null): string {
  return value === null ? '–' : `${decimal(value)} %`;
}

export function formatDuration(ms: number): string {
  const { units } = getCurrentDictionary().common;
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 1) return units.underOneMinute;
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days} ${units.day} ${hours} ${units.hour}`;
  if (hours > 0) return `${hours} ${units.hour} ${minutes} ${units.minute}`;
  return `${minutes} ${units.minute}`;
}

export function formatDateTime(value: string | number): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '–';
  return dateFormat('dateTime').format(date);
}

// day and time without seconds, for points of the long usage history
export function formatDayTime(value: number): string {
  if (!Number.isFinite(value)) return '–';
  return dateFormat('dayTime').format(value);
}

export function formatClock(value: number): string {
  if (!Number.isFinite(value)) return '–';
  return dateFormat('clock').format(value);
}

// `one` / `many` are already-translated words supplied by the caller
export const plural = (count: number, one: string, many: string): string => `${formatInt(count)} ${count === 1 ? one : many}`;

// "Firefox on Linux" from a User-Agent header; null when it names nothing known
export function describeBrowser(userAgent: string | null): string | null {
  if (userAgent === null) return null;
  const browser = /Edg\//.test(userAgent)
    ? 'Edge'
    : /OPR\/|Opera/.test(userAgent)
      ? 'Opera'
      : /Firefox\//.test(userAgent)
        ? 'Firefox'
        : /Chrome\/|CriOS\//.test(userAgent)
          ? 'Chrome'
          : /Safari\//.test(userAgent)
            ? 'Safari'
            : /curl\//.test(userAgent)
              ? 'curl'
              : null;
  const system = /Android/.test(userAgent)
    ? 'Android'
    : /iPhone|iPad|iOS/.test(userAgent)
      ? 'iOS'
      : /Windows/.test(userAgent)
        ? 'Windows'
        : /Mac OS X|Macintosh/.test(userAgent)
          ? 'macOS'
          : /CrOS/.test(userAgent)
            ? 'ChromeOS'
            : /Linux/.test(userAgent)
              ? 'Linux'
              : null;
  if (browser === null && system === null) return null;
  return browser === null ? system : system === null ? browser : `${browser} · ${system}`;
}
