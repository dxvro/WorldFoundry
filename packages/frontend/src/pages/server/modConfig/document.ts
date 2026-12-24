import type { ModConfigFile, ModConfigText } from '@worldfoundry/backend/contract';
import { checkValue, setField, type ConfigField, type ValueProblem } from '../../../lib/modConfig';

// A value from a field of the form that is not in the text
export interface TypedValue {
  id: string;
  // the sections and the key
  name: string;
  // null: a password or the like, which is not repeated on the screen
  value: string | null;
}

// An open settings file with everything that is not saved yet. The form and the text view work on the same text. What
// is typed into a field of the form reaches the text when the field is left: a large file is not read again with every
// letter, and an invalid value never gets into it.
export interface OpenDocument {
  // as it is stored
  base: ModConfigText;
  text: string;
  // changed in the text view: it can then differ in more than its values
  retyped: boolean;
  // by the id of the field: what it shows when that is not what the text says
  inputs: ReadonlyMap<string, string>;
  // fields whose last value could not be put into the text safely
  refused: ReadonlySet<string>;
  // While the text view is open: what waits in the form, and the text it belongs to. In another text the fields can
  // have moved, so there the form has none of it; the same text brings it back.
  waiting: { text: string; inputs: ReadonlyMap<string, string>; refused: ReadonlySet<string>; values: readonly TypedValue[] } | null;
  // values the form gave up that way before; they are shown until the person says otherwise
  givenUp: readonly TypedValue[];
}

const NO_INPUTS: ReadonlyMap<string, string> = new Map();
const NONE_REFUSED: ReadonlySet<string> = new Set();

export const openDocument = (base: ModConfigText): OpenDocument => ({ base, text: base.text, retyped: false, inputs: NO_INPUTS, refused: NONE_REFUSED, waiting: null, givenUp: [] });

export const isUnsaved = (doc: OpenDocument): boolean => doc.text !== doc.base.text || doc.inputs.size > 0;

// `fields`: those of the current text
export function toTextView(doc: OpenDocument, fields: readonly ConfigField[]): OpenDocument {
  const values = fields.flatMap((field) => {
    const value = doc.inputs.get(field.id);
    return value === undefined ? [] : [{ id: field.id, name: [...field.section, field.key].join(' › '), value: field.secret ? null : value }];
  });
  return { ...doc, waiting: values.length === 0 ? null : { text: doc.text, inputs: doc.inputs, refused: doc.refused, values } };
}

export const toFormView = (doc: OpenDocument): OpenDocument => ({ ...doc, waiting: null, givenUp: givenUpValues(doc) });

// A change in the text view
export function withText(doc: OpenDocument, text: string): OpenDocument {
  const { inputs, refused } = doc.waiting?.text === text ? doc.waiting : { inputs: NO_INPUTS, refused: NONE_REFUSED };
  return { ...doc, text, retyped: text !== doc.base.text && (doc.retyped || text !== doc.text), inputs, refused };
}

export const waitingValues = (doc: OpenDocument): readonly TypedValue[] => (doc.waiting?.text === doc.text ? doc.waiting.values : []);

export function givenUpValues(doc: OpenDocument): readonly TypedValue[] {
  const { waiting, givenUp } = doc;
  if (waiting === null || waiting.text === doc.text) return givenUp;
  return [...givenUp.filter((before) => !waiting.values.some((value) => value.id === before.id)), ...waiting.values];
}

export const withoutGivenUp = (doc: OpenDocument): OpenDocument => ({ ...doc, waiting: doc.waiting?.text === doc.text ? doc.waiting : null, givenUp: [] });

// Another stored content, after saving or when the file changed while nothing was unsaved. The person did not ask for
// the list of given up values to go, so it stays.
export const withStored = (doc: OpenDocument, base: ModConfigText): OpenDocument => ({ ...openDocument(base), givenUp: givenUpValues(doc) });

const isNumber = (field: ConfigField): boolean => field.kind === 'integer' || field.kind === 'decimal';

const without = <T>(set: ReadonlySet<T>, entry: T): ReadonlySet<T> => (set.has(entry) ? new Set([...set].filter((other) => other !== entry)) : set);

function withInput(doc: OpenDocument, id: string, input: string | null): OpenDocument {
  const inputs = new Map(doc.inputs);
  if (input === null) inputs.delete(id);
  else inputs.set(id, input);
  return { ...doc, inputs, refused: without(doc.refused, id) };
}

export function typeValue(doc: OpenDocument, field: ConfigField, typed: string): OpenDocument {
  // a decimal comma is a habit in many countries, but no settings file knows it
  const input = field.kind === 'decimal' ? typed.replace(',', '.') : typed;
  return withInput(doc, field.id, input === field.value ? null : input);
}

// The value a field stands for: "1." is a step on the way to "1.5"
const valueOf = (field: ConfigField, input: string): string => (field.kind === 'decimal' ? input.trim().replace(/(\d)\.$/, '$1') : isNumber(field) ? input.trim() : input);

export const problemOf = (field: ConfigField, input: string): ValueProblem | null => checkValue(field, valueOf(field, input));

// Puts a value into the text. `stored`: the field as it is saved, when it is the only one that differs from the saved
// text, so that taking back the last change leads to exactly that text, also where the file had another spelling.
export function applyValue(doc: OpenDocument, field: ConfigField, value: string, stored?: ConfigField): OpenDocument {
  const next = stored !== undefined && !doc.retyped && stored.value === value ? doc.base.text : setField(doc.base.file.format, doc.text, field.id, value);
  if (next === null) return { ...doc, refused: new Set(doc.refused).add(field.id) };
  return { ...withInput(doc, field.id, null), text: next };
}

// What was typed into a field goes into the text when the field is left or the file is saved
export function settleValue(doc: OpenDocument, field: ConfigField, stored?: ConfigField): OpenDocument {
  const input = doc.inputs.get(field.id);
  if (input === undefined || problemOf(field, input) !== null) return doc;
  // most formats cannot hold spaces at the ends of a value
  for (const value of new Set([valueOf(field, input), input.trim()])) {
    if (value === field.value) return withInput(doc, field.id, null);
    const next = applyValue(doc, field, value, stored);
    if (!next.refused.has(field.id)) return next;
  }
  return { ...doc, refused: new Set(doc.refused).add(field.id) };
}

// Whether two values of a field mean the same, such as 1 and 1.0
export function sameValue(field: ConfigField, a: string, b: string): boolean {
  if (a === b) return true;
  if (field.kind === 'boolean') return a.toLowerCase() === b.toLowerCase();
  return isNumber(field) && a.trim() !== '' && b.trim() !== '' && Number(a) === Number(b);
}

export function isGameSection(gameSections: readonly string[], section: readonly string[]): boolean {
  const name = section.join('.').toLowerCase();
  return gameSections.some((entry) => {
    const pattern = entry.toLowerCase();
    return pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern;
  });
}

export interface FileGroup {
  // null: files that belong to no known mod
  mod: string | null;
  files: ModConfigFile[];
}

// The files by mod in alphabetical order, those without a mod last
export function groupFiles(files: readonly ModConfigFile[], search: string): FileGroup[] {
  const needle = search.trim().toLowerCase();
  const groups = new Map<string | null, ModConfigFile[]>();
  for (const file of files) {
    if (![file.mod, file.name, file.path].some((part) => part?.toLowerCase().includes(needle) === true)) continue;
    const group = groups.get(file.mod);
    if (group === undefined) groups.set(file.mod, [file]);
    else group.push(file);
  }
  return [...groups]
    .map(([mod, list]) => ({ mod, files: list }))
    .sort((a, b) => (a.mod === null ? 1 : b.mod === null ? -1 : a.mod.localeCompare(b.mod, 'en', { sensitivity: 'base' })));
}
