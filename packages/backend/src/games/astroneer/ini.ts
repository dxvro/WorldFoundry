import { foldKey, newlineOf, splitLines } from '../setting-key.js';

// The settings files of Astroneer, an Unreal Engine game: [Section] and Key=Value. The server writes them back itself
// and repeats some keys in them, so only the lines of the given keys change.

const isHeader = (line: string): boolean => foldKey(line).startsWith('[');
const headerOf = (line: string): string => `${foldKey(line).split(']')[0] ?? ''}]`;
// also "+Key", ".Key" and the like, with which Unreal adds to a value or removes one, and "Key[0]"
const keyOf = (line: string): string | null => {
  const at = line.indexOf('=');
  return at === -1 ? null : foldKey(line.slice(0, at)).replace(/^[-+.!@*^~]+/, '').replace(/[[(].*$/, '');
};

// Text of the user in one line of an ini file: without what would end the line or a quoted value
export const cleanValue = (value: string): string => value.replace(/["\\\p{Cc}\u2028\u2029]/gu, '');

// Without quotation marks Unreal takes "//" for a comment and "|" for the end of the line, joins lines at curly brackets
// and drops spaces around a value
const formatted = (raw: string | number | boolean): string => {
  if (typeof raw === 'boolean') return raw ? 'True' : 'False';
  const value = cleanValue(String(raw));
  return /[|{}]|\/\/|^\s|\s$/.test(value) ? `"${value}"` : value;
};

// Afterwards every key of `values` stands once in the section, or not at all when its value is null. Names in Unreal have
// no letter case, and a section can be repeated: every form and place of a key counts. Everything else stays.
export function setIniValues(text: string, section: string, values: Record<string, string | number | boolean | null>): string {
  const lines = splitLines(text);
  const newline = newlineOf(lines);
  const own = headerOf(`[${section}]`);
  const entries = new Map(Object.entries(values).map(([key, value]) => [foldKey(key), value === null ? null : `${key}=${formatted(value)}`]));
  const pending = new Map([...entries].filter((entry): entry is [string, string] => entry[1] !== null));
  const out: string[] = [];
  let inside = false;
  // where new keys go: behind the last line with content of the first section of this name
  let end = -1;
  let first = true;
  for (const line of lines) {
    if (isHeader(line.text)) {
      if (inside) first = false;
      inside = headerOf(line.text) === own;
    }
    const key = inside && !isHeader(line.text) ? keyOf(line.text) : null;
    if (key !== null && entries.has(key)) {
      const entry = pending.get(key);
      if (entry === undefined) continue;
      pending.delete(key);
      out.push(entry + (line.eol || newline));
    } else out.push(line.text + line.eol);
    if (inside && first && line.text.trim() !== '') end = out.length;
  }
  if (pending.size === 0) return out.join('');
  const added = [...pending.values()].map((entry) => entry + newline);
  const closeLine = (index: number): void => {
    const line = out[index];
    if (line !== undefined && !line.endsWith('\n')) out[index] = line + newline;
  };
  if (end === -1) {
    closeLine(out.length - 1);
    out.push(...(out.length === 0 ? [] : [newline]), `[${section}]${newline}`, ...added);
  } else {
    closeLine(end - 1);
    out.splice(end, 0, ...added);
  }
  return out.join('');
}

// The value of a key without its quotation marks; of a repeated key the last one
export function iniValue(text: string, section: string, key: string): string | undefined {
  const own = headerOf(`[${section}]`);
  let inside = false;
  let found: string | undefined;
  for (const { text: line } of splitLines(text)) {
    if (isHeader(line)) inside = headerOf(line) === own;
    else if (inside && keyOf(line) === foldKey(key)) found = line.slice(line.indexOf('=') + 1).trim().replace(/^"(.*)"$/, '$1');
  }
  return found;
}
