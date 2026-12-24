import { FieldList, subsection, type Scan, type Section } from './fields';
import { linesOf } from './lines';
import { looseValue } from './loose';
import type { FieldKind } from './types';

// The .cfg files of Forge up to Minecraft 1.12: categories in braces, a letter for the type before the key

const KINDS = new Map<string, FieldKind>([
  ['B', 'boolean'],
  ['I', 'integer'],
  ['D', 'decimal'],
]);

const unquote = (name: string): string => (/^".*"$/.test(name) && name.length > 1 ? name.slice(1, -1) : name);

// [type, name, position behind the name], or null when the line does not start with a name
function readName(line: string): [string | null, string, number] | null {
  const [lead = '', type] = /^\s*(?:([A-Z]):)?/.exec(line) ?? [];
  const from = lead.length;
  if (line[from] === '"') {
    const close = line.indexOf('"', from + 1);
    return close < 0 ? null : [type ?? null, line.slice(from + 1, close), close + 1];
  }
  const to = line.slice(from).search(/[=<]/);
  const end = to < 0 ? line.length : from + to;
  const name = line.slice(from, end).trim();
  return name === '' ? null : [type ?? null, name, end];
}

export function scanForge(text: string): Scan {
  const list = new FieldList();
  const open: { section: Section; at: number }[] = [];
  let section: Section = [];
  let comments: string[] = [];
  let listStart: number | null = null;
  for (const { start, end } of linesOf(text)) {
    const line = text.slice(start, end);
    const body = line.trim();
    if (listStart !== null) {
      if (body === '>') listStart = null;
      continue;
    }
    if (body.startsWith('#')) {
      comments.push(body.replace(/^#+/, ''));
      continue;
    }
    const above = comments;
    comments = [];
    if (body === '}') {
      const outer = open.pop();
      if (outer === undefined) return { fields: [], textOnly: 0, problem: start };
      section = outer.section;
      continue;
    }
    // "~CONFIG_VERSION: 2"
    const found = body.startsWith('~') ? null : readName(line);
    if (found === null) continue;
    const [type, name, behind] = found;
    const gap = line.slice(behind).search(/\S/);
    const sign = gap < 0 ? undefined : line[behind + gap];
    if (sign === '=') {
      const at = behind + gap + 1;
      const rest = line.slice(at);
      // spaces around a text are part of it for the game, but not around the other values
      const isText = type !== null && !KINDS.has(type);
      const value = isText ? rest : rest.trim();
      const from = value === '' && !isText ? end : start + at + rest.indexOf(value);
      list.add(section, name, above, looseValue(from, value, type === null ? null : (KINDS.get(type) ?? 'text')));
    } else if (sign === '<' && /[<>]$/.test(body)) {
      list.textOnly++;
      if (body.endsWith('<')) listStart = start;
    } else if (body.endsWith('{')) {
      open.push({ section, at: start });
      section = subsection(section, unquote(body.slice(0, -1).trim()));
    }
  }
  const problem = listStart ?? open.at(-1)?.at ?? null;
  return problem === null ? list.scan() : { fields: [], textOnly: 0, problem };
}
