// How values are recognized and written, shared by the formats

// Without a plus sign or leading zeros: in this form every format reads a number the same way
const INTEGER = /^-?(?:0|[1-9]\d*)$/;
const DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

export const isInteger = (value: string): boolean => INTEGER.test(value);
export const isDecimal = (value: string): boolean => DECIMAL.test(value);
export const isBoolean = (value: string): boolean => /^(?:true|false)$/i.test(value);
export const hasLineBreak = (value: string): boolean => /[\r\n]/.test(value);

export const writeInteger = (value: string): string | null => (isInteger(value) ? value : null);
export const writeDecimal = (value: string): string | null => (isDecimal(value) ? value : null);
export const writeBoolean = (value: string): string | null => (value === 'true' || value === 'false' ? value : null);

// The new word in the spelling of the old one: True -> False, TRUE -> FALSE, true -> false
export function inCaseOf(word: string, old: string): string {
  if (old === old.toLowerCase()) return word;
  return old === old.toUpperCase() ? word.toUpperCase() : `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
}

// Position of the quote that closes the string opened at `open`; -1 when the line or the text ends before it
export function closingQuote(text: string, open: number, escapes: boolean): number {
  const quote = text.charCodeAt(open);
  for (let at = open + 1; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (code === quote) return at;
    if (code === 10) return -1;
    if (escapes && code === 92) {
      at++;
      // a line may be continued after a backslash
      if (text[at] === '\r' && text[at + 1] === '\n') at++;
    }
  }
  return -1;
}

export interface Escapes {
  // the character after the backslash and what it stands for
  simple: ReadonlyMap<string, string>;
  // the kinds of character codes: x41, u0041, U00000041, d65 (\65)
  codes: string;
  // an unknown escape is the character itself; otherwise the string cannot be read
  lenient: boolean;
}

// null: an escape that the format does not know
export function unescape(body: string, { simple, codes, lenient }: Escapes): string | null {
  if (!body.includes('\\')) return body;
  let isBad = false;
  const result = body.replace(/\\(x[\da-fA-F]{2}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|\d{1,3}|\r\n|[\s\S]|$)/g, (_all, code: string) => {
    const known = simple.get(code);
    if (known !== undefined) return known;
    const isNumber = /^\d/.test(code);
    if (codes.includes(isNumber ? 'd' : code.charAt(0)) && (isNumber || code.length > 1)) {
      const point = isNumber ? Number(code) : Number.parseInt(code.slice(1), 16);
      // \200 is one byte of a longer character, not the character 200
      if (point <= (isNumber ? 127 : 0x10ffff)) return code.length === 5 ? String.fromCharCode(point) : String.fromCodePoint(point);
    } else if (lenient && !isNumber && !/^[xuU]?$/.test(code)) {
      return code;
    }
    isBad = true;
    return '';
  });
  return isBad ? null : result;
}

// What JSON.stringify leaves alone although TOML or YAML want it escaped: some of these end a line in YAML 1.1
const UNSAFE = /[\x7f-\x9f\u2028\u2029\uFEFF]/g;
// A string in double quotes with the escapes that JSON, JSON5, TOML and YAML have in common
export const doubleQuoted = (value: string): string => JSON.stringify(value).replace(UNSAFE, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
