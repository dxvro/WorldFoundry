import { type Alias, isMap, isScalar, isSeq, type Node, type Pair, parseAllDocuments, type Scalar } from 'yaml';
import { type FoundValue, NOTHING, type Scan, Tree } from './fields';
import { linesOf } from './lines';
import type { FieldKind } from './types';
import { doubleQuoted, inCaseOf, isInteger } from './values';

// Most plugins read YAML 1.1, some 1.2. In 1.1 also yes, no, on and off are booleans and 12:30 is a number. So a plain
// value gets a kind of its own only when both read it the same way, and yes/no and on/off stay words of their pair.
type PlainKind = Exclude<FieldKind, 'choice'> | 'other';

const PAIRS = new Map([
  ['true', 'false'],
  ['yes', 'no'],
  ['on', 'off'],
]);
const BOOLEAN = /^(?:true|True|TRUE|false|False|FALSE|yes|Yes|YES|no|No|NO|on|On|ON|off|Off|OFF)$/;
const DECIMAL = /^-?(?:0|[1-9]\d*)\.\d+(?:[eE][+-]\d+)?$/;
// null, dates, times, octal numbers and the like
const OTHER =
  /^(?:~|null|Null|NULL||=|<<|[-+]?(?:0[xX][\da-fA-F_]+|0[oObB][\d_]+|\d[\d_]*(?:\.[\d_]*)?(?:[eE][-+]?\d+)?|\.\d[\d_]*(?:[eE][-+]?\d+)?|\d[\d_]*(?::[0-5]?\d)+(?:\.[\d_]*)?|\.(?:inf|Inf|INF))|\.(?:nan|NaN|NAN)|\d{4}-\d\d?-\d\d?(?:[Tt\s].*)?)$/;

function plainKind(source: string): PlainKind {
  if (BOOLEAN.test(source)) return 'boolean';
  if (isInteger(source)) return 'integer';
  if (DECIMAL.test(source)) return 'decimal';
  return OTHER.test(source) ? 'other' : 'text';
}

// Whether a text can stand without quotes
const isPlain = (value: string, isFlow: boolean): boolean =>
  plainKind(value) === 'text' &&
  !/^[,[\]{}#&*!|>'"%@`\s]|^[-?:](?:[\s,[\]{}]|$)|:(?:\s|$)|\s#|\s$|[^\x20-\x7e\u00a0-\u2027\u202a-\ud7ff\ue000-\ufefe\uff00-\ufffd\u{10000}-\u{10ffff}]/u.test(value) &&
  !(isFlow && /[,[\]{}]/.test(value));

// A text in single quotes has no escapes; what does not fit into one gets double quotes
const singleQuoted = (value: string): string => (/[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028\u2029\uFEFF]/.test(value) ? doubleQuoted(value) : `'${value.replaceAll("'", "''")}'`);

function writeBooleanLike(source: string): (value: string) => string | null {
  const word = source.toLowerCase();
  const [yes, no] = [...PAIRS].find((pair) => pair.includes(word)) ?? ['true', 'false'];
  return (value) => (value === 'true' ? inCaseOf(yes, source) : value === 'false' ? inCaseOf(no, source) : null);
}

const writeNumber = (value: string): string | null => (isInteger(value) || DECIMAL.test(value) ? value : null);

function readScalar(text: string, node: Scalar, isFlow: boolean): FoundValue | null {
  const [start, end] = node.range ?? [0, 0];
  const raw = text.slice(start, end);
  if (node.anchor !== undefined || node.tag !== undefined || raw.includes('\n')) return null;
  const place = { start, end };
  if (node.type === 'QUOTE_SINGLE' || node.type === 'QUOTE_DOUBLE') {
    return { ...place, value: String(node.value), kind: 'text', write: node.type === 'QUOTE_SINGLE' ? singleQuoted : doubleQuoted };
  }
  if (node.type !== 'PLAIN') return null;
  const kind = plainKind(raw);
  switch (kind) {
    case 'other':
      return null;
    case 'boolean':
      return { ...place, value: String(['true', 'yes', 'on'].includes(raw.toLowerCase())), kind, write: writeBooleanLike(raw) };
    case 'integer':
    case 'decimal':
      return { ...place, value: raw, kind, guessed: true, write: writeNumber };
    case 'text':
      return { ...place, value: raw, kind, write: (value) => (isPlain(value, isFlow) ? value : singleQuoted(value)) };
  }
}

// The comment lines directly above a position that starts its line, and the comment behind another position
function commentReader(text: string): (key: number, end: number) => string[] {
  const lines = linesOf(text);
  let index = 0;
  let last = -1;
  return (key, end) => {
    while ((lines[index + 1]?.start ?? Infinity) <= key) index++;
    if (index === last) return [];
    last = index;
    const result: string[] = [];
    if (/^[\uFEFF\s-]*$/.test(text.slice(lines[index]?.start, key))) {
      for (let above = index - 1; above >= 0; above--) {
        const line = text.slice(lines[above]?.start, lines[above]?.end).trim();
        if (!line.startsWith('#')) break;
        result.push(line.replace(/^#+/, ''));
      }
      result.reverse();
    }
    const lineEnd = lines[index]?.end ?? end;
    const behind = end < lineEnd ? /^[ \t]+#+(.*)/.exec(text.slice(end, lineEnd))?.[1] : undefined;
    return behind === undefined ? result : [...result, behind];
  };
}

// The package takes about ten times as long as the readers of the other formats, and longer still for some signs in large
// numbers. The cost is an estimate of that: at this limit, 10,000 lines with a value, reading takes 0.2 to 0.3 seconds.
const MAX_COST = 40_000;
const LINE_COST = 4;
const SIGN_COST = 2;
const COMMENT_COST = 1;
const SIGNS = new Set(',[]{}"\'&*!?');

function isTooLarge(text: string): boolean {
  if (text.length * LINE_COST < MAX_COST) return false;
  let cost = 0;
  for (const { start, end } of linesOf(text)) {
    let at = start;
    while (at < end && (text[at] === ' ' || text[at] === '\t')) at++;
    if (at === end || text[at] === '#') cost += COMMENT_COST;
    else {
      cost += LINE_COST;
      for (; at < end; at++) if (SIGNS.has(text.charAt(at)) || (text[at] === '-' && text[at + 1] === ' ')) cost += SIGN_COST;
    }
    if (cost > MAX_COST) return true;
  }
  return false;
}

type Content = Node | Alias | null | undefined;

export function scanYaml(text: string): Scan {
  if (isTooLarge(text)) return { ...NOTHING, textOnly: 1 };
  const documents = parseAllDocuments(text, { uniqueKeys: false, prettyErrors: false });
  if (!Array.isArray(documents)) return NOTHING;
  const errors = documents.flatMap((document) => document.errors);
  if (errors.length > 0) return { ...NOTHING, problem: Math.min(...errors.slice(0, 100).map((error) => error.pos[0])) };
  if (documents.length !== 1) return NOTHING;

  const tree = new Tree();
  const commentsOf = commentReader(text);
  const visit = (key: string | null, node: Content, keyStart: number, isFlow: boolean): void => {
    if ((isMap(node) || isSeq(node)) && node.anchor === undefined && node.tag === undefined) {
      const isInFlow = isFlow || node.flow === true;
      tree.enter(key, isSeq(node));
      for (const item of node.items as (Content | Pair<Content, Content>)[]) {
        if (isSeq(node)) visit(null, item as Content, 0, isInFlow);
        else visitPair(item as Pair<Content, Content>, isInFlow);
      }
      tree.leave();
    } else {
      const found = isScalar(node) ? readScalar(text, node, isFlow) : null;
      tree.value(key, found === null || key === null ? [] : commentsOf(keyStart, found.end), found);
    }
  };
  const visitPair = ({ key, value }: Pair<Content, Content>, isFlow: boolean): void => {
    // a key that is a list, a map or an alias has no name for the form
    if (!isScalar(key) || key.anchor !== undefined || key.tag !== undefined) tree.list.textOnly++;
    else visit(key.type === 'PLAIN' ? (key.source ?? '') : String(key.value), value, key.range?.[0] ?? 0, isFlow);
  };
  const root = documents[0]?.contents;
  if (root != null) visit(null, root, 0, false);
  return tree.list.scan();
}
