import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const INDEX_HTML = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'index.html');

describe('index.html', () => {
  it('declares the language of the interface', () => {
    const page = new DOMParser().parseFromString(readFileSync(INDEX_HTML, 'utf8'), 'text/html');
    expect(page.documentElement.lang).toBe('en');
  });
});
