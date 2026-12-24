import { Cursor } from './cursor';
import { type FoundValue, type Scan, Tree } from './fields';
import { closingQuote, doubleQuoted, type Escapes, isDecimal, isInteger, unescape, writeBoolean, writeDecimal, writeInteger } from './values';

// JSON with everything that JSON5 adds: comments, commas at the end, names without quotes, single quotes

const ESCAPES: Escapes = {
  simple: new Map([['b', '\b'], ['f', '\f'], ['n', '\n'], ['r', '\r'], ['t', '\t'], ['v', '\v'], ['0', '\0'], ['\n', ''], ['\r\n', '']]),
  codes: 'xu',
  lenient: true,
};
// a number in a form that would be lost when it is written again
const ODD = /^(?:null|[+-]?(?:Infinity|NaN|0[xX][\da-fA-F]+|(?:\d+\.?|\d*\.\d+)(?:[eE][+-]?\d+)?))$/;

const writeDouble = (value: string): string => doubleQuoted(value);
// In "\\" and "\"" the backslash is not the start of something else
const writeSingle = (value: string): string =>
  `'${doubleQuoted(value)
    .slice(1, -1)
    .replace(/\\([\s\S])|'/g, (all, char: string | undefined) => (char === '"' ? '"' : char === undefined ? "\\'" : all))}'`;

export function scanJson(text: string): Scan {
  const tree = new Tree();
  const cursor = new Cursor(text, { line: '//', block: ['/*', '*/'] });
  const frames: ('{' | '[')[] = [];
  const damaged = (): Scan => ({ fields: [], textOnly: 0, problem: Math.min(cursor.position, text.length) });

  // the string at the cursor, or null when it is damaged
  const readString = (): string | null => {
    const close = closingQuote(text, cursor.position, true);
    const value = close < 0 ? null : unescape(text.slice(cursor.position + 1, close), ESCAPES);
    if (value !== null) cursor.position = close + 1;
    return value;
  };
  const isQuote = (): boolean => cursor.char === '"' || cursor.char === "'";
  const readWord = (): string => {
    const from = cursor.position;
    while (!cursor.isAtEnd && !/[\s,:[\]{}"'/]/.test(cursor.char ?? '')) cursor.position++;
    return text.slice(from, cursor.position);
  };

  // undefined: damaged, null: only for the text view
  const readScalar = (): FoundValue | null | undefined => {
    const start = cursor.position;
    if (isQuote()) {
      const write = cursor.char === '"' ? writeDouble : writeSingle;
      const value = readString();
      if (value === null) return undefined;
      return text.slice(start, cursor.position).includes('\n') ? null : { start, end: cursor.position, value, kind: 'text', write };
    }
    const value = readWord();
    const place = { start, end: cursor.position, value };
    if (value === 'true' || value === 'false') return { ...place, kind: 'boolean', write: writeBoolean };
    if (isInteger(value)) return { ...place, kind: 'integer', write: writeInteger };
    if (isDecimal(value)) return { ...place, kind: 'decimal', write: writeDecimal };
    if (ODD.test(value)) return null;
    cursor.position = start;
    return undefined;
  };

  if (!cursor.skip()) return damaged();
  if (cursor.isAtEnd) return tree.list.scan();
  for (;;) {
    // here a value, a name or the end of an empty map or list is next
    const frame = frames.at(-1);
    if (!cursor.skip()) return damaged();
    if (frame !== undefined && cursor.char === (frame === '{' ? '}' : ']')) {
      cursor.position++;
      frames.pop();
      tree.leave();
      cursor.done(null);
    } else {
      const comments = cursor.take();
      let key: string | null = null;
      if (frame === '{') {
        key = isQuote() ? readString() : readWord() || null;
        if (key === null || !cursor.skip() || cursor.char !== ':') return damaged();
        cursor.position++;
        if (!cursor.skip()) return damaged();
      }
      const { char } = cursor;
      if (char === '{' || char === '[') {
        cursor.take();
        cursor.position++;
        frames.push(char);
        tree.enter(key, char === '[');
        continue;
      }
      const found = readScalar();
      if (found === undefined) return damaged();
      cursor.done(tree.value(key, comments, found));
    }
    // here the value is complete: a comma, or the end of the maps and lists around it
    for (;;) {
      if (!cursor.skip()) return damaged();
      const outer = frames.at(-1);
      if (outer === undefined) return cursor.isAtEnd ? tree.list.scan() : damaged();
      if (cursor.char === ',') {
        cursor.position++;
        break;
      }
      if (cursor.char !== (outer === '{' ? '}' : ']')) return damaged();
      cursor.position++;
      frames.pop();
      tree.leave();
      cursor.done(null);
    }
  }
}
