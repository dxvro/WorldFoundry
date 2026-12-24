import { FieldList, subsection, type Scan, type Section } from './fields';
import { linesOf } from './lines';
import { looseValue } from './loose';

// BepInEx, Unreal and other ini files. An unknown line is left alone, so nothing here counts as damaged.
// Quotes around a text of BepInEx belong to it. Its escapes (\n, \\, \") are shown the way they stand in the file: which
// of them the game undoes depends on the text, a path like C:\mods stays as it is.

export const isBepInEx = (text: string): boolean => /^#+ Setting type:/m.test(text) || text.includes('Settings file was created by plugin');

export function scanIni(text: string): Scan {
  const list = new FieldList();
  const hasLiteralQuotes = isBepInEx(text);
  let section: Section = [];
  let comments: string[] = [];
  for (const { start, end } of linesOf(text)) {
    const line = text.slice(start, end);
    const body = line.trim();
    if (body === '') comments = [];
    else if (/^(?:[#;]|\/\/)/.test(body)) comments.push(body.replace(/^(?:[#;]+|\/\/)/, ''));
    else {
      const close = body.startsWith('[') ? body.lastIndexOf(']') : -1;
      const at = line.indexOf('=');
      if (close > 0 && /^\s*(?:[#;]|$)/.test(body.slice(close + 1))) section = subsection([], body.slice(1, close).trim());
      else if (at >= 0 && line.slice(0, at).trim() !== '') {
        const value = line.slice(at + 1).trim();
        const from = value === '' ? end : start + at + 1 + line.slice(at + 1).indexOf(value);
        const isQuoted = !hasLiteralQuotes && value.length > 1 && value.indexOf('"') === 0 && value.indexOf('"', 1) === value.length - 1;
        list.add(section, line.slice(0, at).trim(), comments, isQuoted ? looseValue(from + 1, value.slice(1, -1), 'text') : looseValue(from, value));
      }
      comments = [];
    }
  }
  return list.scan();
}
