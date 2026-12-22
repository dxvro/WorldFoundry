import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const css = readFileSync(path.join(SRC, 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.tsx') && !file.includes('.test.'))
  .map((file) => ({ file, text: readFileSync(path.join(SRC, file), 'utf8') }));

// the top-level blocks of the stylesheet: `@layer base`, `.tab`, `@media (…)` and so on, each with its body
function topLevel(): Array<{ head: string; body: string }> {
  const found: Array<{ head: string; body: string }> = [];
  let depth = 0;
  let from = 0;
  let open = 0;
  for (let at = 0; at < css.length; at++) {
    if (css[at] === ';' && depth === 0) from = at + 1;
    if (css[at] === '{' && depth++ === 0) open = at;
    if (css[at] === '}' && --depth === 0) {
      found.push({ head: css.slice(from, open).trim(), body: css.slice(open + 1, at) });
      from = at + 1;
    }
  }
  return found;
}

const classes = new Set([...css.matchAll(/\.([a-z][\w-]*)/g)].map((match) => match[1] as string));

describe('the stylesheet and the components', () => {
  it('defines every class of its own families that a component uses', () => {
    const family = /(?<![\w./-])(?:btn|chip|glass|tint|tabs?|tab-|nav-link|seg|well|led|step|icon-btn|link-btn|server-card|save-bar|share|range|menu-pop|menu-danger|scroll-fade|log-ground)(?:-[a-z]+)*(?![\w/.:=(-])/g;
    const missing = sources.flatMap(({ file, text }) =>
      [...text.matchAll(/(?:className|className:|box:|cx\()[^\n]*/g)].flatMap(([line]) =>
        [...line.matchAll(/'([^'\n]*)'|"([^"\n]*)"/g)]
          .flatMap((match) => [...(match[1] ?? match[2] ?? '').matchAll(family)].map(([name]) => name))
          .filter((name) => name.includes('-') && !classes.has(name))
          .map((name) => `${file}: ${name}`),
      ),
    );
    expect(missing).toEqual([]);
  });

  it('uses every class it defines', () => {
    const all = sources.map(({ text }) => text).join('\n');
    // utilities of Tailwind that a rule only refers to
    const utilities = ['bg-accent', 'bg-faint'];
    expect([...classes].filter((name) => !utilities.includes(name) && !new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(all))).toEqual([]);
  });

  it('defines every variable it reads', () => {
    const defined = new Set([...css.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1] as string));
    const read = [css, ...sources.map(({ text }) => text)].flatMap((text) => [...text.matchAll(/(?:var\(|-\()(--(?:wf|glass|color|radius|ease|backdrop)[\w-]*)\)/g)].map((match) => match[1] as string));
    expect(read.length).toBeGreaterThan(100);
    expect([...new Set(read)].filter((name) => !defined.has(name))).toEqual([]);
  });

  // a rule outside the layers beats the focus ring and the red border of a wrong value, however specific those are
  it('keeps the rules of fields and buttons inside the layers', () => {
    const outside = topLevel().filter(({ head }) => !head.startsWith('@layer') && !head.includes('forced-colors'));
    expect(outside.length).toBeGreaterThan(10);
    expect(outside.filter(({ head, body }) => /\.(?:input|btn)\b/.test(head.startsWith('@') ? body : head)).map(({ head }) => head)).toEqual([]);
  });

  // the pill of a pressed button is light glass: words made for the filled primary button vanish on it
  it('gives a pressed button the words of the pill, and none is a primary button at the same time', () => {
    const at = css.indexOf(".btn[aria-pressed='true'],");
    expect(css.slice(at, css.indexOf('}', at))).toContain('color: var(--color-ink)');
    const tags = sources.flatMap(({ file, text }) => [...text.matchAll(/<(?:Button|button)\b(?:=>|[^>])*>/g)].map(([tag]) => ({ file, tag })));
    const pressed = tags.filter(({ tag }) => /aria-(?:pressed|selected)=/.test(tag));
    expect(pressed.length).toBeGreaterThan(8);
    expect(pressed.filter(({ tag }) => /primary|danger/.test(tag)).map(({ file }) => file)).toEqual([]);
  });

  // aria-current also takes 'true', 'step' and so on: each value in use needs a rule that shows it
  it('shows the current entry for every value of aria-current that a component sets', () => {
    const rules = [...css.matchAll(/\.(tab|nav-link|step)\[aria-current(?:='(\w+)')?\]/g)].map((match) => ({ name: match[1], value: match[2] }));
    const used = sources.flatMap(({ file, text }) =>
      [...text.matchAll(/<\w+\b(?:=>|[^>])*>/g)].flatMap(([tag]) => {
        const value = /aria-current=\{[^}]*\? '(\w+)'/.exec(tag)?.[1];
        const name = /className="(tab|nav-link|step)\b/.exec(tag)?.[1];
        return value === undefined || name === undefined ? [] : [{ file, name, value }];
      }),
    );
    expect(used).toEqual(expect.arrayContaining([expect.objectContaining({ file: path.join('pages', 'server', 'LogFiles.tsx'), value: 'true' })]));
    expect(used.filter(({ name, value }) => !rules.some((rule) => rule.name === name && (rule.value === undefined || rule.value === value)))).toEqual([]);
  });
});
