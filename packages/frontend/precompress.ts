import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import type { Plugin } from 'vite';

const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const COMPRESSIBLE_EXTENSIONS: ReadonlySet<string> = new Set(['.js', '.css', '.html', '.svg', '.json', '.webmanifest']);
const MIN_BYTES = 1024;
const BROTLI_QUALITY = 11;
const GZIP_LEVEL = 9;

async function collectFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(full)));
    } else if (entry.isFile() && COMPRESSIBLE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      files.push(full);
    }
  }
  return files;
}

async function compressFile(file: string): Promise<void> {
  const source = await readFile(file);
  if (source.length < MIN_BYTES) return;
  const [br, gz] = await Promise.all([
    brotliAsync(source, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: source.length,
      },
    }),
    gzipAsync(source, { level: GZIP_LEVEL }),
  ]);
  const writes: Promise<void>[] = [];
  if (br.length < source.length) writes.push(writeFile(`${file}.br`, br));
  if (gz.length < source.length) writes.push(writeFile(`${file}.gz`, gz));
  if (writes.length > 0) await Promise.all(writes);
}

// Writes .br and .gz siblings next to compressible build files of at least 1 KB, skipping results that are not smaller.
export async function precompressDir(dir: string): Promise<void> {
  const files = await collectFiles(dir);
  await Promise.all(files.map((file) => compressFile(file)));
}

// Build-only plugin: runs in closeBundle after Vite writes the bundle and copies public/ into outDir.
export function precompress(): Plugin {
  let outDir = '';
  return {
    name: 'worldfoundry-precompress',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    async closeBundle(error?: Error) {
      if (error !== undefined || outDir === '') return;
      await precompressDir(outDir);
    },
  };
}
