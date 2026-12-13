import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { precompress, precompressDir } from '../../precompress';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wf-precompress-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

describe('precompress Vite plugin', () => {
  it('runs only for build', () => {
    expect(precompress().apply).toBe('build');
  });

  it('writes .br and .gz for compressible files >= 1 KB and skips small, unsupported and incompressible ones', async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, 'assets'), { recursive: true });
    await mkdir(path.join(dir, 'public-sub'), { recursive: true });

    const files: Record<string, string> = {
      'index.html': `<!doctype html><html><body>${'worldfoundry '.repeat(120)}</body></html>`,
      'assets/app.js': `export const x = ${JSON.stringify('repeatable-js-'.repeat(120))};\n`,
      'assets/app.css': `body { color: #fff; }\n`.repeat(100),
      'public-sub/logo.svg': `<svg xmlns="http://www.w3.org/2000/svg">${'<rect width="1" height="1"/>'.repeat(60)}</svg>`,
      'public-sub/manifest.json': JSON.stringify({ entries: Array.from({ length: 200 }, (_, i) => `item-${i}`) }),
    };
    for (const [rel, content] of Object.entries(files)) {
      await writeFile(path.join(dir, rel), content, 'utf8');
    }

    // smaller than 1 KB
    const tiny = path.join(dir, 'assets', 'tiny.js');
    await writeFile(tiny, 'x'.repeat(1023), 'utf8');
    // unsupported extensions >= 1 KB
    const png = path.join(dir, 'assets', 'pic.png');
    const font = path.join(dir, 'assets', 'font.woff2');
    await writeFile(png, Buffer.alloc(2048, 0x41));
    await writeFile(font, Buffer.alloc(2048, 0x42));
    // incompressible .js >= 1 KB (compressed outputs are larger and must be skipped)
    const randomJs = path.join(dir, 'assets', 'random.js');
    await writeFile(randomJs, randomBytes(2048));

    await precompressDir(dir);

    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      const rawLength = Buffer.byteLength(content, 'utf8');
      const br = await readFile(`${full}.br`);
      const gz = await readFile(`${full}.gz`);
      expect(br.length, `${rel}.br`).toBeLessThan(rawLength);
      expect(gz.length, `${rel}.gz`).toBeLessThan(rawLength);
      expect(brotliDecompressSync(br).toString('utf8'), `${rel}.br`).toBe(content);
      expect(gunzipSync(gz).toString('utf8'), `${rel}.gz`).toBe(content);
    }

    for (const skipped of [tiny, png, font, randomJs]) {
      expect(existsSync(`${skipped}.br`), `${skipped}.br`).toBe(false);
      expect(existsSync(`${skipped}.gz`), `${skipped}.gz`).toBe(false);
    }
  });
});
