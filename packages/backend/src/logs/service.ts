import { eq } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, opendir, realpath, stat, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { createGunzip } from 'node:zlib';
import type { Db } from '../db/client.js';
import { servers, type Server } from '../db/schema.js';
import type { GameAdapters } from '../games/adapters.js';
import type { LogKind, LogSource } from '../games/types.js';
import { AppError } from '../http/errors.js';
import { readServerText, statServerFile } from '../lib/server-files.js';
import { INSTALL_LOG_FILE } from '../installer/install-log.js';
import { stripAnsi } from '../process/lines.js';
import { loadProperties } from '../properties/store.js';
import { passwordValues } from '../settings/secrets.js';

export const MAX_LOG_FILES = 500;
export const DEFAULT_TAIL_KB = 256;
export const MAX_TAIL_KB = 2048;
// a folder (with those in it) that has more entries than this is only read in part
const MAX_SCANNED = 20_000;
const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;
const MAX_SECRET_FILE_BYTES = 1024 * 1024;
// shorter values would also blank out ordinary words and numbers
const MIN_SECRET_LENGTH = 4;
const MASK = '***';

export interface LogFileInfo {
  // opaque; only valid while the file is listed
  id: string;
  // path inside the server folder, with forward slashes
  name: string;
  kind: LogKind;
  sizeBytes: number;
  modifiedAt: number;
  compressed: boolean;
}

export interface LogFileText {
  file: LogFileInfo;
  text: string;
  // true when the beginning of the file is missing
  truncated: boolean;
}

export interface LogFilesOptions {
  db: Db;
  serversDir: string;
  games: GameAdapters;
  // tests
  maxUnpackedBytes?: number;
}

interface Found extends LogFileInfo {
  file: string;
  root: string;
}

const notFound = (): AppError => new AppError(404, 'LOG_FILE_NOT_FOUND', 'This log file does not exist any more.');
const tooLarge = (): AppError => new AppError(413, 'LOG_FILE_TOO_LARGE', 'The unpacked log is too large to be shown here. It can be downloaded.');

const inside = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
};

// Windows ignores case, and the folder may be written differently than in the list of the game
const samePath = (a: string, b: string): boolean => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

// Log files and crash reports of a server, read-only. Games and mods write these folders, so neither names nor content
// nor links in them are trusted: a client only names an id of the listing, and a link never leads out of the folder.
export class LogFilesService {
  private unpacking: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: LogFilesOptions) {}

  private async server(serverId: string): Promise<Server> {
    const row = (await this.options.db.select().from(servers).where(eq(servers.id, serverId)))[0];
    if (row === undefined) throw new AppError(404, 'SERVER_NOT_FOUND', 'The server was not found.');
    return row;
  }

  private dir(server: Server): string {
    return path.join(this.options.serversDir, server.id);
  }

  private async scan(server: Server): Promise<Found[]> {
    const dir = this.dir(server);
    const sources: LogSource[] = [
      { dir, match: new RegExp(`^${INSTALL_LOG_FILE.replace('.', '\\.')}$`), kind: 'log' },
      ...(this.options.games.forServer(server).logSources?.(server, dir) ?? []),
    ];
    const found = new Map<string, Found>();
    for (const source of sources) {
      const root = await realpath(source.root ?? dir).catch(() => null);
      if (root === null) continue;
      const folder = path.join(root, path.relative(source.root ?? dir, source.dir));
      await this.scanFolder(source, folder, root, source.depth ?? 0, found, { left: MAX_SCANNED });
    }
    return [...found.values()].sort((a, b) => b.modifiedAt - a.modifiedAt || a.name.localeCompare(b.name)).slice(0, MAX_LOG_FILES);
  }

  private async scanFolder(source: LogSource, folder: string, realRoot: string, depth: number, found: Map<string, Found>, budget: { left: number }): Promise<void> {
    // a link in the place of a log folder could lead to other files of the server, such as its settings
    const real = await realpath(folder).catch(() => null);
    if (real === null || !samePath(real, folder) || (real !== realRoot && !inside(realRoot, real))) return;
    const entries = await opendir(real).catch(() => null);
    if (entries === null) return;
    const folders: string[] = [];
    for await (const entry of entries) {
      if (--budget.left < 0) break;
      const file = path.join(real, entry.name);
      if (entry.isDirectory()) {
        if (depth > 0) folders.push(file);
        continue;
      }
      if (!entry.isFile() || !source.match.test(entry.name)) continue;
      const stats = await lstat(file).catch(() => null);
      if (stats === null || !stats.isFile()) continue;
      const name = path.relative(realRoot, file).split(path.sep).join('/');
      const id = createHash('sha256').update(`${source.kind}\0${name}`).digest('base64url').slice(0, 24);
      found.set(file, { id, name, kind: source.kind, sizeBytes: stats.size, modifiedAt: Math.round(stats.mtimeMs), compressed: /\.gz$/i.test(entry.name), file, root: realRoot });
    }
    for (const inner of folders) await this.scanFolder(source, inner, realRoot, depth - 1, found, budget);
  }

  private static info({ id, name, kind, sizeBytes, modifiedAt, compressed }: Found): LogFileInfo {
    return { id, name, kind, sizeBytes, modifiedAt, compressed };
  }

  async list(serverId: string): Promise<LogFileInfo[]> {
    return (await this.scan(await this.server(serverId))).map((file) => LogFilesService.info(file));
  }

  // Opens a listed file without following a link, and makes sure that what was opened still lies in its folder
  private async open(server: Server, logId: string): Promise<{ found: Found; handle: FileHandle; stats: Stats }> {
    const found = (await this.scan(server)).find((file) => file.id === logId);
    if (found === undefined) throw notFound();
    // O_NONBLOCK: a pipe put in place of the file must not hang the request. Windows knows neither flag.
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const handle = await open(found.file, flags).catch(() => {
      throw notFound();
    });
    try {
      const stats = await handle.stat();
      const real = await realpath(found.file);
      const now = await stat(real);
      if (!stats.isFile() || !samePath(real, found.file) || !inside(found.root, real) || now.ino !== stats.ino || now.dev !== stats.dev) throw notFound();
      return { found, handle, stats };
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error instanceof AppError ? error : notFound();
    }
  }

  async read(serverId: string, logId: string, tailKb = DEFAULT_TAIL_KB): Promise<LogFileText> {
    const server = await this.server(serverId);
    const limit = tailKb * 1024;
    const { found, handle, stats } = await this.open(server, logId);
    let tail: { data: Buffer; truncated: boolean };
    try {
      tail = found.compressed ? await this.unpackTail(handle, limit) : await readTail(handle, stats.size, limit);
    } finally {
      await handle.close().catch(() => undefined);
    }
    const text = cleanText(tail.truncated ? cutToLine(tail.data) : tail.data);
    return { file: LogFilesService.info(found), text: mask(text, await this.secrets(server)), truncated: tail.truncated };
  }

  // the file as it is; the caller sends the stream and thereby closes it
  async download(serverId: string, logId: string): Promise<{ file: LogFileInfo; size: number; stream: Readable | null }> {
    const { found, handle, stats } = await this.open(await this.server(serverId), logId);
    if (stats.size === 0) {
      await handle.close();
      return { file: LogFilesService.info(found), size: 0, stream: null };
    }
    // a log that grows during the download ends where it ended at the start, as the Content-Length says
    return { file: LogFilesService.info(found), size: stats.size, stream: handle.createReadStream({ start: 0, end: stats.size - 1 }) };
  }

  // One archive at a time, with a limit on the unpacked size: a tiny file can unpack to terabytes
  private unpackTail(handle: FileHandle, limit: number): Promise<{ data: Buffer; truncated: boolean }> {
    const run = this.unpacking.then(() => gunzipTail(handle, limit, this.options.maxUnpackedBytes ?? MAX_UNPACKED_BYTES));
    this.unpacking = run.catch(() => undefined);
    return run;
  }

  // The passwords of this server as far as WorldFoundry knows them: its settings and the settings files of the game
  private async secrets(server: Server): Promise<string[]> {
    const dir = this.dir(server);
    const files: Array<{ file: string; root?: string }> = [{ file: path.join(dir, 'server.properties') }, ...(this.options.games.forServer(server).configFiles?.(server, dir) ?? [])];
    const values = new Set(passwordValues(server.gameSettings));
    for (const { file, root = dir } of files) {
      for (const value of passwordsInText(await readServerText(root, file, { maxBytes: MAX_SECRET_FILE_BYTES }).catch(() => ''))) values.add(value);
    }
    // server.properties escapes some characters ("a\!b"), the log shows the value itself
    const properties = await statServerFile(dir, path.join(dir, 'server.properties')).catch(() => null);
    if (properties?.isFile() === true && properties.size <= MAX_SECRET_FILE_BYTES) {
      const loaded = await loadProperties(dir).catch(() => null);
      for (const { key, value } of loaded?.doc.pairs() ?? []) if (/password$/i.test(key)) values.add(value);
    }
    return [...values].filter((value) => value.length >= MIN_SECRET_LENGTH).sort((a, b) => b.length - a.length);
  }
}

// "rcon.password=…", "ServerAdminPassword=…", AdminPassword="…" inside one line, <property name="ServerPassword" value="…"/>
export function passwordsInText(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/[\w.-]{0,60}password"?[ \t]{0,10}[=:][ \t]{0,10}(?:"([^"\r\n]{0,200})"|([^",\r\n)]{0,200}))/gi)) found.push((match[1] ?? match[2] ?? '').trim());
  for (const match of text.matchAll(/name="[\w.-]{0,60}password"[ \t]{1,40}value="([^"\r\n]{0,200})"/gi)) found.push(match[1] as string);
  return found.filter((value) => value !== '');
}

function mask(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) result = result.replaceAll(secret, MASK);
  return result;
}

async function readTail(handle: FileHandle, size: number, limit: number): Promise<{ data: Buffer; truncated: boolean }> {
  const length = Math.min(size, limit);
  const data = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(data, done, length - done, size - length + done);
    // the file became shorter (the game started a new log)
    if (bytesRead === 0) break;
    done += bytesRead;
  }
  return { data: data.subarray(0, done), truncated: size > length };
}

async function gunzipTail(handle: FileHandle, limit: number, maxUnpacked: number): Promise<{ data: Buffer; truncated: boolean }> {
  const source = handle.createReadStream({ autoClose: false });
  const gunzip = createGunzip();
  source.on('error', (error) => gunzip.destroy(error));
  source.pipe(gunzip);
  const chunks: Buffer[] = [];
  let kept = 0;
  let total = 0;
  try {
    for await (const chunk of gunzip as AsyncIterable<Buffer>) {
      total += chunk.length;
      if (total > maxUnpacked) throw tooLarge();
      chunks.push(chunk);
      kept += chunk.length;
      while (chunks[0] !== undefined && kept - chunks[0].length >= limit) kept -= (chunks.shift() as Buffer).length;
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    // a log that was cut off by a crash still shows what could be unpacked
    if (total === 0) throw new AppError(422, 'LOG_FILE_DAMAGED', 'The packed log is damaged and cannot be shown.');
  } finally {
    source.destroy();
    gunzip.destroy();
  }
  const data = Buffer.concat(chunks);
  return { data: data.subarray(Math.max(0, data.length - limit)), truncated: total > limit };
}

// Starts at the first whole line. A single line longer than the limit at least starts at a whole character.
function cutToLine(data: Buffer): Buffer {
  const newline = data.indexOf(0x0a);
  if (newline >= 0 && newline < data.length - 1) return data.subarray(newline + 1);
  let start = 0;
  while (start < 3 && start < data.length && ((data[start] as number) & 0xc0) === 0x80) start++;
  return data.subarray(start);
}

const cleanText = (data: Buffer): string => {
  const text = data.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  return text
    .split('\n')
    .map((line) => stripAnsi(line).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ''))
    .join('\n');
};
