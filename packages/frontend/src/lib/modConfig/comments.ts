import type { RawField } from './fields';
import type { ConfigField } from './types';
import { isBoolean, isDecimal, isInteger } from './values';

// Descriptions, defaults, ranges and choices from the comments of a value

type Meta = Pick<ConfigField, 'description' | 'kind' | 'default' | 'min' | 'max' | 'options'>;
export type Dialect = 'bepinex' | 'forge' | 'lua' | 'toml' | 'plain';

const INTEGER_TYPES = new Map<string, { min?: number; max?: number }>([
  ['Byte', { min: 0, max: 255 }],
  ['SByte', { min: -128, max: 127 }],
  ['Int16', { min: -32768, max: 32767 }],
  ['UInt16', { min: 0, max: 65535 }],
  ['Int32', {}],
  ['UInt32', { min: 0 }],
  ['Int64', {}],
  ['UInt64', { min: 0 }],
]);
const DECIMAL_TYPES = new Set(['Single', 'Double', 'Decimal']);

// Numbers like these take fractions, also when the file has a plain 1
const FRACTION_WORDS = new Set(['multiplier', 'factor', 'ratio', 'scale', 'rate', 'chance']);
const wordsOf = (key: string): string[] => (key.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+/g) ?? []).map((word) => word.toLowerCase());

// "0.00", "1E+10" and ".5" are fine in a comment
const NUMBER = String.raw`[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?`;
const isNumber = (value: string): boolean => new RegExp(`^${NUMBER}$`).test(value);
const isWhole = (value: string): boolean => /^[-+]?\d+$/.test(value);

interface Hint {
  // the lines that say it; they leave the description when it is used
  line: number;
  // what stays of the line
  rest: string;
}

interface Hints {
  type?: Hint & { name: string };
  default?: Hint & { value: string };
  range?: Hint & { min?: string; max?: string };
  options?: Hint & { values: string[] };
  isFlags: boolean;
}

const listOf = (text: string): string[] => text.split(',').map((item) => item.trim()).filter((item) => item !== '');

// Free words such as "low, medium or high" or "0, 1, 2 (recommended)" are no list: a wrong choice would end up in the
// file. So here every item has to be one word or number. The names that Forge and NeoForge list always are.
function wordListOf(text: string): string[] | null {
  // "LOW, HIGH." ends a sentence, "1.19, 1.20." may be anything
  const items = listOf(text.replace(/(^|[\s,])([^\s,.]+)\.$/, '$1$2'));
  const isList = items.length > 1 && items.every((item) => /^[-+]?[\p{L}\p{N}_]+(?:[-.:/][\p{L}\p{N}_]+)*$/u.test(item) && !/^\d[\d.]*-\d[\d.]*$/.test(item));
  return isList && !/^(?:etc|and|or)$/i.test(items.at(-1) ?? '') ? items : null;
}

// The end of a line is enough for the hints that stand there, and keeps the expressions fast
const TAIL = 200;
const LUA_TAIL = new RegExp(String.raw`(?:\bMin(?:imum)?\s?[:=]\s?(${NUMBER}),?\s{0,3})?(?:\bMax(?:imum)?\s?[:=]\s?(${NUMBER}),?\s{0,3})?(?:\bDefault\s?[:=]\s?(${NUMBER}|true|false))?$`, 'i');

function readForgeTail(line: string, index: number, hints: Hints): void {
  if (!line.endsWith(']')) return;
  const open = Math.max(line.lastIndexOf('[range: '), line.lastIndexOf('[default: '));
  if (open < 0) return;
  const rest = line.slice(0, open).trim();
  const body = line.slice(open + 1, -1);
  const [, min, max, after = ''] = /^range: (\S+) ~ ([^\s,]+)(?:, )?(.*)$/.exec(body) ?? [];
  if (min !== undefined && max !== undefined) hints.range = { line: index, rest, min, max };
  const [, value] = /^default: ?(.*)$/.exec(min === undefined ? body : after) ?? [];
  if (value !== undefined) hints.default = { line: index, rest, value };
}

function readLuaTail(line: string, index: number, hints: Hints): void {
  const tail = line.slice(-TAIL);
  const found = LUA_TAIL.exec(tail);
  if (found === null || found[0] === '') return;
  const [all, min, max, value] = found;
  const before = line.slice(0, line.length - all.length).trim();
  const rest = before.endsWith(',') ? before.slice(0, -1) : before;
  if (min !== undefined || max !== undefined) hints.range = { line: index, rest, min, max };
  if (value !== undefined) hints.default = { line: index, rest, value };
}

function readHints(lines: readonly string[], dialect: Dialect): Hints {
  const hints: Hints = { isFlags: false };
  lines.forEach((line, index) => {
    const at = line.indexOf(':');
    const name = at < 0 || at > 40 ? '' : line.slice(0, at).trim().toLowerCase();
    const value = line.slice(at + 1).trim();
    const hint: Hint = { line: index, rest: '' };
    if (dialect === 'bepinex') {
      if (name === 'setting type') hints.type = { ...hint, name: value };
      else if (name === 'default value') hints.default = { ...hint, value };
      // the generated lines follow the type; the same words before it are from the description
      else if (name === 'acceptable values' && hints.type !== undefined) hints.options = { ...hint, values: listOf(value) };
      else if (name === 'acceptable value range') {
        const [, min, max] = /^From (\S+) to (\S+)$/i.exec(value) ?? [];
        if (min !== undefined && max !== undefined) hints.range = { ...hint, min, max };
      } else if (line.startsWith('Multiple values can be set at the same time')) hints.isFlags = true;
      if (hints.type !== undefined) return;
    }
    if (name === 'default') hints.default = { ...hint, value };
    else if (name === 'allowed values') {
      const values = wordListOf(value);
      if (values !== null) hints.options = { ...hint, values };
    } else if (name === 'range') {
      const [, min, max] = /^(\S+) ~ (\S+)$/.exec(value) ?? [];
      const [, sign, limit] = /^([<>])=? ?(\S+)$/.exec(value) ?? [];
      if (min !== undefined) hints.range = { ...hint, min, max };
      else if (limit !== undefined) hints.range = sign === '>' ? { ...hint, min: limit } : { ...hint, max: limit };
    } else if (dialect === 'forge') readForgeTail(line, index, hints);
    else if (dialect === 'lua') readLuaTail(line, index, hints);
  });
  return hints;
}

const includesWord = (words: readonly string[], word: string): boolean => words.some((item) => item.toLowerCase() === word.toLowerCase());

// Whether the value stays of its type with every choice: "auto" cannot stand where the file has a number
function fitsType({ kind, loose }: RawField, options: readonly string[]): boolean {
  if (loose || kind === 'text') return true;
  return options.every((option) => (kind === 'integer' ? isInteger(option) : isDecimal(option) && !isInteger(option)));
}

export function describe(raw: RawField, dialect: Dialect): Meta {
  const lines = raw.comments.map((line) => line.trim()).map((line) => (/^[-#=*_~+]{3,}$/.test(line) ? '' : line));
  const hints = readHints(lines, dialect);
  const used = new Map<number, string>();
  const mark = (hint: Hint): void => void used.set(hint.line, hint.rest);
  const meta: Meta = { description: '', kind: raw.kind };

  if (hints.type !== undefined) {
    mark(hints.type);
    const { name } = hints.type;
    const limits = INTEGER_TYPES.get(name);
    if (name === 'Boolean') meta.kind = 'boolean';
    else if (limits !== undefined) Object.assign(meta, { kind: 'integer' }, limits);
    else meta.kind = DECIMAL_TYPES.has(name) ? 'decimal' : 'text';
  } else if (raw.guessed && raw.kind === 'integer') {
    const { range } = hints;
    const numbers = [range?.min, range?.max, hints.default?.value].filter((value) => value !== undefined);
    const hasFraction = numbers.some((value) => isNumber(value) && !isWhole(value));
    if (hasFraction || wordsOf(raw.key).some((word) => FRACTION_WORDS.has(word))) meta.kind = 'decimal';
  }

  // A list that names neither the value nor the default was not meant or not read right
  const { options } = hints;
  if (options !== undefined && meta.kind !== 'boolean' && !hints.isFlags && fitsType(raw, options.values) && [raw.value, hints.default?.value ?? raw.value].some((value) => includesWord(options.values, value))) {
    mark(options);
    meta.kind = 'choice';
    meta.options = options.values;
  } else if (meta.kind === 'boolean' && !isBoolean(raw.value)) {
    // a switch could not show what the file has
    meta.kind = 'choice';
    meta.options = ['true', 'false'];
  }

  const { range } = hints;
  if (range !== undefined && (meta.kind === 'integer' || meta.kind === 'decimal')) {
    const limits = [range.min, range.max].filter((value) => value !== undefined);
    if (limits.every(isNumber)) {
      mark(range);
      if (range.min !== undefined) meta.min = Number(range.min);
      if (range.max !== undefined) meta.max = Number(range.max);
    }
  }

  const fallback = hints.default === undefined ? null : defaultFor(meta, hints.default.value, dialect);
  if (hints.default !== undefined && fallback !== null) {
    mark(hints.default);
    meta.default = fallback;
  }
  meta.description = lines
    .map((line, index) => used.get(index) ?? line)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return meta;
}

// null: not a value for this field, so the words stay in the description
function defaultFor({ kind, options }: Meta, value: string, dialect: Dialect): string | null {
  if (kind === 'boolean') return isBoolean(value) ? value.toLowerCase() : null;
  if (kind === 'integer') return isInteger(value) ? value : null;
  if (kind === 'decimal') return isDecimal(value) ? value : null;
  const plain = dialect === 'toml' && /^".*"$/.test(value) ? value.slice(1, -1) : value;
  if (kind === 'choice') return includesWord(options ?? [], plain) ? plain : null;
  // elsewhere "Default:" may be followed by any words
  return dialect === 'plain' || dialect === 'lua' ? null : plain;
}

const SECRET = /passw(?:or)?d|passphrase|pwd|token|secret|webhook|apikey|privatekey|accesskey|authkey|credential/;
const SECRET_END = new RegExp(`(?:${SECRET.source})$`);

export function isSecret({ key, section }: RawField, { kind }: Meta): boolean {
  if (kind !== 'text' && kind !== 'integer') return false;
  const name = key.replace(/[^\p{L}\d]/gu, '').toLowerCase();
  if (wordsOf(key).at(-1) === 'pass') return true;
  // "minTokenLength = 8" is none
  if (kind === 'integer') return SECRET_END.test(name);
  return SECRET.test(name) || (name === 'url' && /webhook/i.test(section.at(-1) ?? ''));
}
