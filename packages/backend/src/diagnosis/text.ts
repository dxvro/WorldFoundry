import { sanitizeUntrustedText } from '../notify/format.js';
import { stripColors } from '../process/lines.js';

// Bounds of what is searched: a crash prints its reason at the end
export const MAX_LINES = 500;
const MAX_REPORT_LINES = 1500;
export const MAX_LINE_LENGTH = 600;
const MAX_NAME_LENGTH = 60;

// "[12:00:00] [Server thread/ERROR] [net.minecraft.Main/FATAL]: " and "[12:00:00 ERROR]: ". A chat line keeps its "<name>"
// after it, so a rule that is tied to the start of the text never matches what a player wrote.
const LOG_HEADER = /^\[[^\]]{1,80}\](?: \[[^\]]{1,160}\]){0,3}: /;

// The lines shortened, without colours, log header and indentation: the last ones of a console, the first ones of a crash
// report (what follows there are long lists of the system and the mods)
export function prepareLines(lines: readonly string[], part: 'end' | 'start' = 'end'): string[] {
  return (part === 'end' ? lines.slice(-MAX_LINES) : lines.slice(0, MAX_REPORT_LINES)).map((line) => stripColors(line.slice(0, MAX_LINE_LENGTH)).trim().replace(LOG_HEADER, '').trim());
}

const REVEALING = /[\\/]|\d{1,3}(?:\.\d{1,3}){3}|:\/\//;

// A name from a log for the interface and notifications; `fallback` when it could reveal a path or an address
export function safeName(raw: string, fallback = 'unknown'): string {
  const name = sanitizeUntrustedText(raw, MAX_NAME_LENGTH);
  return REVEALING.test(name) ? fallback : name;
}

// The last part of a path
export function safeFileName(raw: string): string {
  return safeName(raw.split(/[\\/]/).filter((part) => part !== '').at(-1) ?? '');
}
