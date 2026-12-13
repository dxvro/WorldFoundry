import { formatClock } from '../lib/format';
import type { ConsoleRow } from './model';

// Linear-time patterns for OSC, DCS/SOS/PM/APC, CSI (7-bit and 8-bit) and 2-byte ESC sequences.
const ANSI_ESCAPE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[PX^_][^\u001b]*\u001b\\|(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b[ -/]*[0-~]/g;
// Remove C0/C1 control characters while keeping \t and \n so indented stack traces remain readable.
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export function stripAnsiAndControl(text: string): string {
  return text.replace(ANSI_ESCAPE, '').replace(CONTROL_CHARS, '');
}

// Builds plain text for the currently shown lines, reusing the formatted clock across lines in the same second.
export function formatConsolePlainText(rows: readonly ConsoleRow[], formatLineText: (row: ConsoleRow) => string = (row) => row.text): string {
  const out: string[] = [];
  let lastSecond = Number.NaN;
  let lastClock = '';
  for (const row of rows) {
    const second = Number.isFinite(row.time) ? Math.floor(row.time / 1000) : Number.NaN;
    const clock = second === lastSecond ? lastClock : formatClock(row.time);
    lastSecond = second;
    lastClock = clock;
    out.push(`${clock} ${stripAnsiAndControl(formatLineText(row))}`);
  }
  return out.join('\n');
}

const pad = (value: number): string => String(value).padStart(2, '0');

export function consoleDownloadFileName(serverName: string, date = new Date()): string {
  const safe = stripAnsiAndControl(serverName)
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  const prefix = safe === '' ? 'server' : safe;
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `${prefix}-console-${stamp}.log`;
}

// Triggers a plain-text download and revokes the object URL on the next turn; the returned callback revokes early on unmount.
export function downloadTextFile(text: string, fileName: string, onRevoked?: () => void): () => void {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let revoked = false;
  const revoke = (): void => {
    if (revoked) return;
    revoked = true;
    URL.revokeObjectURL(url);
    onRevoked?.();
  };
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.style.display = 'none';
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
  }
  const timer = window.setTimeout(revoke, 0);
  return () => {
    window.clearTimeout(timer);
    revoke();
  };
}
