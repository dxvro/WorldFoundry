import type { FoundValue } from './fields';
import type { FieldKind } from './types';
import { inCaseOf, isBoolean, isDecimal, isInteger } from './values';

// Values of files without types: the kind is what the value looks like

export function guessKind(value: string): FieldKind {
  if (isBoolean(value)) return 'boolean';
  if (isInteger(value)) return 'integer';
  return isDecimal(value) ? 'decimal' : 'text';
}

// `raw` is the text of the value. Another boolean keeps its spelling, everything else is written as it is.
export function looseValue(start: number, raw: string, kind: FieldKind | null = null): FoundValue {
  const wasBoolean = isBoolean(raw);
  return {
    start,
    end: start + raw.length,
    value: wasBoolean ? raw.toLowerCase() : raw,
    kind: kind ?? guessKind(raw),
    guessed: kind === null,
    loose: true,
    write: (value) => (wasBoolean && (value === 'true' || value === 'false') ? inCaseOf(value, raw) : value),
  };
}
