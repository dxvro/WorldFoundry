// Unreal ini files as text. Every change touches only the lines of one key: comments, order, unknown lines and line
// endings stay as they are. Section and key names ignore upper and lower case, as the game does.

export interface IniEntry {
  key: string;
  value: string;
}

interface Line {
  // the line with its line ending
  raw: string;
  // lower-case name of the section the line belongs to; null before the first one
  section: string | null;
  isHeader: boolean;
  entry: IniEntry | null;
}

const bodyOf = (raw: string): string => raw.replace(/\r?\n$/, '');
const eolOf = (text: string): string => (text.includes('\r\n') ? '\r\n' : '\n');
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

function parse(text: string): Line[] {
  let section: string | null = null;
  return (text.match(/[^\n]*\n|[^\n]+$/g) ?? []).map((raw) => {
    const body = bodyOf(raw).trim();
    const header = /^\[(.*)\]$/.exec(body);
    if (header !== null) {
      section = (header[1] ?? '').trim().toLowerCase();
      return { raw, section, isHeader: true, entry: null };
    }
    const at = body.indexOf('=');
    const isEntry = at > 0 && !body.startsWith(';') && !body.startsWith('#');
    return { raw, section, isHeader: false, entry: isEntry ? { key: body.slice(0, at).trim(), value: body.slice(at + 1).trim() } : null };
  });
}

const join = (lines: readonly Line[]): string => lines.map((line) => line.raw).join('');
const belongs = (line: Line, section: string, key: string): boolean => line.entry !== null && line.section === section.toLowerCase() && same(line.entry.key, key);
const isBlank = (line: Line | undefined): boolean => line !== undefined && line.raw.trim() === '';

// Puts a line before `at`. The line before it gets a line ending when it was the last one of a file without one; the
// file then still ends without one.
function insertLine(lines: readonly Line[], at: number, body: string, eol: string): string {
  const before = join(lines.slice(0, at));
  const after = join(lines.slice(at));
  const open = before !== '' && !before.endsWith('\n');
  return `${before}${open ? eol : ''}${body}${open && after === '' ? '' : eol}${after}`;
}

const toLf = (text: string): string => text.replaceAll('\r\n', '\n');

// A text field of the browser only knows LF. With CRLF in its value, positions in it would be off by one per line.
export const forTextarea = toLf;

// The text of such a field with the line endings of the original; without a change it is the original itself
export function fromTextarea(text: string, original: string): string {
  const plain = toLf(text);
  if (plain === toLf(original)) return original;
  return original.includes('\r\n') ? plain.replaceAll('\n', '\r\n') : text;
}

// The names of all sections, in the spelling of the file
export const listSections = (text: string): string[] =>
  parse(text)
    .filter((line) => line.isHeader)
    .map((line) => bodyOf(line.raw).trim().slice(1, -1).trim());

// All pairs of a section in their order, repeated keys included
export const listEntries = (text: string, section: string): IniEntry[] => parse(text).flatMap((line) => (line.entry !== null && line.section === section.toLowerCase() ? [line.entry] : []));

// The last line with the key wins
export const getValue = (text: string, section: string, key: string): string | undefined => listEntries(text, section).findLast((entry) => same(entry.key, key))?.value;

export function setValue(text: string, section: string, key: string, input: string): string {
  const value = input.replace(/[\r\n]+/g, ' ').trim();
  const lines = parse(text);
  if (lines.some((line) => belongs(line, section, key))) {
    return lines
      .map((line) => {
        if (!belongs(line, section, key)) return line.raw;
        const body = bodyOf(line.raw);
        const [, start = '', end = ''] = /^([^=]*=\s*)(?:[\s\S]*\S)?(\s*)$/.exec(body) ?? [];
        return `${start}${value}${end}${line.raw.slice(body.length)}`;
      })
      .join('');
  }
  const eol = eolOf(text);
  const entry = `${key}=${value}`;
  const header = lines.findIndex((line) => line.isHeader && line.section === section.toLowerCase());
  if (header < 0) {
    const open = text !== '' && !text.endsWith('\n');
    const gap = text === '' || isBlank(lines.at(-1)) ? '' : eol;
    return `${text}${open ? eol : ''}${gap}[${section}]${eol}${entry}${eol}`;
  }
  let at = lines.findIndex((line, index) => index > header && line.isHeader);
  if (at < 0) at = lines.length;
  while (at > header + 1 && isBlank(lines[at - 1])) at--;
  return insertLine(lines, at, entry, eol);
}

export const removeKey = (text: string, section: string, key: string): string => join(parse(text).filter((line) => !belongs(line, section, key)));

// Puts the lines of a key back to where `original` has them, after the key was removed
export function restoreKey(text: string, original: string, section: string, key: string): string {
  const source = parse(original);
  let result = text;
  source.forEach((line, index) => {
    if (!belongs(line, section, key)) return;
    const lines = parse(result);
    const isSame = (a: Line, b: Line): boolean =>
      a.section === b.section && (a.entry !== null && b.entry !== null ? same(a.entry.key, b.entry.key) : a.isHeader === b.isHeader && bodyOf(a.raw).trim() === bodyOf(b.raw).trim());
    // the closest line above that is still there, then the blank lines in between
    let anchor = index - 1;
    let at = -1;
    for (; anchor >= 0 && at < 0; anchor--) {
      const wanted = source[anchor];
      if (wanted !== undefined && !isBlank(wanted)) at = lines.findLastIndex((candidate) => isSame(candidate, wanted));
    }
    if (at < 0) {
      result = setValue(result, section, key, line.entry?.value ?? '');
      return;
    }
    at++;
    for (let blanks = source.slice(anchor + 2, index).filter(isBlank).length; blanks > 0 && isBlank(lines[at]); blanks--) at++;
    result = insertLine(lines, at, bodyOf(line.raw), eolOf(original));
  });
  return result;
}

// After a change was taken back: a section that was added for it goes again, and a text that differs from the original
// only in the line endings at its end becomes the original
export function tidyAfterRemoval(text: string, original: string, section: string): string {
  let result = text;
  const name = section.toLowerCase();
  const isThere = (lines: readonly Line[]): boolean => lines.some((line) => line.isHeader && line.section === name);
  const lines = parse(text);
  if (!isThere(parse(original)) && isThere(lines) && lines.every((line) => line.section !== name || line.isHeader || isBlank(line))) {
    result = join(lines.filter((line) => line.section !== name));
  }
  return result.trimEnd() === original.trimEnd() ? original : result;
}
