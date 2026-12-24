import { FieldList, type FoundValue, type Scan } from './fields';
import { linesOf, skipMark } from './lines';
import { looseValue } from './loose';
import { type Escapes, unescape } from './values';

// Java .properties files

const ESCAPES: Escapes = { simple: new Map([['t', '\t'], ['n', '\n'], ['r', '\r'], ['f', '\f']]), codes: 'u', lenient: true };
// Java has no \x41 and no \65: there the backslash just goes
const decode = (raw: string): string | null => unescape(raw.replace(/\\([\s\S])/g, (all, char: string) => (/[xU\d]/.test(char) ? char : all)), ESCAPES);

// "#Thu Dec 24 10:00:00 UTC 2026": Java puts the time of saving below the title of the file
const DATE = /^#\w{3} \w{3} \d{2} \d{2}:\d{2}:\d{2} /m;

interface Style {
  // Java itself writes "\:" and "\="
  signs: boolean;
  // characters outside of ASCII as \u00e4
  codes: boolean;
}

function encode(value: string, { signs, codes }: Style): string {
  let raw = value.replaceAll('\\', '\\\\').replaceAll('\t', '\\t').replaceAll('\f', '\\f').replace(/^ /, '\\ ');
  if (signs) raw = raw.replace(/[:=#!]/g, '\\$&');
  return codes ? raw.replace(/[^\x20-\x7e]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`) : raw;
}

// End of the key: the first separator without a backslash before it
function keyEnd(line: string, from: number): number {
  let at = from;
  while (at < line.length && !/[=:\s]/.test(line.charAt(at))) at += line[at] === '\\' ? 2 : 1;
  return Math.min(at, line.length);
}

const isContinued = (line: string): boolean => {
  let slashes = 0;
  while (line[line.length - 1 - slashes] === '\\') slashes++;
  return slashes % 2 === 1;
};

export function scanProperties(text: string): Scan {
  const list = new FieldList();
  const style: Style = {
    signs: /\\[:=#!]/.test(text) || DATE.test(text),
    // a file that already has such characters is read as UTF-8
    codes: !/[^\x00-\x7f\uFEFF]/.test(text),
  };
  const lines = linesOf(text);
  let comments: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const { start: lineStart = 0, end = 0 } = lines[index] ?? {};
    const start = index === 0 ? lineStart + skipMark(text) : lineStart;
    const line = text.slice(start, end);
    const from = line.search(/\S/);
    if (from < 0) {
      comments = [];
      continue;
    }
    if (line[from] === '#' || line[from] === '!') {
      if (DATE.test(line)) comments = [];
      else comments.push(line.slice(from).replace(/^[#!]+/, ''));
      continue;
    }
    if (isContinued(line)) {
      while (index < lines.length - 1 && isContinued(text.slice(lines[index]?.start, lines[index]?.end))) index++;
      list.textOnly++;
      comments = [];
      continue;
    }
    const at = keyEnd(line, from);
    const separator = /^\s*[=:]?\s*/.exec(line.slice(at))?.[0] ?? '';
    const key = decode(line.slice(from, at));
    const raw = line.slice(at + separator.length);
    const value = decode(raw);
    if (key === null || value === null) list.textOnly++;
    else {
      const found: FoundValue = { ...looseValue(start + at + separator.length, raw) };
      const writePlain = found.write;
      if (found.kind === 'text') found.value = value;
      found.write = (next) => {
        const encoded = found.kind === 'boolean' ? writePlain(next) : next;
        return encoded === null ? null : `${separator === '' ? '=' : ''}${encode(encoded, style)}`;
      };
      list.add([], key, comments, found);
    }
    comments = [];
  }
  return list.scan();
}
