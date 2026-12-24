import type { FieldKind } from './types';

// What a format finds in a text: the place of every value and how to write another one there in the same style
export interface RawField {
  id: string;
  section: string[];
  key: string;
  // the characters that a new value replaces
  start: number;
  end: number;
  value: string;
  kind: FieldKind;
  // the kind only comes from what the value looks like, so a hint in the comments may correct it
  guessed: boolean;
  // the file has no types: another value may look like another kind
  loose: boolean;
  // lines above the value and at its end, without the comment signs
  comments: string[];
  // null: the value cannot be written in this place
  write: (value: string) => string | null;
}

export type FoundValue = Pick<RawField, 'start' | 'end' | 'value' | 'kind' | 'write'> & Partial<Pick<RawField, 'guessed' | 'loose'>>;

export interface Scan {
  fields: RawField[];
  textOnly: number;
  // position of the damage
  problem: number | null;
}

export const NOTHING: Scan = { fields: [], textOnly: 0, problem: null };

// Nobody fills in a form this deep. Without a limit the names of a hostile file add up to more than the memory.
const MAX_DEPTH = 50;
const MAX_NAME_LENGTH = 500;

// A file with more values than this holds data and not settings. A form of it would be of no use, but slow.
export const MAX_FIELDS = 20_000;

// null: too deep for the form
export type Section = readonly string[] | null;

export function subsection(section: Section, name: string): Section {
  if (section === null || section.length >= MAX_DEPTH) return null;
  const length = section.reduce((sum, part) => sum + part.length, name.length);
  return length > MAX_NAME_LENGTH ? null : [...section, name];
}

export class FieldList {
  readonly fields: RawField[] = [];
  textOnly = 0;
  private readonly seen = new Map<string, number>();
  private section: Section = null;
  private prefix = '';

  // Repeated keys are told apart by their order, which no change of a value touches
  add(section: Section, key: string, comments: string[], found: FoundValue): RawField | null {
    if (this.fields.length > MAX_FIELDS || section === null || key.length > MAX_NAME_LENGTH || /[\r\n]/.test(found.value)) {
      this.textOnly++;
      return null;
    }
    if (section !== this.section) {
      this.section = section;
      this.prefix = JSON.stringify(section);
    }
    const path = `${this.prefix}${JSON.stringify(key)}`;
    const count = (this.seen.get(path) ?? 0) + 1;
    this.seen.set(path, count);
    const field: RawField = { guessed: false, loose: false, ...found, id: count === 1 ? path : `${path}#${count}`, section: section as string[], key, comments };
    this.fields.push(field);
    return field;
  }

  scan(): Scan {
    if (this.fields.length > MAX_FIELDS) return { fields: [], textOnly: this.textOnly + this.fields.length, problem: null };
    return { fields: this.fields, textOnly: this.textOnly, problem: null };
  }
}

interface Level {
  section: Section;
  isList: boolean;
  items: number;
  // values without a key, and tables inside a list
  hasPlain: boolean;
  hasTables: boolean;
}

// Nested maps and lists: maps are sections, also the ones in lists; a list of plain values counts as one value that
// only the text view can change
export class Tree {
  readonly list = new FieldList();
  private readonly levels: Level[] = [];

  // `key` is null for the elements of a list and for the outermost level
  enter(key: string | null, isList: boolean): void {
    const parent = this.levels.at(-1);
    let section: Section = [];
    if (parent !== undefined) section = subsection(parent.section, key ?? `#${++parent.items}`);
    this.levels.push({ section, isList, items: 0, hasPlain: false, hasTables: false });
  }

  leave(): void {
    const level = this.levels.pop();
    if (level === undefined) return;
    const parent = this.levels.at(-1);
    const isPlain = level.hasPlain || (level.isList && !level.hasTables);
    if (parent?.isList === true) {
      parent.hasTables ||= !level.isList || level.hasTables;
      parent.hasPlain ||= isPlain;
    } else if (isPlain) this.list.textOnly++;
  }

  // null as value: something that only the text view can change
  value(key: string | null, comments: string[], found: FoundValue | null): RawField | null {
    const level = this.levels.at(-1);
    if (level !== undefined && key === null) {
      level.items++;
      level.hasPlain = true;
    } else if (found === null || key === null) this.list.textOnly++;
    else return this.list.add(level === undefined ? [] : level.section, key, comments, found);
    return null;
  }
}
