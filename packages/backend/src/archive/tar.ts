import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, open, symlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { AppError } from '../http/errors.js';
import { ServerFileReader } from '../lib/server-files.js';
import { entrySegments, isRootEntry, resolveEntry, symlinkTargetInside, unsafeEntry } from './safe-path.js';

const BLOCK = 512;
const CHUNK = 256 * 1024;
// zlib hands out 16 KiB pieces by default; with 50 GB of data that is millions of tiny writes and reads
const ZLIB_CHUNK = 256 * 1024;
const READ_BUFFER = 1024 * 1024;
const MAX_META_BYTES = 1024 * 1024;
// normal archives carry at most a root "./" entry plus one or two metadata headers (x, g, L, K) per file
const MAX_CONSECUTIVE_OVERHEAD = 16;
const OVERHEAD_PER_ENTRY = 2;
const OVERHEAD_BASE = 8;
const OCTAL_SIZE_LIMIT = 8 ** 11;

export type TarSource =
  | { kind: 'dir'; name: string; mtimeMs: number; mode: number }
  // `root`: the server folder the file lies in. A running server may put a link or a pipe in its place at any moment.
  | { kind: 'file'; name: string; file: string; root?: string; size: number; mtimeMs: number; mode: number }
  | { kind: 'bytes'; name: string; data: Buffer; mtimeMs: number; mode: number };

export const openSource = (source: { file: string; root?: string }, reader: ServerFileReader): Promise<FileHandle> =>
  source.root === undefined ? open(source.file, 'r') : reader.open(source.root, source.file);

const corrupt = (): AppError => new AppError(422, 'ARCHIVE_CORRUPT', 'The archive is corrupt or incomplete.');

// ---- writing --------------------------------------------------------------------------------

function octal(value: number, length: number): string {
  return value.toString(8).padStart(length - 1, '0').slice(-(length - 1)) + '\0';
}

function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (Buffer.byteLength(String(length) + body) !== length) length = Buffer.byteLength(String(length) + body);
  return Buffer.from(String(length) + body);
}

function header(name: string, type: string, size: number, mode: number, mtimeMs: number): Buffer {
  const block = Buffer.alloc(BLOCK);
  block.write(name, 0, 100, 'utf8');
  block.write(octal(mode & 0o7777, 8), 100, 'ascii');
  block.write(octal(0, 8), 108, 'ascii');
  block.write(octal(0, 8), 116, 'ascii');
  block.write(octal(Math.min(size, OCTAL_SIZE_LIMIT - 1), 12), 124, 'ascii');
  block.write(octal(Math.max(0, Math.floor(mtimeMs / 1000)), 12), 136, 'ascii');
  block.fill(0x20, 148, 156);
  block.write(type, 156, 'ascii');
  block.write('ustar\0', 257, 'ascii');
  block.write('00', 263, 'ascii');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return block;
}

function padded(data: Buffer): Buffer[] {
  const rest = data.length % BLOCK;
  return rest === 0 ? [data] : [data, Buffer.alloc(BLOCK - rest)];
}

function metaBlocks(name: string, size: number, mtimeMs: number): Buffer[] {
  const records: Buffer[] = [];
  if (name.length > 99 || Buffer.byteLength(name) > 99 || /[^\x20-\x7e]/.test(name)) records.push(paxRecord('path', name));
  if (size >= OCTAL_SIZE_LIMIT) records.push(paxRecord('size', String(size)));
  if (records.length === 0) return [];
  const body = Buffer.concat(records);
  return [header('PaxHeader', 'x', body.length, 0o644, mtimeMs), ...padded(body)];
}

function shortName(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_');
  return ascii.length > 99 ? ascii.slice(-99) : ascii;
}

async function* tarChunks(sources: AsyncIterable<TarSource> | Iterable<TarSource>, shouldAbort: () => void): AsyncGenerator<Buffer> {
  const reader = new ServerFileReader();
  try {
    yield* tarBlocks(sources, shouldAbort, reader);
  } finally {
    await reader.close();
  }
}

async function* tarBlocks(sources: AsyncIterable<TarSource> | Iterable<TarSource>, shouldAbort: () => void, reader: ServerFileReader): AsyncGenerator<Buffer> {
  for await (const source of sources) {
    shouldAbort();
    if (source.kind === 'dir') {
      const name = source.name.endsWith('/') ? source.name : `${source.name}/`;
      for (const block of metaBlocks(name, 0, source.mtimeMs)) yield block;
      yield header(shortName(name), '5', 0, source.mode, source.mtimeMs);
      continue;
    }
    if (source.kind === 'bytes') {
      for (const block of metaBlocks(source.name, source.data.length, source.mtimeMs)) yield block;
      yield header(shortName(source.name), '0', source.data.length, source.mode, source.mtimeMs);
      for (const block of padded(source.data)) yield block;
      continue;
    }
    const handle = await openSource(source, reader);
    try {
      for (const block of metaBlocks(source.name, source.size, source.mtimeMs)) yield block;
      yield header(shortName(source.name), '0', source.size, source.mode, source.mtimeMs);
      let remaining = source.size;
      while (remaining > 0) {
        shouldAbort();
        const buffer = Buffer.allocUnsafe(Math.min(CHUNK, remaining));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) {
          throw new AppError(409, 'ARCHIVE_SOURCE_CHANGED', `The file "${path.basename(source.file)}" changed during the backup.`, undefined, { file: path.basename(source.file) });
        }
        remaining -= bytesRead;
        yield bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
      }
      const rest = source.size % BLOCK;
      if (rest !== 0) yield Buffer.alloc(BLOCK - rest);
    } finally {
      await handle.close();
    }
  }
  yield Buffer.alloc(BLOCK * 2);
}

export interface TarWriteOptions {
  level?: number;
  // called between files and chunks; throw to stop
  checkpoint?: () => void;
}

export async function writeTarGz(target: string, sources: AsyncIterable<TarSource> | Iterable<TarSource>, options: TarWriteOptions = {}): Promise<void> {
  await pipeline(
    Readable.from(tarChunks(sources, options.checkpoint ?? (() => undefined)), { objectMode: false }),
    createGzip({ level: options.level ?? 6, chunkSize: ZLIB_CHUNK }),
    createWriteStream(target, { flags: 'wx' }),
  );
}

// ---- reading --------------------------------------------------------------------------------

// what may follow the end of a tar inside its gzip file (tar pads to 10 KiB, or more with a large blocking factor)
const MAX_TRAILER = 1024 * 1024;

class ByteReader {
  private buffer: Buffer = Buffer.alloc(0);

  constructor(private readonly source: AsyncIterator<Buffer>) {}

  private async fill(minimum: number): Promise<boolean> {
    while (this.buffer.length < minimum) {
      const next = await this.source.next();
      if (next.done === true) return false;
      this.buffer = this.buffer.length === 0 ? next.value : Buffer.concat([this.buffer, next.value]);
    }
    return true;
  }

  // null only when the stream ends exactly before the first byte
  async read(length: number): Promise<Buffer | null> {
    if (!(await this.fill(length))) {
      if (this.buffer.length === 0) return null;
      throw corrupt();
    }
    const out = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return Buffer.from(out);
  }

  async copy(length: number, sink: (chunk: Buffer) => Promise<void>): Promise<void> {
    let remaining = length;
    while (remaining > 0) {
      if (this.buffer.length === 0 && !(await this.fill(1))) throw corrupt();
      const part = this.buffer.subarray(0, Math.min(remaining, this.buffer.length));
      this.buffer = this.buffer.subarray(part.length);
      remaining -= part.length;
      await sink(part);
    }
  }

  async skip(length: number): Promise<void> {
    await this.copy(length, async () => undefined);
  }

  // Reads what is left without keeping it: gunzip compares the checksum only at the very end. A tar ends with some empty
  // blocks at most, so more than `limit` is refused like any other content that is too large.
  async drain(limit: number): Promise<void> {
    let left = limit - this.buffer.length;
    this.buffer = Buffer.alloc(0);
    for (;;) {
      if (left < 0) throw new AppError(422, 'ARCHIVE_TOO_LARGE', 'The archive is larger than allowed once extracted.');
      const next = await this.source.next();
      if (next.done === true) return;
      left -= next.value.length;
    }
  }
}

function readString(block: Buffer, start: number, length: number): string {
  const end = block.indexOf(0, start);
  return block.toString('utf8', start, end === -1 || end > start + length ? start + length : end);
}

function readOctal(block: Buffer, start: number, length: number): number {
  if ((block[start] ?? 0) & 0x80) {
    // base-256 encoding for very large values
    let value = (block[start] ?? 0) & 0x7f;
    for (let index = 1; index < length; index++) value = value * 256 + (block[start + index] ?? 0);
    return value;
  }
  const text = readString(block, start, length).trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) throw corrupt();
  return parseInt(text, 8);
}

function checksumOk(block: Buffer): boolean {
  const stored = readOctal(block, 148, 8);
  let sum = 0;
  for (let index = 0; index < BLOCK; index++) sum += index >= 148 && index < 156 ? 0x20 : (block[index] ?? 0);
  return sum === stored;
}

function parsePax(data: Buffer): Record<string, string> {
  const records: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) throw corrupt();
    const length = Number(data.toString('ascii', offset, space));
    if (!Number.isInteger(length) || length <= space - offset || offset + length > data.length) throw corrupt();
    const record = data.toString('utf8', space + 1, offset + length - 1);
    const eq = record.indexOf('=');
    if (eq > 0) records[record.slice(0, eq)] = record.slice(eq + 1);
    offset += length;
  }
  return records;
}

export interface ExtractLimits {
  maxBytes: number;
  maxEntries: number;
}

export interface ExtractOptions extends ExtractLimits {
  allowSymlinks?: boolean;
  // default true; set false when maxBytes only covers file bytes (own backups with many long or non-ASCII paths)
  countMetadata?: boolean;
  platform?: NodeJS.Platform;
  checkpoint?: () => void;
  onProgress?: (bytesWritten: number) => void;
  // awaited before every piece that is read (about 256 KiB unpacked); throw to stop
  pace?: () => Promise<void>;
  // also read what follows the last entry, so that a wrong checksum or a cut-off end of the gzip file is an error
  complete?: boolean;
}

export interface ExtractReport {
  entries: number;
  bytes: number;
}

export class ExtractionGuard {
  private readonly links = new Set<string>();
  private metaBytes = 0;
  private overheadEntries = 0;
  private consecutiveOverhead = 0;
  entries = 0;
  bytes = 0;

  constructor(
    readonly root: string,
    readonly options: ExtractOptions,
  ) {}

  count(declaredSize: number): void {
    this.options.checkpoint?.();
    this.consecutiveOverhead = 0;
    if (++this.entries > this.options.maxEntries) throw new AppError(422, 'ARCHIVE_TOO_LARGE', 'The archive contains too many entries.');
    if (this.bytes + this.metaBytes + declaredSize > this.options.maxBytes) {
      throw new AppError(422, 'ARCHIVE_TOO_LARGE', 'The archive is larger than allowed once extracted.');
    }
  }

  // root "./" and metadata headers (x, g, L, K): bounded and checked against limits without inflating the returned report
  countOverhead(declaredSize: number): void {
    this.options.checkpoint?.();
    if (++this.consecutiveOverhead > MAX_CONSECUTIVE_OVERHEAD || ++this.overheadEntries > this.options.maxEntries * OVERHEAD_PER_ENTRY + OVERHEAD_BASE) {
      throw new AppError(422, 'ARCHIVE_TOO_LARGE', 'The archive contains too many entries.');
    }
    if (this.options.countMetadata !== false && this.bytes + this.metaBytes + declaredSize > this.options.maxBytes) {
      throw new AppError(422, 'ARCHIVE_TOO_LARGE', 'The archive is larger than allowed once extracted.');
    }
  }

  metaWritten(size: number): void {
    if (size === 0 || this.options.countMetadata === false) return;
    this.metaBytes += size;
    this.options.onProgress?.(this.bytes + this.metaBytes);
  }

  // no entry may be written through a symlink that an earlier entry created
  resolve(name: string): { segments: string[]; target: string } {
    const entry = resolveEntry(this.root, name, this.options.platform);
    for (let length = 1; length <= entry.segments.length; length++) {
      if (this.links.has(entry.segments.slice(0, length).join('/'))) throw unsafeEntry(name, 'lies behind a symlink');
    }
    return entry;
  }

  addLink(segments: readonly string[]): void {
    this.links.add(segments.join('/'));
  }

  written(size: number): void {
    this.bytes += size;
    this.options.onProgress?.(this.bytes + this.metaBytes);
  }
}

const dirMode = 0o755;

export async function writeExtractedFile(guard: ExtractionGuard, target: string, size: number, mode: number, feed: (sink: (chunk: Buffer) => Promise<void>) => Promise<void>): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true, mode: dirMode });
  const handle: FileHandle = await open(target, 'w', 0o644);
  let written = 0;
  try {
    await feed(async (chunk) => {
      written += chunk.length;
      if (written > size) throw corrupt();
      await handle.write(chunk);
      guard.written(chunk.length);
    });
    if (written !== size) throw corrupt();
  } finally {
    await handle.close();
  }
  if ((guard.options.platform ?? process.platform) !== 'win32') await chmod(target, mode === 0 ? 0o644 : (mode & 0o777) | 0o600);
}

interface TarHeader {
  type: string;
  name: string;
  linkname: string;
  size: number;
  mode: number;
}

// The next entry with its PAX and GNU long names applied; null at the end of the archive. `meta` hears about the size of
// every metadata block, so the caller can limit them.
async function nextHeader(reader: ByteReader, meta: { announced: (bytes: number) => void; read: (bytes: number) => void }): Promise<TarHeader | null> {
  let pax: Record<string, string> = {};
  let longName: string | null = null;
  let longLink: string | null = null;
  for (;;) {
    const block = await reader.read(BLOCK);
    if (block === null || block.every((byte) => byte === 0)) return null;
    if (!checksumOk(block)) throw corrupt();
    const type = String.fromCharCode(block[156] ?? 0x30);
    let size = readOctal(block, 124, 12);

    if (type === 'x' || type === 'g' || type === 'L' || type === 'K') {
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_META_BYTES) throw corrupt();
      meta.announced(size);
      const data = size === 0 ? Buffer.alloc(0) : await reader.read(size);
      if (data === null) throw corrupt();
      await reader.skip((BLOCK - (size % BLOCK)) % BLOCK);
      meta.read(size);
      if (type === 'x') pax = { ...pax, ...parsePax(data) };
      else if (type === 'L') longName = readString(data, 0, data.length);
      else if (type === 'K') longLink = readString(data, 0, data.length);
      continue;
    }

    const prefix = readString(block, 345, 155);
    const baseName = readString(block, 0, 100);
    const name = pax['path'] ?? longName ?? (prefix === '' ? baseName : `${prefix}/${baseName}`);
    const linkname = pax['linkpath'] ?? longLink ?? readString(block, 157, 100);
    if (pax['size'] !== undefined) {
      if (!/^\d+$/.test(pax['size'])) throw corrupt();
      size = Number(pax['size']);
    }
    if (!Number.isSafeInteger(size) || size < 0) throw corrupt();
    return { type, name, linkname, size, mode: readOctal(block, 100, 8) };
  }
}

async function* paced(chunks: AsyncIterable<Buffer>, pace: () => Promise<void>): AsyncGenerator<Buffer> {
  for await (const chunk of chunks) {
    await pace();
    yield chunk;
  }
}

const gunzipped = (archive: string, pace?: () => Promise<void>): { reader: ByteReader; close: () => Promise<void> } => {
  const source = createReadStream(archive, { highWaterMark: READ_BUFFER });
  const gunzip = createGunzip({ chunkSize: ZLIB_CHUNK });
  source.on('error', (error) => gunzip.destroy(error));
  source.pipe(gunzip);
  return {
    reader: new ByteReader(pace === undefined ? gunzip[Symbol.asyncIterator]() : paced(gunzip, pace)),
    // done when the file is closed: Windows deletes no file that is still open
    close: async () => {
      source.destroy();
      gunzip.destroy();
      if (!source.closed) await new Promise<void>((resolve) => source.once('close', () => resolve()));
    },
  };
};

export interface TarSummary {
  // the bytes of all files, unpacked
  bytes: number;
  // the first segment of every path
  topLevel: string[];
  // the content of the file asked for
  file: Buffer | null;
}

// Reads a whole .tar.gz without writing anything: checks that it is complete and holds only plain files and folders
// with paths extractTarGz accepts, adds up the sizes and returns one small file of it.
export async function inspectTarGz(archive: string, options: ExtractLimits & { file: string; maxFileBytes: number; checkpoint?: () => void }): Promise<TarSummary> {
  const guard = new ExtractionGuard(path.dirname(archive), { ...options, countMetadata: false });
  const { reader, close } = gunzipped(archive);
  const topLevel = new Set<string>();
  let file: Buffer | null = null;
  try {
    for (;;) {
      const header = await nextHeader(reader, { announced: (size) => guard.countOverhead(size), read: (size) => guard.metaWritten(size) });
      if (header === null) break;
      const { type, name, size } = header;
      const folder = type === '5';
      if (folder && isRootEntry(name)) {
        if (size !== 0) throw corrupt();
        guard.countOverhead(0);
        continue;
      }
      if (!folder && type !== '0' && type !== '\0' && type !== '7') throw unsafeEntry(name, 'only files and folders are allowed');
      if (folder && size !== 0) throw corrupt();
      guard.count(size);
      const { segments } = guard.resolve(name);
      topLevel.add(segments[0] ?? '');
      if (!folder && segments.join('/') === options.file) {
        if (size > options.maxFileBytes) throw corrupt();
        file = size === 0 ? Buffer.alloc(0) : await reader.read(size);
        if (file === null) throw corrupt();
      } else {
        await reader.copy(size, async () => options.checkpoint?.());
      }
      guard.written(size);
      await reader.skip((BLOCK - (size % BLOCK)) % BLOCK);
    }
  } catch (error) {
    if (typeof (error as NodeJS.ErrnoException).code === 'string' && (error as NodeJS.ErrnoException).code?.startsWith('Z_') === true) throw corrupt();
    throw error;
  } finally {
    await close();
  }
  return { bytes: guard.bytes, topLevel: [...topLevel], file };
}

export async function extractTarGz(archive: string, root: string, options: ExtractOptions): Promise<ExtractReport> {
  const guard = new ExtractionGuard(root, options);
  const platform = options.platform ?? process.platform;
  await mkdir(root, { recursive: true });
  const { reader, close } = gunzipped(archive, options.pace);
  const hardlinkSources = new Map<string, string>();

  try {
    for (;;) {
      const header = await nextHeader(reader, { announced: (size) => guard.countOverhead(size), read: (size) => guard.metaWritten(size) });
      if (header === null) break;
      const { type, name, linkname, size, mode } = header;
      const padding = (BLOCK - (size % BLOCK)) % BLOCK;

      if (type === '5' && isRootEntry(name)) {
        // tar -C dir . starts with an entry for the folder itself
        if (size !== 0) throw corrupt();
        guard.countOverhead(0);
      } else if (type === '5') {
        if (size !== 0) throw corrupt();
        guard.count(0);
        const { target } = guard.resolve(name);
        await mkdir(target, { recursive: true, mode: dirMode });
      } else if (type === '0' || type === '\0' || type === '7') {
        guard.count(size);
        const { target, segments } = guard.resolve(name);
        await writeExtractedFile(guard, target, size, mode, (sink) => reader.copy(size, sink));
        await reader.skip(padding);
        hardlinkSources.set(segments.join('/'), target);
      } else if (type === '2') {
        if (size !== 0) throw corrupt();
        guard.count(0);
        if (options.allowSymlinks !== true || platform === 'win32') throw unsafeEntry(name, 'symlinks are not allowed');
        const { target, segments } = guard.resolve(name);
        if (!symlinkTargetInside(segments, linkname)) throw unsafeEntry(name, 'symlink points out of the target folder');
        await mkdir(path.dirname(target), { recursive: true, mode: dirMode });
        await symlink(linkname, target);
        guard.addLink(segments);
      } else if (type === '1') {
        if (size !== 0) throw corrupt();
        const { target } = guard.resolve(name);
        const from = hardlinkSources.get(entrySegments(linkname, platform).join('/'));
        if (from === undefined) throw unsafeEntry(name, 'hardlink does not refer to a known file');
        const info = await lstat(from);
        if (!info.isFile()) throw unsafeEntry(name, 'hardlink does not refer to a known file');
        // hardlinks copy the file on disk; count and report before copying so maxBytes and onProgress stop bombs before disk I/O
        guard.count(info.size);
        guard.written(info.size);
        await mkdir(path.dirname(target), { recursive: true, mode: dirMode });
        if (target !== from) await copyFile(from, target);
      } else {
        throw unsafeEntry(name, `entry type "${type}" is not supported`);
      }
    }
    if (options.complete === true) await reader.drain(MAX_TRAILER);
  } catch (error) {
    if (error instanceof AppError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOSPC') {
      throw new AppError(507, 'DISK_FULL', 'There is not enough free disk space.');
    }
    if (typeof (error as NodeJS.ErrnoException).code === 'string' && (error as NodeJS.ErrnoException).code?.startsWith('Z_') === true) throw corrupt();
    throw error;
  } finally {
    await close();
  }
  return { entries: guard.entries, bytes: guard.bytes };
}
