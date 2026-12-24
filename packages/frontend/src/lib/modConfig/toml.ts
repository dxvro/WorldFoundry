import { Cursor } from './cursor';
import { FieldList, type FoundValue, type Scan, type Section, subsection } from './fields';
import { closingQuote, doubleQuoted, type Escapes, isDecimal, isInteger, unescape, writeBoolean, writeDecimal, writeInteger } from './values';

const ESCAPES: Escapes = {
  simple: new Map([['b', '\b'], ['e', '\x1b'], ['f', '\f'], ['n', '\n'], ['r', '\r'], ['t', '\t'], ['"', '"'], ['\\', '\\']]),
  codes: 'xuU',
  lenient: false,
};
// Dates, and numbers in a form that would be lost when they are written again
const DATE = /^(?:\d{4}-\d\d-\d\d(?:[Tt]\S+)?|\d\d:\d\d(?::\d\d(?:\.\d+)?)?)$/;
const ODD = /^[+-]?(?:inf|nan|0x[\da-fA-F_]+|0o[0-7_]+|0b[01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?)$/;

// A literal string has no escapes; what does not fit into one gets double quotes
const writeLiteral = (value: string): string => (/['\x00-\x08\x0a-\x1f\x7f]/.test(value) ? doubleQuoted(value) : `'${value}'`);

interface Table {
  parts: Map<string, Table>;
  // number of elements of an array of tables, 0 for a plain table
  elements: number;
  isDefined: boolean;
}

const newTable = (): Table => ({ parts: new Map(), elements: 0, isDefined: false });

export function scanToml(text: string): Scan {
  const list = new FieldList();
  const cursor = new Cursor(text, { line: '#' });
  const root = newTable();
  let table = root;
  let section: Section = [];
  const damaged = (position = cursor.position): Scan => ({ fields: [], textOnly: 0, problem: Math.min(position, text.length) });

  // the string at the cursor; null: damaged
  const readString = (): string | null => {
    const isBasic = cursor.char === '"';
    const close = closingQuote(text, cursor.position, isBasic);
    const body = text.slice(cursor.position + 1, close);
    const value = close < 0 ? null : isBasic ? unescape(body, ESCAPES) : body;
    if (value !== null) cursor.position = close + 1;
    return value;
  };
  const isQuote = (): boolean => cursor.char === '"' || cursor.char === "'";
  const isLongQuote = (): boolean => text.startsWith('"""', cursor.position) || text.startsWith("'''", cursor.position);

  // a, a.b or a."b c"; null: damaged
  const readPath = (): string[] | null => {
    const path: string[] = [];
    for (;;) {
      cursor.blanks();
      let part: string | null;
      if (isQuote()) part = readString();
      else {
        const from = cursor.position;
        while (!cursor.isAtEnd && !/[\s.=[\]{}#"',]/.test(cursor.char ?? '')) cursor.position++;
        part = text.slice(from, cursor.position) || null;
      }
      if (part === null) return null;
      path.push(part);
      cursor.blanks();
      if (cursor.char !== '.') return path;
      cursor.position++;
    }
  };

  // Moves behind the closing quotes; false: there are none
  const skipLongString = (): boolean => {
    const quotes = text.slice(cursor.position, cursor.position + 3);
    for (let at = cursor.position + 3; ; at += 3) {
      at = text.indexOf(quotes, at);
      if (at < 0) return false;
      let slashes = 0;
      while (quotes === '"""' && text[at - 1 - slashes] === '\\') slashes++;
      if (slashes % 2 === 1) {
        at -= 2;
        continue;
      }
      // up to two more quotes belong to the text
      cursor.position = at + 3;
      while (cursor.char === quotes[0] && cursor.position < at + 5) cursor.position++;
      return true;
    }
  };

  // Moves behind an array or inline table; false: it is damaged
  const skipBrackets = (): boolean => {
    const open: string[] = [];
    do {
      const { char } = cursor;
      if (isLongQuote()) {
        if (!skipLongString()) return false;
      } else if (isQuote()) {
        if (readString() === null) return false;
      } else {
        if (char === '[') open.push(']');
        else if (char === '{') open.push('}');
        else if ((char === ']' || char === '}') && open.pop() !== char) return false;
        cursor.position++;
      }
      if (open.length > 0) {
        cursor.skip();
        if (cursor.isAtEnd) return false;
      }
    } while (open.length > 0);
    return true;
  };

  // undefined: damaged, null: only for the text view
  const readValue = (): FoundValue | null | undefined => {
    const start = cursor.position;
    if (isLongQuote()) return skipLongString() ? null : undefined;
    if (isQuote()) {
      const write = cursor.char === '"' ? doubleQuoted : writeLiteral;
      const value = readString();
      return value === null ? undefined : { start, end: cursor.position, value, kind: 'text', write };
    }
    if (cursor.char === '[' || cursor.char === '{') return skipBrackets() ? null : undefined;
    while (!cursor.isAtEnd && !/[\s#,]/.test(cursor.char ?? '')) cursor.position++;
    const value = text.slice(start, cursor.position);
    const place = { start, end: cursor.position, value };
    if (value === 'true' || value === 'false') return { ...place, kind: 'boolean', write: writeBoolean };
    if (isInteger(value)) return { ...place, kind: 'integer', write: writeInteger };
    if (isDecimal(value)) return { ...place, kind: 'decimal', write: writeDecimal };
    if (DATE.test(value)) {
      // "1979-05-27 07:32:00Z"
      cursor.position += /^ \d\d:\d\d[\d:.Zz+-]*/.exec(text.slice(cursor.position, cursor.position + 40))?.[0].length ?? 0;
      return null;
    }
    return ODD.test(value) ? null : undefined;
  };

  // Goes to a table along its path; the elements of an array of tables are sections "#1", "#2" ...
  const enter = (from: Table, path: readonly string[], isElement: boolean): Table => {
    let current = from;
    path.forEach((part, index) => {
      let next = current.parts.get(part);
      if (next === undefined) {
        next = newTable();
        current.parts.set(part, next);
      }
      section = subsection(section, part);
      if (isElement && index === path.length - 1) {
        next.elements++;
        next.parts = new Map();
      }
      if (next.elements > 0) section = subsection(section, `#${next.elements}`);
      current = next;
    });
    return current;
  };

  for (;;) {
    cursor.skip();
    if (cursor.isAtEnd) return list.scan();
    const start = cursor.position;
    const comments = cursor.take();
    if (cursor.char === '[') {
      const isElement = text[cursor.position + 1] === '[';
      cursor.position += isElement ? 2 : 1;
      const path = readPath();
      if (path === null || !text.startsWith(isElement ? ']]' : ']', cursor.position)) return damaged();
      cursor.position += isElement ? 2 : 1;
      section = [];
      table = enter(root, path, isElement);
      // the game refuses a table that is there twice
      if (!isElement && (table.isDefined || table.elements > 0)) return damaged(start);
      table.isDefined = true;
    } else {
      const path = readPath();
      const key = path?.pop();
      if (path === null || key === undefined || cursor.char !== '=') return damaged();
      cursor.position++;
      cursor.blanks();
      const found = readValue();
      if (found === undefined) return damaged(start);
      const outer: Section = section;
      const owner = path.length === 0 ? table : enter(table, path, false);
      if (owner.parts.has(key)) return damaged(start);
      owner.parts.set(key, { ...newTable(), isDefined: true });
      if (found === null) {
        list.textOnly++;
        // comments inside of an array are not about the next key
        cursor.take();
      }
      cursor.done(found === null ? null : list.add(section, key, comments, found));
      section = outer;
    }
    cursor.blanks();
    if (!/^[\n#]?$/.test(text.charAt(cursor.position))) return damaged();
  }
}
