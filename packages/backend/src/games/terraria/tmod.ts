import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { promisify } from 'node:util';
import { inflateRaw } from 'node:zlib';
import { AppError } from '../../http/errors.js';

// Reads what a mod file of tModLoader (.tmod) says about itself. The file comes from a stranger: every length in it is
// checked against a limit and the size of the file before anything is read, and nothing but its description is unpacked.
//
// "TMOD", version of tModLoader, SHA-1 of the data (20 bytes), signature (256 bytes, unused), length of the data;
// data: name, version, number of files, per file name, length and stored length; then the contents, packed with deflate
// when the two lengths differ. Strings start with their length in bytes, seven bits per byte; numbers are little-endian.

export type ModSide = 'both' | 'client' | 'server' | 'nosync';
const SIDES: readonly ModSide[] = ['both', 'client', 'server', 'nosync'];

export interface ModReference {
  name: string;
  // at least this version, with the same first number; null: any
  version: string | null;
}

export interface TmodInfo {
  // the internal name, also the name of the file in Mods and in enabled.json
  name: string;
  displayName: string;
  version: string;
  side: ModSide;
  requires: ModReference[];
}

const MAX_FILES = 100_000;
const MAX_INFO_BYTES = 1024 * 1024;
const MAX_REFERENCES = 200;
const MAX_TEXT_BYTES = 256 * 1024;
const CHUNK = 256 * 1024;

// The rules of an identifier in C#, without invisible formatting characters: no dot, slash or space, so the name can neither
// leave the folder nor hide its ending. Names of devices on Windows are refused on every system.
const IDENTIFIER = /^[\p{L}\p{Nl}_][\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}]*$/u;
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com\d|lpt\d)$/i;
export const isModName = (name: string): boolean => name.length <= 100 && Buffer.byteLength(name) <= 200 && IDENTIFIER.test(name) && !WINDOWS_DEVICE.test(name);

export const MOD_VERSION = /^\d{1,9}(?:\.\d{1,9}){1,3}$/;

// Like System.Version of .NET: a part that is missing counts less than 0
export function compareModVersions(a: string, b: string): number {
  const [left, right] = [a.split('.').map(Number), b.split('.').map(Number)];
  for (let i = 0; i < 4; i++) {
    const diff = (left[i] ?? -1) - (right[i] ?? -1);
    if (diff !== 0) return diff;
  }
  return 0;
}

// The check of tModLoader itself: another first number counts as incompatible
export const satisfies = (version: string, reference: ModReference): boolean =>
  reference.version === null || (compareModVersions(version, reference.version) >= 0 && version.split('.')[0] === reference.version.split('.')[0]);

const invalid = (reason: string): AppError => new AppError(422, 'TMOD_INVALID', `The file is not a valid mod for tModLoader: ${reason}.`);

const utf8 = new TextDecoder('utf-8', { fatal: true });

class Cursor {
  private chunk: Buffer = Buffer.alloc(0);
  private chunkStart = 0;
  position = 0;

  constructor(
    private readonly size: number,
    private readonly read: (position: number, length: number) => Promise<Buffer>,
  ) {}

  async bytes(length: number): Promise<Buffer> {
    if (length < 0 || this.position + length > this.size) throw invalid('it ends too early');
    let from = this.position - this.chunkStart;
    if (from < 0 || from + length > this.chunk.length) {
      this.chunk = await this.read(this.position, Math.min(Math.max(length, CHUNK), this.size - this.position));
      if (this.chunk.length < length) throw invalid('it ends too early');
      this.chunkStart = this.position;
      from = 0;
    }
    this.position += length;
    return this.chunk.subarray(from, from + length);
  }

  async byte(): Promise<number> {
    return (await this.bytes(1))[0] as number;
  }

  async int32(): Promise<number> {
    return (await this.bytes(4)).readInt32LE();
  }

  async string(maxBytes: number): Promise<string> {
    let length = 0;
    for (let shift = 0; ; shift += 7) {
      if (shift > 28) throw invalid('a length in it is wrong');
      const part = await this.byte();
      length += (part & 0x7f) * 2 ** shift;
      if (part < 0x80) break;
    }
    if (length > maxBytes) throw invalid('a text in it is too long');
    try {
      return utf8.decode(await this.bytes(length));
    } catch (error) {
      throw error instanceof AppError ? error : invalid('a text in it is damaged');
    }
  }

  async strings(max: number): Promise<string[]> {
    const out: string[] = [];
    for (let item = await this.string(MAX_TEXT_BYTES); item !== ''; item = await this.string(MAX_TEXT_BYTES)) {
      if (out.length >= max) throw invalid('a list in it is too long');
      out.push(item);
    }
    return out;
  }
}

async function readAt(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

// "[c/FF8800:Magic] Storage" is a coloured name; "[i:123]" shows an item
const plainText = (text: string): string =>
  text
    .replace(/\[c\/[0-9a-f]{1,6}:([^\]]*)\]/gi, '$1')
    .replace(/\[[a-z]{1,10}(?:\/[^:\]]*)?:[^\]]*\]/gi, '')
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

function parseReference(text: string): ModReference {
  const [name = '', version, ...rest] = text.split('@');
  if (!isModName(name) || rest.length > 0 || (version !== undefined && !MOD_VERSION.test(version))) throw invalid('the name of a mod it needs is damaged');
  return { name, version: version ?? null };
}

// The tags with a text or a list behind them; every other one stands alone
const TEXTS: ReadonlySet<string> = new Set(['author', 'version', 'homepage', 'description', 'eacPath', 'buildVersion', 'modSource']);
const LISTS: ReadonlySet<string> = new Set(['dllReferences', 'weakReferences', 'sortAfter', 'sortBefore']);

async function readDescription(data: Buffer): Promise<Pick<TmodInfo, 'side' | 'requires' | 'displayName'>> {
  const cursor = new Cursor(data.length, (position, length) => Promise.resolve(data.subarray(position, position + length)));
  const out: Pick<TmodInfo, 'side' | 'requires' | 'displayName'> = { side: 'both', requires: [], displayName: '' };
  for (let tag = await cursor.string(MAX_TEXT_BYTES); tag !== ''; tag = await cursor.string(MAX_TEXT_BYTES)) {
    if (tag === 'modReferences') out.requires = (await cursor.strings(MAX_REFERENCES)).map(parseReference);
    else if (tag === 'displayName') out.displayName = plainText(await cursor.string(MAX_TEXT_BYTES)).slice(0, 100);
    else if (tag === 'side') {
      const side = SIDES[await cursor.byte()];
      if (side === undefined) throw invalid('its side is unknown');
      out.side = side;
    } else if (LISTS.has(tag)) await cursor.strings(10_000);
    else if (TEXTS.has(tag)) await cursor.string(MAX_TEXT_BYTES);
  }
  return out;
}

// `checksum`: also reads the whole file and compares it with the checksum in it. Throws TMOD_INVALID.
export async function readTmod(handle: FileHandle, options: { checksum: boolean }): Promise<TmodInfo> {
  const { size } = await handle.stat();
  const cursor = new Cursor(size, (position, length) => readAt(handle, position, length));
  if ((await cursor.bytes(4)).toString('latin1') !== 'TMOD') throw invalid('it does not begin like one');
  await cursor.string(100);
  const checksum = Buffer.from(await cursor.bytes(20));
  await cursor.bytes(256);
  if ((await cursor.int32()) !== size - cursor.position) throw invalid('it is not complete');
  const dataStart = cursor.position;

  const name = await cursor.string(1000);
  if (!isModName(name)) throw invalid('its internal name is not allowed');
  const version = await cursor.string(100);
  if (!MOD_VERSION.test(version)) throw invalid('its version is not a number');
  const count = await cursor.int32();
  if (count < 0 || count > MAX_FILES) throw invalid('it names too many files');
  let contents = 0;
  let info: { offset: number; length: number; stored: number } | null = null;
  for (let i = 0; i < count; i++) {
    const file = await cursor.string(10_000);
    const [length, stored] = [await cursor.int32(), await cursor.int32()];
    if (length < 0 || stored < 0) throw invalid('a length in it is wrong');
    if (file === 'Info') info = { offset: contents, length, stored };
    contents += stored;
  }
  if (contents > size - cursor.position) throw invalid('it is not complete');
  if (info === null) throw invalid('it has no description');
  if (info.length > MAX_INFO_BYTES || info.stored > MAX_INFO_BYTES) throw invalid('its description is too long');

  if (options.checksum) {
    const hash = createHash('sha1');
    for (let position = dataStart; position < size; ) {
      const part = await readAt(handle, position, Math.min(1024 * 1024, size - position));
      if (part.length === 0) break;
      hash.update(part);
      position += part.length;
    }
    if (!hash.digest().equals(checksum)) throw invalid('its checksum is wrong');
  }

  let data = await readAt(handle, cursor.position + info.offset, info.stored);
  if (info.length !== info.stored) {
    data = await promisify(inflateRaw)(data, { maxOutputLength: Math.max(info.length, 1) }).catch(() => {
      throw invalid('its description is damaged');
    });
  }
  if (data.length !== info.length) throw invalid('its description is damaged');
  const { displayName, ...rest } = await readDescription(data);
  return { name, version, displayName: displayName === '' ? name : displayName, ...rest };
}
