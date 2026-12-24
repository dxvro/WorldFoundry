import { Cursor } from './cursor';
import { type FoundValue, NOTHING, type Scan, Tree } from './fields';
import { closingQuote, type Escapes, isDecimal, isInteger, unescape, writeBoolean, writeDecimal } from './values';

// Lua files that only hold values, such as SandboxVars.lua. As soon as anything else stands in one, it is a program and
// gets no form.

const ESCAPES: Escapes = {
  simple: new Map([['a', '\x07'], ['b', '\b'], ['f', '\f'], ['n', '\n'], ['r', '\r'], ['t', '\t'], ['v', '\v'], ['\n', '\n'], ['\r\n', '\n']]),
  codes: 'd',
  lenient: true,
};
const NAME = /[A-Za-z_]\w*/y;
const NUMBER = /-?\s*(?:0[xX][\da-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(?![\w.])/y;
const LONG_OPEN = /\[=*\[/y;

const quoteWith =
  (quote: string) =>
  (value: string): string =>
    `${quote}${value
      .replace(/[\\"']/g, (char) => (char === '\\' || char === quote ? `\\${char}` : char))
      .replace(/[\x00-\x1f\x7f]/g, (char) => (char === '\t' ? '\\t' : `\\${String(char.charCodeAt(0)).padStart(3, '0')}`))}${quote}`;

export function scanLua(text: string): Scan {
  const tree = new Tree();
  const cursor = new Cursor(text, { line: '--', block: ['--[[', ']]'] });
  let depth = 0;

  const match = (pattern: RegExp): string | null => {
    pattern.lastIndex = cursor.position;
    return pattern.exec(text)?.[0] ?? null;
  };
  const take = (sign: string): boolean => {
    if (!cursor.skip() || cursor.char !== sign) return false;
    cursor.position++;
    return true;
  };

  // undefined: not a plain value, null: only for the text view
  const readScalar = (): FoundValue | null | undefined => {
    const start = cursor.position;
    const quote = cursor.char;
    if (quote === '"' || quote === "'") {
      const close = closingQuote(text, start, true);
      if (close < 0) return undefined;
      cursor.position = close + 1;
      const value = unescape(text.slice(start + 1, close), ESCAPES);
      return value === null ? null : { start, end: close + 1, value, kind: 'text', write: quoteWith(quote) };
    }
    const long = match(LONG_OPEN);
    if (long !== null) {
      const end = text.indexOf(long.replaceAll('[', ']'), start + long.length);
      if (end < 0) return undefined;
      cursor.position = end + long.length;
      return null;
    }
    const value = match(NUMBER) ?? match(NAME) ?? '';
    cursor.position += value.length;
    const place = { start, end: cursor.position, value };
    if (value === 'true' || value === 'false') return { ...place, kind: 'boolean', write: writeBoolean };
    // Lua has one type for all numbers, and the comments may say that this one takes fractions
    if (isInteger(value)) return { ...place, kind: 'integer', guessed: true, write: writeDecimal };
    if (isDecimal(value)) return { ...place, kind: 'decimal', write: writeDecimal };
    return value === 'nil' || /^[-.\d]/.test(value) ? null : undefined;
  };

  // The name before "=", null for a value without one, undefined for something else
  const readKey = (): string | null | undefined => {
    const start = cursor.position;
    const name = match(NAME);
    if (name !== null) {
      cursor.position += name.length;
      if (take('=') && cursor.char !== '=') return name;
      cursor.position = start;
      return null;
    }
    if (cursor.char !== '[' || match(LONG_OPEN) !== null) return null;
    cursor.position++;
    if (!cursor.skip()) return undefined;
    const key = readScalar();
    return key != null && take(']') && take('=') ? key.value : undefined;
  };

  for (;;) {
    if (!cursor.skip()) return NOTHING;
    if (depth === 0) {
      if (cursor.isAtEnd) return tree.list.scan();
      if (match(/local(?=\s)/y) !== null) {
        cursor.position += 5;
        cursor.skip();
      }
    }
    const comments = cursor.take();
    let isClosed = false;
    if (depth > 0 && cursor.char === '}') {
      cursor.position++;
      tree.leave();
      depth--;
      cursor.done(null);
      isClosed = true;
    } else {
      const isReturn = depth === 0 && match(/return\b/y) !== null;
      if (isReturn) cursor.position += 6;
      const key = isReturn ? null : readKey();
      if (key === undefined || (key === null && depth === 0 && !isReturn) || !cursor.skip()) return NOTHING;
      if (cursor.char === '{') {
        cursor.take();
        cursor.position++;
        // the table of "return { ... }" is the top level itself, others are sections
        if (depth === 0 && !isReturn) tree.enter(null, false);
        tree.enter(key, false);
        depth++;
        continue;
      }
      const found = readScalar();
      if (found === undefined) return NOTHING;
      cursor.done(tree.value(key, comments, found));
    }
    if (!cursor.skip()) return NOTHING;
    if (depth === 0) {
      if (isClosed) tree.leave();
      if (cursor.char === ';') cursor.position++;
    } else if (cursor.char === ',' || cursor.char === ';') cursor.position++;
    else if (cursor.char !== '}') return NOTHING;
  }
}
