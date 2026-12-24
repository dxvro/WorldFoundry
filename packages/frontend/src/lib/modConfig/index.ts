import { type Dialect, describe, isSecret } from './comments';
import { NOTHING, type RawField, type Scan } from './fields';
import { scanForge } from './forge';
import { isBepInEx, scanIni } from './ini';
import { scanJson } from './json';
import { lineNumber } from './lines';
import { scanLua } from './lua';
import { scanProperties } from './properties';
import { scanToml } from './toml';
import type { ConfigField, ModConfigFormat, ParsedConfig, ValueProblem } from './types';
import { hasLineBreak, isBoolean, isDecimal, isInteger } from './values';
import { scanYaml } from './yaml';

export type { ConfigField, FieldKind, ModConfigFormat, ParsedConfig, ValueProblem } from './types';

// Settings files of mods as forms. A change replaces only the characters of one value: comments, order, quotes and
// line endings stay as they are.

const SCANNERS: Record<ModConfigFormat, (text: string) => Scan> = {
  ini: scanIni,
  toml: scanToml,
  json: scanJson,
  yaml: scanYaml,
  properties: scanProperties,
  forge: scanForge,
  lua: scanLua,
  text: () => NOTHING,
};

// The texts read last. A change reads the text before and after it, and the page then reads the new one again.
const KEPT = 3;
let recent: { format: ModConfigFormat; text: string; scan: Scan }[] = [];

function scan(format: ModConfigFormat, text: string): Scan {
  const known = recent.find((entry) => entry.format === format && entry.text === text);
  if (known !== undefined) {
    recent = [known, ...recent.filter((entry) => entry !== known)];
    return known.scan;
  }
  let result: Scan;
  try {
    result = SCANNERS[format](text);
  } catch {
    // nested so deep that a reader gave up
    result = { ...NOTHING, problem: 0 };
  }
  recent = [{ format, text, scan: result }, ...recent].slice(0, KEPT);
  return result;
}

function dialectOf(format: ModConfigFormat, text: string): Dialect {
  if (format === 'ini') return isBepInEx(text) ? 'bepinex' : 'plain';
  return format === 'forge' || format === 'lua' || format === 'toml' ? format : 'plain';
}

export function parseConfig(format: ModConfigFormat, text: string): ParsedConfig {
  const { fields, textOnly, problem } = scan(format, text);
  if (problem !== null) return { fields: [], textOnly: 0, problem: { line: lineNumber(text, problem) } };
  const dialect = dialectOf(format, text);
  return {
    fields: fields.map((raw): ConfigField => {
      const meta = describe(raw, dialect);
      return { id: raw.id, section: [...raw.section], key: raw.key, value: raw.value, secret: isSecret(raw, meta), ...meta };
    }),
    textOnly,
    problem: null,
  };
}

const isEqual = (a: string, b: string): boolean => a === b || (isBoolean(a) && a.toLowerCase() === b.toLowerCase());

function isOnlyChange(before: Scan, after: Scan, target: number, value: string): boolean {
  return (
    after.problem === null &&
    after.textOnly === before.textOnly &&
    after.fields.length === before.fields.length &&
    after.fields.every((field, index) => {
      const old = before.fields[index];
      if (old === undefined || field.id !== old.id) return false;
      return index === target ? isEqual(field.value, value) : field.value === old.value && field.kind === old.kind;
    })
  );
}

// null: not possible safely. Whether the value makes sense for the field is up to checkValue.
export function setField(format: ModConfigFormat, text: string, id: string, value: string): string | null {
  const before = scan(format, text);
  const target = before.fields.findIndex((field) => field.id === id);
  const field = before.fields[target];
  if (field === undefined || hasLineBreak(value)) return null;
  if (field.value === value) return text;
  const { kind } = describe(field, dialectOf(format, text));
  const candidates = [value];
  if (kind === 'decimal') {
    // A 2 instead of 1.5 would turn the field into one for whole numbers, for the game or for the next change. So where
    // nothing else says that it takes fractions, it becomes 2.0. YAML 1.1 knows 1e5 only as 1.0e+5.
    if (isInteger(value)) candidates.push(`${value}.0`);
    const [, digits = '', fraction = '.0', sign = '+', exponent] = /^(-?\d+)(\.\d+)?[eE]([+-])?(\d+)$/.exec(value) ?? [];
    if (exponent !== undefined) candidates.push(`${digits}${fraction}e${sign}${exponent}`);
  }
  for (const candidate of candidates) {
    const raw = field.write(candidate);
    if (raw === null) continue;
    const changed = `${text.slice(0, field.start)}${raw}${text.slice(field.end)}`;
    const after = scan(format, changed);
    if (!isOnlyChange(before, after, target, candidate)) continue;
    const now = after.fields[target] as RawField;
    const isStillDecimal = kind === 'decimal' && describe(now, dialectOf(format, changed)).kind === 'decimal';
    if (isStillDecimal || (field.loose ? !(kind === 'decimal' && isInteger(candidate)) : now.kind === field.kind)) return changed;
  }
  return null;
}

export function checkValue(field: ConfigField, value: string): ValueProblem | null {
  if (hasLineBreak(value)) return 'line';
  const { kind, min, max, options } = field;
  switch (kind) {
    case 'text':
      return null;
    case 'boolean':
      return value === 'true' || value === 'false' ? null : 'choice';
    case 'choice':
      // the games compare such words without upper and lower case
      return options === undefined || options.some((option) => option.toLowerCase() === value.toLowerCase()) ? null : 'choice';
    case 'integer':
    case 'decimal': {
      if (!(kind === 'integer' ? isInteger(value) : isDecimal(value))) return kind;
      const number = Number(value);
      return (min !== undefined && number < min) || (max !== undefined && number > max) ? 'range' : null;
    }
  }
}
