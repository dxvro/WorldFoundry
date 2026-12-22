import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf8');

type Rgb = readonly [number, number, number];

// OKLCH as written in CSS, to sRGB from 0 to 255
function fromOklch(l: number, c: number, h: number): Rgb {
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const L = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const M = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const S = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const gamma = (v: number): number => 255 * Math.min(1, Math.max(0, v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
  return [gamma(4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S), gamma(-1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S), gamma(-0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S)];
}

function fromHsl(h: number, s: number, l: number): Rgb {
  const f = (n: number): number => {
    const k = (n + h / 30) % 12;
    return 255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
  };
  return [f(0), f(8), f(4)];
}

const part = (text: string, whole = 1): number => (text.endsWith('%') ? (Number.parseFloat(text) / 100) * whole : Number.parseFloat(text));

// Every colour a text writes down, with the text it was written as
function colours(text: string): Array<{ text: string; rgb: Rgb }> {
  const found: Array<{ text: string; rgb: Rgb }> = [];
  for (const [whole, hex = ''] of text.matchAll(/(?<![\w&/])#([0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b/gi)) {
    const full = hex.length < 6 ? [...hex].map((digit) => digit + digit).join('') : hex;
    found.push({ text: whole, rgb: [0, 2, 4].map((at) => Number.parseInt(full.slice(at, at + 2), 16)) as unknown as Rgb });
  }
  for (const [whole, kind = '', body = ''] of text.matchAll(/\b(rgb|hsl|oklch)a?\(([^()]*)\)/gi)) {
    const [a = '', b = '', c = ''] = body.trim().split(/[\s,/]+/);
    // a colour made of variables has no value of its own here
    if ([a, b, c].some((value) => Number.isNaN(Number.parseFloat(value)))) throw new Error(`not readable: ${whole}`);
    const name = kind.toLowerCase();
    found.push({ text: whole, rgb: name === 'rgb' ? [part(a, 255), part(b, 255), part(c, 255)] : name === 'hsl' ? fromHsl(part(a), part(b), part(c)) : fromOklch(part(a), part(b, 0.4), part(c)) });
  }
  return found;
}

// Green to teal on the colour wheel, with more than the rounding of a neutral grey
function isGreen([r, g, b]: Rgb): boolean {
  const max = Math.max(r, g, b);
  const spread = max - Math.min(r, g, b);
  if (spread < 3) return false;
  const sector = max === r ? (g - b) / spread : max === g ? 2 + (b - r) / spread : 4 + (r - g) / spread;
  const hue = (sector * 60 + 360) % 360;
  return hue >= 62 && hue <= 200;
}
const greens = (text: string): string[] => [
  ...colours(text)
    .filter(({ rgb }) => isGreen(rgb))
    .map((colour) => colour.text),
  // names of CSS and of Tailwind's palette
  ...[...text.matchAll(/(?:(?<=: ?|, ?|"|')|-)(?:\w*green|teal|emerald|lime|cyan|aqua\w*|turquoise|olive)(?=[-;,"') ])/gi)].map((match) => match[0]),
];

const sources = readdirSync(path.join(ROOT, 'src'), { recursive: true, encoding: 'utf8' }).filter((file) => /\.(tsx?|css)$/.test(file) && !file.includes('.test.') && !file.includes('locales'));

describe('the palette', () => {
  it('knows green when it sees it, also as a tint of a grey', () => {
    for (const text of ['#86c232', '#e6ebe6', '#5fb8b0', 'rgb(246 249 246 / 0.7)', 'oklch(0.32 0.07 145)', 'oklch(0.86 0.13 190)', 'hsl(120 40% 40%)', 'color: seagreen;', 'color: Teal;', 'bg-emerald-500 ']) expect(greens(text), text).toHaveLength(1);
    for (const text of ['#1d1d1f', '#f5f5f7', '#ffb648', '#d70015', '#b0c6ea', 'rgb(255 255 255 / 0.3)', '#fff']) expect(greens(text), text).toEqual([]);
  });

  // the one green there is: the light of a running server, by the names of its two tokens (test/lights.test.tsx)
  const RUN_LIGHT = /--wf-run(?:-glow)?: [^;]+;/g;

  it('knows the light of a running server by its tokens, and it is green', () => {
    const tokens = [...read('src/styles.css').matchAll(RUN_LIGHT)].map(([text]) => text);
    // both tokens in both themes
    expect(tokens).toHaveLength(4);
    for (const token of tokens) expect(greens(token), token).toHaveLength(1);
    expect(greens('--wf-running: #30d158;'.replace(RUN_LIGHT, ''))).toHaveLength(1);
  });

  it.each(['index.html', 'public/favicon.svg', 'public/chevron-down.svg', ...sources.map((file) => path.join('src', file))])('has no green and no teal in %s', (file) => {
    const text = read(file);
    expect(greens(file === path.join('src', 'styles.css') ? text.replace(RUN_LIGHT, '') : text)).toEqual([]);
  });

  it('reads the colours it is meant to check', () => {
    expect(colours(read('src/styles.css')).length).toBeGreaterThan(60);
    expect(colours(read('public/favicon.svg')).length).toBeGreaterThan(3);
    expect(sources).toEqual(expect.arrayContaining([path.join('games', 'GameTile.tsx'), path.join('games', 'look.ts')]));
  });
});
