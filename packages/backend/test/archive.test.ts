import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { entrySegments, resolveEntry, symlinkTargetInside } from '../src/archive/safe-path.js';
import { ExtractionGuard, extractTarGz, writeTarGz, type TarSource } from '../src/archive/tar.js';
import { zipDirectory } from '../src/archive/zip-read.js';
import { extractZip, readDirectory } from '../src/archive/zip.js';
import { writeZip } from '../src/archive/zip-writer.js';
import { collectSources, snapshotSmallFiles } from '../src/backups/world.js';
import { AppError } from '../src/http/errors.js';
import { stageArchive } from '../src/worldio/staging.js';
import { buildTarGz, buildZip, paxRecord, type TarEntry } from './archive-builders.js';
import { scratchDir } from './server-env.js';

let dir: string;
beforeEach(async () => {
  dir = await scratchDir('archive-');
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const limits = { maxBytes: 50 * 1024 * 1024, maxEntries: 1000 };
const out = (name = 'out'): string => path.join(dir, name);
const put = async (name: string, data: Buffer): Promise<string> => {
  const file = path.join(dir, name);
  await writeFile(file, data);
  return file;
};

async function rejects(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code });
}

describe('entry names', () => {
  it('accepts plain relative names and normalizes separators', () => {
    expect(entrySegments('a/b/c.txt')).toEqual(['a', 'b', 'c.txt']);
    expect(entrySegments('./a//b\\c.txt')).toEqual(['a', 'b', 'c.txt']);
    expect(entrySegments('World Äöü/region/r.0.0.mca')).toEqual(['World Äöü', 'region', 'r.0.0.mca']);
  });

  it.each(['../evil', 'a/../../evil', '/etc/passwd', '\\windows\\x', 'C:\\x', 'c:/x', 'a/..', '', 'a\0b'])('rejects %j', (name) => {
    expect(() => entrySegments(name)).toThrowError(expect.objectContaining({ code: 'ARCHIVE_UNSAFE' }) as Error);
  });

  it('rejects names Windows cannot store only on Windows', () => {
    for (const name of ['a/con.txt', 'a/b:stream', 'a/x?', 'a/trailing.', 'a/trailing ']) {
      expect(() => entrySegments(name, 'win32')).toThrowError(expect.objectContaining({ code: 'ARCHIVE_UNSAFE' }) as Error);
      expect(() => entrySegments(name, 'linux')).not.toThrow();
    }
  });

  it('resolves inside the root and refuses everything that leaves it', () => {
    expect(resolveEntry(dir, 'a/b').target).toBe(path.join(dir, 'a', 'b'));
    expect(() => resolveEntry(dir, '../x')).toThrow();
  });

  it('accepts only symlink targets that stay below the root', () => {
    expect(symlinkTargetInside(['a', 'link'], 'target')).toBe(true);
    expect(symlinkTargetInside(['a', 'link'], '../b/c')).toBe(true);
    expect(symlinkTargetInside(['a', 'link'], '../../outside')).toBe(false);
    expect(symlinkTargetInside(['link'], '../x')).toBe(false);
    expect(symlinkTargetInside(['a', 'link'], '/etc/passwd')).toBe(false);
    expect(symlinkTargetInside(['a', 'link'], 'C:\\x')).toBe(false);
    // "b/../.." would escape if b were itself a link
    expect(symlinkTargetInside(['a', 'link'], 'b/../../x')).toBe(false);
    expect(symlinkTargetInside(['a', 'b', 'link'], 'c/../d')).toBe(false);
  });
});

describe('tar.gz round trip with the real writer', () => {
  async function pack(sources: TarSource[]): Promise<string> {
    const archive = path.join(dir, 'a.tar.gz');
    await writeTarGz(archive, sources);
    return archive;
  }

  it('keeps names, empty folders, unicode, long paths and large files', async () => {
    const big = Buffer.alloc(700_000, 7);
    await writeFile(path.join(dir, 'big.bin'), big);
    await writeFile(path.join(dir, 'small.txt'), 'Grüße');
    const longName = `${'folder/'.repeat(30)}file-with-long-name.txt`;
    const archive = await pack([
      { kind: 'dir', name: 'world', mtimeMs: 0, mode: 0o755 },
      { kind: 'dir', name: 'world/empty', mtimeMs: 0, mode: 0o755 },
      { kind: 'file', name: 'world/big.bin', file: path.join(dir, 'big.bin'), size: big.length, mtimeMs: 0, mode: 0o644 },
      { kind: 'file', name: 'World Äöü/little.txt', file: path.join(dir, 'small.txt'), size: Buffer.byteLength('Grüße'), mtimeMs: 0, mode: 0o644 },
      { kind: 'bytes', name: longName, data: Buffer.from('lang'), mtimeMs: 0, mode: 0o644 },
      { kind: 'bytes', name: 'empty.txt', data: Buffer.alloc(0), mtimeMs: 0, mode: 0o644 },
    ]);
    const report = await extractTarGz(archive, out(), limits);
    expect(report.entries).toBe(6);
    expect((await readFile(out('out/world/big.bin'))).equals(big)).toBe(true);
    expect(await readFile(out('out/World Äöü/little.txt'), 'utf8')).toBe('Grüße');
    expect(await readFile(path.join(out(), ...longName.split('/')), 'utf8')).toBe('lang');
    expect((await stat(out('out/world/empty'))).isDirectory()).toBe(true);
    expect((await readFile(out('out/empty.txt'))).length).toBe(0);
  });

  it('fails clearly when a source file shrinks while it is being read', async () => {
    await writeFile(path.join(dir, 'f.bin'), 'short');
    await expect(
      pack([{ kind: 'file', name: 'f.bin', file: path.join(dir, 'f.bin'), size: 10_000, mtimeMs: 0, mode: 0o644 }]),
    ).rejects.toMatchObject({ code: 'ARCHIVE_SOURCE_CHANGED' });
  });

  it('stops at the checkpoint', async () => {
    let calls = 0;
    await expect(
      writeTarGz(
        path.join(dir, 'stop.tar.gz'),
        [
          { kind: 'bytes', name: 'a', data: Buffer.from('1'), mtimeMs: 0, mode: 0o644 },
          { kind: 'bytes', name: 'b', data: Buffer.from('2'), mtimeMs: 0, mode: 0o644 },
        ],
        {
          checkpoint: () => {
            if (++calls > 1) throw new Error('aborted');
          },
        },
      ),
    ).rejects.toThrow('aborted');
  });

  it('reads archives made by the system tar (pax and long names)', async () => {
    let available = true;
    try {
      execFileSync('tar', ['--version'], { stdio: 'ignore' });
    } catch {
      available = false;
    }
    if (!available) return;
    const source = path.join(dir, 'src');
    await mkdir(path.join(source, 'sub'), { recursive: true });
    await writeFile(path.join(source, 'sub', 'file.txt'), 'content');
    await writeFile(path.join(source, `${'x'.repeat(120)}.txt`), 'lang');
    execFileSync('tar', ['-czf', 'sys.tar.gz', '-C', 'src', '.'], { cwd: dir });
    await extractTarGz(path.join(dir, 'sys.tar.gz'), out(), limits);
    expect(await readFile(out('out/sub/file.txt'), 'utf8')).toBe('content');
    expect(await readFile(path.join(out(), `${'x'.repeat(120)}.txt`), 'utf8')).toBe('lang');
  });

  it('round-trips many long non-ASCII paths with countMetadata disabled despite tight maxBytes', async () => {
    const folder = `${'äöü'.repeat(14)}/${'ßéè'.repeat(14)}`;
    const nameFor = (index: number): string => `${folder}/datei-${index}-äöü.txt`;
    const sources: TarSource[] = [];
    let rawBytes = 0;
    for (let index = 0; index < 40; index++) {
      const data = Buffer.from(`v-${index}`);
      rawBytes += data.length;
      sources.push({ kind: 'bytes', name: nameFor(index), data, mtimeMs: 0, mode: 0o644 });
    }
    const archive = await pack(sources);
    // ~8 KiB of PAX path headers exceed the 1 KiB headroom above rawBytes
    const tight = { maxBytes: rawBytes + 1024, maxEntries: 100 };
    await rejects(extractTarGz(archive, out('tight-default'), tight), 'ARCHIVE_TOO_LARGE');
    const report = await extractTarGz(archive, out('tight-ok'), { ...tight, countMetadata: false });
    expect(report).toEqual({ entries: sources.length, bytes: rawBytes });
    expect(await readFile(path.join(out('tight-ok'), ...nameFor(0).split('/')), 'utf8')).toBe('v-0');
    expect(await readFile(path.join(out('tight-ok'), ...nameFor(39).split('/')), 'utf8')).toBe('v-39');
  });
});

describe('tar extraction defenses', () => {
  it.each(['../evil.txt', 'a/../../evil.txt', '/abs/evil.txt', 'C:/evil.txt', 'a\\..\\..\\evil.txt'])('refuses the zip-slip name %j and writes nothing outside', async (name) => {
    const archive = await put('slip.tar.gz', buildTarGz([{ name: 'ok.txt', content: 'fine' }, { name, content: 'evil' }]));
    await rejects(extractTarGz(archive, out(), limits), 'ARCHIVE_UNSAFE');
    const parent = await readdir(dir);
    expect(parent).not.toContain('evil.txt');
  });

  it('refuses a symlink that points out of the folder', async () => {
    const archive = await put('link.tar.gz', buildTarGz([{ name: 'link', type: '2', linkname: '../../outside' }]));
    await rejects(extractTarGz(archive, out(), { ...limits, allowSymlinks: true }), 'ARCHIVE_UNSAFE');
  });

  it('refuses symlinks entirely unless they were allowed', async () => {
    const archive = await put('link2.tar.gz', buildTarGz([{ name: 'link', type: '2', linkname: 'target' }]));
    await rejects(extractTarGz(archive, out(), limits), 'ARCHIVE_UNSAFE');
  });

  it('refuses entries of unsupported types', async () => {
    const archive = await put('dev.tar.gz', buildTarGz([{ name: 'dev', type: '3' }]));
    await rejects(extractTarGz(archive, out(), { ...limits, allowSymlinks: true }), 'ARCHIVE_UNSAFE');
  });

  it.skipIf(process.platform === 'win32')('creates inside symlinks but never writes through them', async () => {
    const valid = await put(
      'ok.tar.gz',
      buildTarGz([
        { name: 'bin', type: '5', mode: 0o755 },
        { name: 'bin/java', content: '#!/bin/sh\n', mode: 0o755 },
        { name: 'bin/jre', type: '2', linkname: 'java' },
      ]),
    );
    await extractTarGz(valid, out('a'), { ...limits, allowSymlinks: true });
    expect((await stat(out('a/bin/java'))).mode & 0o100).toBeTruthy();
    expect((await readFile(out('a/bin/jre'), 'utf8'))).toContain('#!/bin/sh');

    const through = await put(
      'through.tar.gz',
      buildTarGz([
        { name: 'dir', type: '2', linkname: 'sub' },
        { name: 'dir/pwned.txt', content: 'x' },
      ]),
    );
    await rejects(extractTarGz(through, out('b'), { ...limits, allowSymlinks: true }), 'ARCHIVE_UNSAFE');
  });

  it('refuses hard links to unknown files and copies known ones', async () => {
    const bad = await put('hard.tar.gz', buildTarGz([{ name: 'h', type: '1', linkname: 'missing' }]));
    await rejects(extractTarGz(bad, out('a'), limits), 'ARCHIVE_UNSAFE');
    const good = await put('hard2.tar.gz', buildTarGz([{ name: 'f.txt', content: 'data' }, { name: 'h.txt', type: '1', linkname: 'f.txt' }]));
    await extractTarGz(good, out('b'), limits);
    expect(await readFile(out('b/h.txt'), 'utf8')).toBe('data');
  });

  it('counts hardlink copies against maxBytes before copying and reports them through onProgress', async () => {
    const data = Buffer.alloc(4000, 9);
    const archive = await put(
      'hard-size.tar.gz',
      buildTarGz([
        { name: 'f.bin', content: data },
        { name: 'h.bin', type: '1', linkname: 'f.bin' },
      ]),
    );
    const progress: number[] = [];
    const report = await extractTarGz(archive, out('ok'), { ...limits, onProgress: (bytes) => progress.push(bytes) });
    expect(report).toEqual({ entries: 2, bytes: 8000 });
    expect(progress.at(-1)).toBe(8000);
    expect((await readFile(out('ok/h.bin'))).equals(data)).toBe(true);

    await rejects(extractTarGz(archive, out('over'), { maxBytes: 6000, maxEntries: 10 }), 'ARCHIVE_TOO_LARGE');
    expect(await readdir(out('over'))).toEqual(['f.bin']);

    await rejects(
      extractTarGz(archive, out('bomb'), {
        ...limits,
        onProgress: (bytes) => {
          if (bytes > 5000) throw new AppError(422, 'ARCHIVE_BOMB', 'bomb');
        },
      }),
      'ARCHIVE_BOMB',
    );
    expect(await readdir(out('bomb'))).toEqual(['f.bin']);
  });

  it('rejects directory, root, symlink and hardlink entries with a non-zero size as corrupt', async () => {
    const payload = Buffer.alloc(512, 1);
    const cases: Array<[string, TarEntry[]]> = [
      ['dir', [{ name: 'sub/', type: '5', content: payload }]],
      ['root', [{ name: './', type: '5', content: payload }]],
      ['symlink', [{ name: 'link', type: '2', linkname: 'target', content: payload }]],
      ['hardlink', [{ name: 'f.txt', content: 'data' }, { name: 'h.txt', type: '1', linkname: 'f.txt', content: payload }]],
      ['pax-dir', [{ name: 'PaxHeader', type: 'x', content: paxRecord('size', '512') }, { name: 'sub/', type: '5' }]],
    ];
    for (const [label, entries] of cases) {
      const archive = await put(`nonzero-${label}.tar.gz`, buildTarGz(entries));
      await rejects(extractTarGz(archive, out(label), { ...limits, allowSymlinks: true }), 'ARCHIVE_CORRUPT');
    }
  });

  it('calls the checkpoint on root and metadata entries', async () => {
    const cases: Array<[string, TarEntry[]]> = [
      ['root', [{ name: './', type: '5' }]],
      ['x', [{ name: 'PaxHeader', type: 'x', content: paxRecord('path', 'a.txt') }, { name: 'a.txt', content: 'x' }]],
      ['g', [{ name: 'global', type: 'g', content: paxRecord('comment', 'hi') }]],
      ['L', [{ name: 'LongLink', type: 'L', content: 'a.txt\0' }, { name: 'a.txt', content: 'x' }]],
      ['K', [{ name: 'LongLink', type: 'K', content: 'f.txt\0' }, { name: 'f.txt', content: 'x' }]],
    ];
    for (const [label, entries] of cases) {
      let calls = 0;
      const archive = await put(`ckpt-${label}.tar.gz`, buildTarGz(entries));
      await expect(
        extractTarGz(archive, out(`ckpt-${label}`), {
          ...limits,
          checkpoint: () => {
            calls++;
            throw new Error('aborted');
          },
        }),
      ).rejects.toThrow('aborted');
      expect(calls).toBe(1);
    }
  });

  it('bounds root and metadata runs with ARCHIVE_TOO_LARGE', async () => {
    const runs: Array<[string, TarEntry[]]> = [
      ['root', Array.from({ length: 20 }, () => ({ name: './', type: '5' as const }))],
      ['g', Array.from({ length: 20 }, () => ({ name: 'global', type: 'g' as const }))],
      ['x', Array.from({ length: 20 }, () => ({ name: 'PaxHeader', type: 'x' as const, content: paxRecord('path', 'a.txt') }))],
      ['L', Array.from({ length: 20 }, () => ({ name: 'LongLink', type: 'L' as const, content: 'a.txt\0' }))],
      ['K', Array.from({ length: 20 }, () => ({ name: 'LongLink', type: 'K' as const, content: 'a.txt\0' }))],
    ];
    for (const [label, entries] of runs) {
      const archive = await put(`run-${label}.tar.gz`, buildTarGz(entries));
      await rejects(extractTarGz(archive, out(`run-${label}`), limits), 'ARCHIVE_TOO_LARGE');
    }

    // interleaved metadata stays below the consecutive cap but exceeds the per-entry overhead budget
    const interleaved: TarEntry[] = [];
    for (let index = 0; index < 4; index++) {
      for (let meta = 0; meta < 5; meta++) interleaved.push({ name: 'global', type: 'g' });
      interleaved.push({ name: `f${index}.txt`, content: 'x' });
    }
    const archive = await put('interleaved.tar.gz', buildTarGz(interleaved));
    await rejects(extractTarGz(archive, out('interleaved'), { maxBytes: 1e6, maxEntries: 5 }), 'ARCHIVE_TOO_LARGE');
  });

  it('counts metadata bytes against maxBytes and onProgress without inflating the returned report', async () => {
    const pax = paxRecord('path', 'first.txt');
    const longName = Buffer.from('second.txt\0');
    const globalMeta = Buffer.alloc(100, 0x20);
    const normal = await put(
      'meta-report.tar.gz',
      buildTarGz([
        { name: './', type: '5' },
        { name: 'global', type: 'g', content: globalMeta },
        { name: 'PaxHeader', type: 'x', content: pax },
        { name: 'placeholder', content: Buffer.alloc(10, 1) },
        { name: 'LongLink', type: 'L', content: longName },
        { name: 'placeholder', content: Buffer.alloc(20, 2) },
      ]),
    );
    const progress: number[] = [];
    const report = await extractTarGz(normal, out('norm'), { ...limits, onProgress: (bytes) => progress.push(bytes) });
    expect(report).toEqual({ entries: 2, bytes: 30 });
    expect(progress.at(-1)).toBe(globalMeta.length + pax.length + longName.length + 30);
    expect((await readFile(out('norm/first.txt'))).length).toBe(10);
    expect((await readFile(out('norm/second.txt'))).length).toBe(20);

    const metaOnly = await put(
      'meta-big.tar.gz',
      buildTarGz([
        { name: 'global', type: 'g', content: Buffer.alloc(4000, 0x20) },
        { name: 'global', type: 'g', content: Buffer.alloc(4000, 0x20) },
      ]),
    );
    await rejects(extractTarGz(metaOnly, out('meta-max'), { maxBytes: 6000, maxEntries: 100 }), 'ARCHIVE_TOO_LARGE');

    const metaAndFile = await put(
      'meta-file.tar.gz',
      buildTarGz([
        { name: 'global', type: 'g', content: Buffer.alloc(4000, 0x20) },
        { name: 'a.bin', content: Buffer.alloc(3000, 1) },
      ]),
    );
    await rejects(extractTarGz(metaAndFile, out('meta-file'), { maxBytes: 6000, maxEntries: 100 }), 'ARCHIVE_TOO_LARGE');

    await rejects(
      extractTarGz(metaOnly, out('meta-bomb'), {
        ...limits,
        onProgress: (bytes) => {
          if (bytes > 5000) throw new AppError(422, 'ARCHIVE_BOMB', 'bomb');
        },
      }),
      'ARCHIVE_BOMB',
    );
  });

  it('excludes metadata bytes from maxBytes and onProgress when countMetadata is false, while keeping overhead entries bounded', async () => {
    const headroom = 1024 * 1024;
    const bigMeta = paxRecord('comment', 'a'.repeat(600 * 1024));
    const archive = await put(
      'meta-over-1mib.tar.gz',
      buildTarGz([
        { name: 'PaxHeader', type: 'x', content: bigMeta },
        { name: 'a.txt', content: 'one' },
        { name: 'PaxHeader', type: 'x', content: bigMeta },
        { name: 'b.txt', content: 'two' },
      ]),
    );
    const rawBytes = 6;
    const headroomLimits = { maxBytes: rawBytes + headroom, maxEntries: 100 };
    await rejects(extractTarGz(archive, out('meta-default'), headroomLimits), 'ARCHIVE_TOO_LARGE');

    const progress: number[] = [];
    const report = await extractTarGz(archive, out('meta-disabled'), {
      ...headroomLimits,
      countMetadata: false,
      onProgress: (bytes) => progress.push(bytes),
    });
    expect(report).toEqual({ entries: 2, bytes: rawBytes });
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.at(-1)).toBe(rawBytes);
    expect(progress.every((value) => value <= rawBytes)).toBe(true);
    expect(await readFile(out('meta-disabled/a.txt'), 'utf8')).toBe('one');
    expect(await readFile(out('meta-disabled/b.txt'), 'utf8')).toBe('two');

    await rejects(extractTarGz(archive, out('meta-file-over'), { maxBytes: rawBytes - 1, maxEntries: 100, countMetadata: false }), 'ARCHIVE_TOO_LARGE');

    const metaRun = await put(
      'meta-run-disabled.tar.gz',
      buildTarGz(Array.from({ length: 20 }, () => ({ name: 'global', type: 'g' as const }))),
    );
    await rejects(extractTarGz(metaRun, out('meta-run'), { ...limits, countMetadata: false }), 'ARCHIVE_TOO_LARGE');
  });

  it('allows normal archives with up to two metadata entries per file, including 2 million entries', async () => {
    const entries: TarEntry[] = [
      { name: './', type: '5' },
      { name: 'global', type: 'g', content: paxRecord('comment', 'world') },
    ];
    for (let index = 0; index < 20; index++) {
      const longPath = `${'a'.repeat(110)}-${index}.txt`;
      entries.push(
        { name: 'LongLink', type: 'L', content: `${longPath}\0` },
        { name: 'PaxHeader', type: 'x', content: paxRecord('path', longPath) },
        { name: `file-${index}.txt`, content: 'x' },
      );
    }
    const archive = await put('long-many.tar.gz', buildTarGz(entries));
    const report = await extractTarGz(archive, out('long'), { maxBytes: 1024 * 1024, maxEntries: 20 });
    expect(report).toEqual({ entries: 20, bytes: 20 });

    const guard = new ExtractionGuard(out('scale'), { maxBytes: 1e12, maxEntries: 2_000_000 });
    guard.countOverhead(0);
    guard.countOverhead(64);
    guard.metaWritten(64);
    for (let index = 0; index < 2_000_000; index++) {
      guard.countOverhead(128);
      guard.metaWritten(128);
      guard.countOverhead(128);
      guard.metaWritten(128);
      guard.count(1);
      guard.written(1);
    }
    expect(guard.entries).toBe(2_000_000);
    expect(guard.bytes).toBe(2_000_000);
  });

  it('enforces the byte and entry limits before writing', async () => {
    const archive = await put('big.tar.gz', buildTarGz([{ name: 'a.bin', content: Buffer.alloc(5000) }, { name: 'b.bin', content: Buffer.alloc(5000) }]));
    await rejects(extractTarGz(archive, out('a'), { maxBytes: 6000, maxEntries: 10 }), 'ARCHIVE_TOO_LARGE');
    await rejects(extractTarGz(archive, out('b'), { maxBytes: 1e9, maxEntries: 1 }), 'ARCHIVE_TOO_LARGE');
  });

  it('detects truncated, corrupt and lying archives', async () => {
    const whole = buildTarGz([{ name: 'a.bin', content: Buffer.alloc(5000, 1) }]);
    await rejects(extractTarGz(await put('trunc.tar.gz', whole.subarray(0, whole.length - 30)), out('a'), limits), 'ARCHIVE_CORRUPT');
    await rejects(extractTarGz(await put('junk.tar.gz', Buffer.from('this is not an archive')), out('b'), limits), 'ARCHIVE_CORRUPT');
    const lying = buildTarGz([{ name: 'a.bin', content: Buffer.alloc(100, 1), declaredSize: 9_000 }]);
    await rejects(extractTarGz(await put('lie.tar.gz', lying), out('c'), limits), 'ARCHIVE_CORRUPT');
  });
});

describe('zip extraction', () => {
  it('extracts stored and deflated files, folders and nested names', async () => {
    const archive = await put(
      'a.zip',
      buildZip([
        { name: 'jdk/' },
        { name: 'jdk/bin/' },
        { name: 'jdk/bin/java.exe', content: Buffer.alloc(100_000, 3) },
        { name: 'jdk/release', content: 'JAVA_VERSION="21"', stored: true },
        { name: 'jdk/empty.txt' },
      ]),
    );
    const report = await extractZip(archive, out(), limits);
    expect(report.entries).toBe(5);
    expect((await readFile(out('out/jdk/bin/java.exe'))).length).toBe(100_000);
    expect(await readFile(out('out/jdk/release'), 'utf8')).toBe('JAVA_VERSION="21"');
  });

  it.each(['../evil.txt', '/abs.txt', 'C:\\evil.txt', 'a/../../evil.txt'])('refuses the zip-slip name %j', async (name) => {
    const archive = await put('slip.zip', buildZip([{ name: 'ok.txt', content: 'x' }, { name, content: 'evil' }]));
    await rejects(extractZip(archive, out(), limits), 'ARCHIVE_UNSAFE');
    expect(await readdir(dir)).not.toContain('evil.txt');
  });

  it('refuses symlink entries, bad checksums, limits and broken files', async () => {
    await rejects(extractZip(await put('l.zip', buildZip([{ name: 'link', content: 'target', mode: 0o120777 }])), out('a'), limits), 'ARCHIVE_UNSAFE');
    await rejects(extractZip(await put('c.zip', buildZip([{ name: 'f', content: 'data', badCrc: true }])), out('b'), limits), 'ARCHIVE_CORRUPT');
    await rejects(extractZip(await put('s.zip', buildZip([{ name: 'f', content: Buffer.alloc(9000) }])), out('c'), { maxBytes: 100, maxEntries: 5 }), 'ARCHIVE_TOO_LARGE');
    await rejects(extractZip(await put('x.zip', Buffer.from('not a zip')), out('d'), limits), 'ARCHIVE_CORRUPT');
  });

  it('refuses more entries than allowed before it builds any, and counts folders and the root folder', async () => {
    const archive = await put('n.zip', buildZip([{ name: './' }, { name: 'a/' }, { name: 'a/f', content: 'x' }]));
    expect(await readDirectory(archive, 3)).toHaveLength(3);
    await rejects(readDirectory(archive, 2), 'ARCHIVE_TOO_LARGE');
    await rejects(zipDirectory(archive, 2), 'ARCHIVE_TOO_LARGE');
    await rejects(extractZip(archive, out('few'), { maxBytes: 1000, maxEntries: 2 }), 'ARCHIVE_TOO_LARGE');
    expect((await extractZip(archive, out('enough'), { maxBytes: 1000, maxEntries: 3 })).entries).toBe(3);

    // the entries are broken: only a check that comes before reading them answers with "too many"
    const broken = await readFile(archive);
    const directoryAt = broken.readUInt32LE(broken.length - 6);
    broken.fill(0xff, directoryAt, broken.length - 22);
    await rejects(readDirectory(await put('b.zip', broken), 2), 'ARCHIVE_TOO_LARGE');
    await rejects(readDirectory(await put('b2.zip', broken), 3), 'ARCHIVE_CORRUPT');
  });

  it('refuses a directory far larger than its entries need', async () => {
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(1, 8);
    end.writeUInt16LE(1, 10);
    end.writeUInt32LE(8 * 1024 * 1024, 12);
    await rejects(readDirectory(await put('d.zip', Buffer.concat([Buffer.alloc(8 * 1024 * 1024), end]))), 'ARCHIVE_TOO_LARGE');
    // names as long as an entry may have them
    const long = Array.from({ length: 2000 }, (_unused, index) => ({ name: `${'d/'.repeat(500)}${index}` }));
    expect(await readDirectory(await put('long.zip', buildZip(long)))).toHaveLength(2000);
  });

  it('reads zips made by the system tar when available', async () => {
    const bsdtar = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe');
    if (process.platform !== 'win32') return;
    const source = path.join(dir, 'src');
    await mkdir(path.join(source, 'sub'), { recursive: true });
    await writeFile(path.join(source, 'sub', 'file.txt'), 'content');
    try {
      execFileSync(bsdtar, ['-a', '-cf', 'sys.zip', '-C', 'src', '.'], { cwd: dir, stdio: 'ignore' });
    } catch {
      return;
    }
    await extractZip(path.join(dir, 'sys.zip'), out(), limits);
    expect(await readFile(out('out/sub/file.txt'), 'utf8')).toBe('content');
  });

  it('stores Minecraft region files (.mca, .mcc) uncompressed while deflating text files and keeps them readable', async () => {
    const mcaBytes = Buffer.alloc(16_384, 0x41);
    const mccBytes = Buffer.alloc(8_192, 0x42);
    const textBytes = Buffer.alloc(16_384, 0x43);
    const mcaFile = await put('r.0.0.mca', mcaBytes);
    const mccFile = await put('c.1.2.mcc', mccBytes);
    const textFile = await put('level.txt', textBytes);
    const archive = path.join(dir, 'world.zip');
    await writeZip(archive, [
      { kind: 'file', name: 'world/region/r.0.0.mca', file: mcaFile, size: mcaBytes.length, mtimeMs: 0, mode: 0o644 },
      { kind: 'bytes', name: 'world/region/r.0.1.mca', data: mcaBytes, mtimeMs: 0, mode: 0o644 },
      { kind: 'file', name: 'world/region/c.1.2.mcc', file: mccFile, size: mccBytes.length, mtimeMs: 0, mode: 0o644 },
      { kind: 'file', name: 'world/level.txt', file: textFile, size: textBytes.length, mtimeMs: 0, mode: 0o644 },
    ]);

    const entries = await readDirectory(archive);
    const byName = new Map(entries.map((entry) => [entry.name, entry]));
    expect(byName.get('world/region/r.0.0.mca')).toMatchObject({ method: 0, size: mcaBytes.length, compressedSize: mcaBytes.length });
    expect(byName.get('world/region/r.0.1.mca')).toMatchObject({ method: 0, size: mcaBytes.length, compressedSize: mcaBytes.length });
    expect(byName.get('world/region/c.1.2.mcc')).toMatchObject({ method: 0, size: mccBytes.length, compressedSize: mccBytes.length });
    const textEntry = byName.get('world/level.txt');
    expect(textEntry?.method).toBe(8);
    expect(textEntry?.compressedSize).toBeLessThan(textBytes.length);

    const report = await extractZip(archive, out('zip'), limits);
    expect(report.entries).toBe(4);
    expect((await readFile(out('zip/world/region/r.0.0.mca'))).equals(mcaBytes)).toBe(true);
    expect((await readFile(out('zip/world/region/r.0.1.mca'))).equals(mcaBytes)).toBe(true);
    expect((await readFile(out('zip/world/region/c.1.2.mcc'))).equals(mccBytes)).toBe(true);
    expect((await readFile(out('zip/world/level.txt'))).equals(textBytes)).toBe(true);

    // stageArchive reads stored region files and keeps enforcing maxRatio
    const staged = await stageArchive(archive, out('staged'), { maxBytes: 50 * 1024 * 1024, maxEntries: 100, maxRatio: 200 }, async () => 10 * 1024 ** 3, () => undefined);
    expect(staged.format).toBe('zip');
    expect((await readFile(out('staged/world/region/r.0.0.mca'))).equals(mcaBytes)).toBe(true);
  });

  it('writes and reads tar.gz archives with gzip level 1', async () => {
    const data = Buffer.alloc(32_768, 9);
    const archive = path.join(dir, 'fast.tar.gz');
    await writeTarGz(archive, [{ kind: 'bytes', name: 'world/region/r.0.0.mca', data, mtimeMs: 0, mode: 0o644 }], { level: 1 });
    await extractTarGz(archive, out('fast'), limits);
    expect((await readFile(out('fast/world/region/r.0.0.mca'))).equals(data)).toBe(true);
  });
});

describe('small files read at the flush', () => {
  it('keeps the flushed level.dat when the game rewrites it during the copy', async () => {
    const server = path.join(dir, 'server');
    await mkdir(path.join(server, 'world', 'region'), { recursive: true });
    await writeFile(path.join(server, 'world', 'level.dat'), 'flushed');
    await writeFile(path.join(server, 'world', 'gone.dat'), 'x');
    await writeFile(path.join(server, 'world', 'region', 'r.0.0.mca'), Buffer.alloc(2048, 1));
    const collected = await collectSources(server, 'world', false);
    const snap = await snapshotSmallFiles(collected, 1024);
    // the autosave rewrites level.dat with another length and removes a file after the snapshot
    await writeFile(path.join(server, 'world', 'level.dat'), 'rewritten by autosave');
    await rm(path.join(server, 'world', 'gone.dat'));
    const archive = path.join(dir, 'b.tar.gz');
    await writeTarGz(archive, snap.sources);
    await extractTarGz(archive, out(), limits);
    expect(await readFile(out('out/world/level.dat'), 'utf8')).toBe('flushed');
    expect((await readFile(out('out/world/region/r.0.0.mca'))).length).toBe(2048);
    expect(snap.sources.find((s) => s.name === 'world/region/r.0.0.mca')?.kind).toBe('file');
    expect(snap.fileCount).toBe(collected.fileCount);
  });

  it('reads player data into memory but leaves region files on disk, whatever their size', async () => {
    const server = path.join(dir, 'server');
    await mkdir(path.join(server, 'world', 'region'), { recursive: true });
    await mkdir(path.join(server, 'world', 'playerdata'), { recursive: true });
    await writeFile(path.join(server, 'world', 'region', 'r.0.0.mca'), Buffer.alloc(16, 1));
    await writeFile(path.join(server, 'world', 'playerdata', 'p.dat_old'), 'before');
    const collected = await collectSources(server, 'world', false);
    const snap = await snapshotSmallFiles(collected);
    // the game rotates the player file while a large world is still being copied
    await writeFile(path.join(server, 'world', 'playerdata', 'p.dat_old'), 'x');
    const archive = path.join(dir, 'p.tar.gz');
    await writeTarGz(archive, snap.sources);
    await extractTarGz(archive, out(), limits);
    expect(await readFile(out('out/world/playerdata/p.dat_old'), 'utf8')).toBe('before');
    expect(snap.sources.find((s) => s.name === 'world/region/r.0.0.mca')?.kind).toBe('file');
  });

  it('leaves a file on disk that has grown beyond a limit since the list was made', async () => {
    const server = path.join(dir, 'server');
    await mkdir(path.join(server, 'world'), { recursive: true });
    await writeFile(path.join(server, 'world', 'a.dat'), 'small');
    await writeFile(path.join(server, 'world', 'b.dat'), 'small');
    const collected = await collectSources(server, 'world', false);
    await writeFile(path.join(server, 'world', 'a.dat'), Buffer.alloc(5000, 1));
    const kindOf = (sources: typeof collected.sources, name: string): string | undefined => sources.find((s) => s.name === name)?.kind;
    const single = await snapshotSmallFiles(collected, 4999);
    expect([kindOf(single.sources, 'world/a.dat'), kindOf(single.sources, 'world/b.dat')]).toEqual(['file', 'bytes']);
    expect(single).toMatchObject({ rawBytes: 10, fileCount: collected.fileCount });
    const total = await snapshotSmallFiles(collected, 10_000, 4999);
    expect(kindOf(total.sources, 'world/a.dat')).toBe('file');
    expect(kindOf((await snapshotSmallFiles(collected, 5000)).sources, 'world/a.dat')).toBe('bytes');
  });

  it('leaves out a file removed before the snapshot', async () => {
    const server = path.join(dir, 'server');
    await mkdir(path.join(server, 'world'), { recursive: true });
    await writeFile(path.join(server, 'world', 'level.dat'), 'a');
    await writeFile(path.join(server, 'world', 'old.dat'), 'bb');
    const collected = await collectSources(server, 'world', false);
    await rm(path.join(server, 'world', 'old.dat'));
    const snap = await snapshotSmallFiles(collected);
    expect(snap.sources.some((s) => s.name === 'world/old.dat')).toBe(false);
    expect(snap.fileCount).toBe(collected.fileCount - 1);
    expect(snap.rawBytes).toBe(1);
  });
});

describe('rebuildable mod caches', () => {
  it('leaves LOD caches out of the world and keeps everything else', async () => {
    const server = path.join(dir, 'server');
    await mkdir(path.join(server, 'world', 'vss-lod'), { recursive: true });
    await mkdir(path.join(server, 'world', 'data'), { recursive: true });
    await writeFile(path.join(server, 'world', 'level.dat'), 'level');
    await writeFile(path.join(server, 'world', 'vss-lod', 'store.db'), 'cache');
    await mkdir(path.join(server, 'world', 'lss-lod'), { recursive: true });
    await writeFile(path.join(server, 'world', 'lss-lod', 'store.db'), 'cache');
    await writeFile(path.join(server, 'world', 'data', 'DistantHorizons.sqlite'), 'cache');
    await writeFile(path.join(server, 'world', 'data', 'DistantHorizons.sqlite-wal'), 'cache');
    await writeFile(path.join(server, 'world', 'data', 'raids.dat'), 'raids');
    const collected = await collectSources(server, 'world', false);
    const names = collected.sources.map((s) => s.name);
    expect(names).toContain('world/level.dat');
    expect(names).toContain('world/data/raids.dat');
    expect(names.some((n) => n.includes('vss-lod') || n.includes('lss-lod') || n.includes('DistantHorizons'))).toBe(false);
    expect(collected.fileCount).toBe(2);
  });
});
