import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'styles.css'), 'utf8');

// the text between the braces of the first rule with this start
function block(start: string): string {
  const from = css.indexOf(start);
  expect(from, start).toBeGreaterThan(-1);
  return css.slice(from + start.length, css.indexOf('\n  }', from));
}
const names = (text: string): string[] => [...text.matchAll(/(--color-[\w-]+):/g)].map((match) => match[1] as string);

describe('the dark ground of console and logs', () => {
  it('sets every colour that depends on the theme, so none of the light theme reaches it', () => {
    const themed = [...css.matchAll(/^ {2}(--color-[\w-]+): var\(--(?:wf|glass)-/gm)].map((match) => match[1] as string);
    const light = css.slice(css.indexOf(":root[data-theme='light'] {"));
    const all = new Set([...themed, ...names(light.slice(0, light.indexOf('\n}')))]);
    expect(all.size).toBeGreaterThan(10);
    const own = names(block('  .log-ground {'));
    expect([...all].filter((name) => !own.includes(name))).toEqual([]);
  });
});
