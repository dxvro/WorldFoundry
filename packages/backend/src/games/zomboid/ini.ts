import { stripControlChars } from '../../servers/schemas.js';
import { foldKey, newlineOf, splitLines } from '../setting-key.js';

// the key in front of the first "="; null for comments and other lines
function keyOf(line: string): string | null {
  const index = line.indexOf('=');
  if (index <= 0) return null;
  const key = line.slice(0, index);
  return foldKey(key).startsWith('#') ? null : key;
}

// Settings with one "Key=Value" per line: Project Zomboid's <profile>.ini and Terraria's serverconfig.txt. Every key in
// `values` stands in the result exactly once, as "Key=value" in the place of its first occurrence: repeated ones and
// other spellings (letter case, spaces, invisible characters) are removed. All other lines, comments and line ends stay.
export function setIniValues(text: string, values: Record<string, string>): string {
  const own = new Map(Object.entries(values).map(([key, value]) => [foldKey(key), `${key}=${stripControlChars(value)}`]));
  const written = new Set<string>();
  const lines = splitLines(text);
  const newline = newlineOf(lines);
  let out = '';
  for (const line of lines) {
    const eol = line.eol || newline;
    const key = keyOf(line.text);
    const folded = key === null ? '' : foldKey(key);
    const entry = own.get(folded);
    if (entry === undefined) out += line.text + eol;
    else if (!written.has(folded)) {
      written.add(folded);
      out += entry + eol;
    }
  }
  for (const [folded, entry] of own) if (!written.has(folded)) out += entry + newline;
  return out === '' ? '\n' : out;
}

// A key is found in every spelling setIniValues would replace; the exact one goes first.
class IniValues extends Map<string, string> {
  private readonly spellings = new Map<string, string>();

  override set(key: string, value: string): this {
    this.spellings.set(foldKey(key), value);
    return super.set(key, value);
  }

  override get(key: string): string | undefined {
    return super.get(key) ?? this.spellings.get(foldKey(key));
  }

  override has(key: string): boolean {
    return this.get(key) !== undefined;
  }
}

// of a repeated key the last value counts
export function readIniValues(text: string): Map<string, string> {
  const values = new IniValues();
  for (const { text: line } of splitLines(text)) {
    const key = keyOf(line);
    if (key !== null) values.set(key.trim(), line.slice(line.indexOf('=') + 1));
  }
  return values;
}
