import { eq } from 'drizzle-orm';
import { isUtf8 } from 'node:buffer';
import path from 'node:path';
import type { Db } from '../db/client.js';
import { servers, type Server } from '../db/schema.js';
import type { EventBus } from '../events/bus.js';
import { AppError } from '../http/errors.js';
import type { KeyedLock } from '../lib/keyed-lock.js';
import { openServerFile, readServerFile, statServerFile, writeServerFile } from '../lib/server-files.js';
import type { ServerRuntimeGuard } from '../mods/runtime-guard.js';
import type { GameAdapters } from './adapters.js';
import { unreadableConfig } from './setting-key.js';
import type { ConfigFile } from './types.js';

export const MAX_CONFIG_BYTES = 1024 * 1024;

export interface ConfigFileInfo {
  key: string;
  label: string;
  description: string;
  path: string;
  format: ConfigFile['format'];
  exists: boolean;
  sizeBytes: number;
}

export interface ConfigFileText {
  file: ConfigFileInfo;
  text: string;
}

export interface ConfigFilesOptions {
  db: Db;
  serversDir: string;
  lock: KeyedLock;
  bus: EventBus;
  games: GameAdapters;
  guard: ServerRuntimeGuard;
}

type TextEncoding = 'utf8' | 'utf8-bom' | 'utf16le' | 'utf16be' | 'windows-1252';

// Unreal writes an ini file as UTF-16 with a byte order mark as soon as it holds a character outside of ASCII
function encodingOf(head: Buffer): TextEncoding {
  if (head[0] === 0xff && head[1] === 0xfe) return 'utf16le';
  if (head[0] === 0xfe && head[1] === 0xff) return 'utf16be';
  if (head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) return 'utf8-bom';
  return 'utf8';
}

const decode = (bytes: Buffer): string => {
  const encoding = encodingOf(bytes);
  // the decoder removes the byte order mark
  return new TextDecoder(encoding === 'utf16le' ? 'utf-16le' : encoding === 'utf16be' ? 'utf-16be' : 'utf-8').decode(bytes);
};

// The byte of each character of Windows-1252, asked from the decoder: it gives every byte a character of its own, also the
// five that the encoding leaves undefined.
const windows1252 = new Map(Array.from({ length: 256 }, (_, byte) => [new TextDecoder('windows-1252').decode(Uint8Array.of(byte)), byte]));

// the first character Windows-1252 does not have
export const notInWindows1252 = (text: string): string | null => {
  for (const character of text) if (!windows1252.has(character)) return character;
  return null;
};

// With 'windows-1252' the text must have no other characters (notInWindows1252)
export function encodeConfig(text: string, encoding: TextEncoding): Buffer {
  if (encoding === 'windows-1252') return Buffer.from(Array.from(text, (character) => windows1252.get(character) ?? 0x3f));
  if (encoding === 'utf8') return Buffer.from(text, 'utf8');
  if (encoding === 'utf8-bom') return Buffer.from(`\ufeff${text}`, 'utf8');
  const bytes = Buffer.from(`\ufeff${text}`, 'utf16le');
  return encoding === 'utf16be' ? bytes.swap16() : bytes;
}

// the encoding of a file that is about to be replaced; a new one is plain UTF-8
async function existingEncoding(root: string, file: string): Promise<TextEncoding> {
  const opened = await openServerFile(root, file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (opened === null) return 'utf8';
  const { handle } = opened;
  try {
    const head = Buffer.alloc(3);
    const { bytesRead } = await handle.read(head, 0, 3, 0);
    return encodingOf(head.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

export interface ConfigText {
  // without a byte order mark
  text: string;
  // to write it back in
  encoding: TextEncoding;
}

// Bytes that are no UTF-8 come from an old editor, or a program that writes its own old encoding, and are read as
// Windows-1252. `name`: for the message when it is no text
export function decodeConfig(bytes: Buffer, name: string): ConfigText {
  const encoding = encodingOf(bytes);
  const content = encoding === 'utf8-bom' ? bytes.subarray(3) : bytes;
  const old = (encoding === 'utf8' || encoding === 'utf8-bom') && !isUtf8(content);
  const text = old ? new TextDecoder('windows-1252').decode(content) : decode(bytes);
  // UTF-16 without its mark, UTF-32 or no text at all
  if (text.includes('\u0000')) throw unreadableConfig(name, 'it is not saved as UTF-8 text');
  return { text, encoding: old && encoding === 'utf8' ? 'windows-1252' : encoding };
}

// A settings file for the code that writes values of WorldFoundry into it; a missing one is empty. Windows-1252 is
// written back as UTF-8: the games read a file without a byte order mark as UTF-8, and the values of WorldFoundry must
// arrive.
export async function readConfigText(root: string, file: string): Promise<ConfigText> {
  const bytes = await readServerFile(root, file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return Buffer.alloc(0);
    throw error;
  });
  const { text, encoding } = decodeConfig(bytes, path.basename(file));
  return { text, encoding: encoding === 'windows-1252' ? 'utf8' : encoding };
}

export const writeConfigText = (root: string, file: string, { text, encoding }: ConfigText): Promise<void> => writeServerFile(root, file, encodeConfig(text, encoding));

// UTF-8 without a byte order mark, for games that do not need the mark or would take it for a part of the first line (Java)
export const writePlainConfigText = (root: string, file: string, text: string): Promise<void> => writeServerFile(root, file, text);

// The settings files of a game as plain text. Writing needs the server stopped: the game reads them at start and may
// write them back while it runs.
export class ConfigFilesService {
  constructor(private readonly options: ConfigFilesOptions) {}

  private async server(serverId: string): Promise<Server> {
    const row = (await this.options.db.select().from(servers).where(eq(servers.id, serverId)))[0];
    if (row === undefined) throw new AppError(404, 'SERVER_NOT_FOUND', 'The server was not found.');
    return row;
  }

  private files(server: Server): ConfigFile[] {
    const adapter = this.options.games.forServer(server);
    return adapter.configFiles?.(server, path.join(this.options.serversDir, server.id)) ?? [];
  }

  private root(server: Server, file: ConfigFile): string {
    return file.root ?? path.join(this.options.serversDir, server.id);
  }

  private async info(server: Server, file: ConfigFile): Promise<ConfigFileInfo> {
    // a file that leads outside is listed, so opening it says what is wrong
    const stats = await statServerFile(this.root(server, file), file.file).catch((error: unknown) => (error instanceof AppError ? { isFile: () => true, size: 0 } : null));
    return { key: file.key, label: file.label, description: file.description, path: file.display, format: file.format, exists: stats?.isFile() === true, sizeBytes: stats?.size ?? 0 };
  }

  private find(server: Server, key: string): ConfigFile {
    const file = this.files(server).find((entry) => entry.key === key);
    if (file === undefined) throw new AppError(404, 'CONFIG_FILE_NOT_FOUND', 'This settings file does not exist for the server.');
    return file;
  }

  async list(serverId: string): Promise<ConfigFileInfo[]> {
    const server = await this.server(serverId);
    return Promise.all(this.files(server).map((file) => this.info(server, file)));
  }

  async read(serverId: string, key: string): Promise<ConfigFileText> {
    const server = await this.server(serverId);
    const file = this.find(server, key);
    const info = await this.info(server, file);
    // the limit counts while reading: a running server may still write to the file
    const bytes = info.exists
      ? await readServerFile(this.root(server, file), file.file, { maxBytes: MAX_CONFIG_BYTES }).catch((error: unknown) => {
          if (error instanceof AppError && error.code === 'SERVER_FILE_TOO_LARGE') throw new AppError(413, 'CONFIG_FILE_TOO_LARGE', 'The file is too large to be edited here.');
          throw error;
        })
      : null;
    const text = bytes === null ? '' : decode(bytes);
    return { file: info, text };
  }

  async write(serverId: string, key: string, input: string): Promise<ConfigFileText> {
    const text = input.replace(/^\ufeff/, '');
    if (text.includes('\u0000')) throw new AppError(422, 'CONFIG_FILE_INVALID', 'The text contains invalid characters.');
    const running = (): AppError => new AppError(409, 'SERVER_RUNNING', 'The server is running. Please stop it before changing its settings files.');
    if (this.options.guard.isRunning(serverId)) throw running();
    return this.options.lock.run(serverId, async () => {
      if (this.options.guard.isRunning(serverId)) throw running();
      const server = await this.server(serverId);
      const file = this.find(server, key);
      const adapter = this.options.games.forServer(server);
      // the size in the encoding of the file counts, so everything that is saved can be opened again
      const bytes = encodeConfig(text, await existingEncoding(this.root(server, file), file.file));
      if (bytes.length > MAX_CONFIG_BYTES) throw new AppError(413, 'CONFIG_FILE_TOO_LARGE', 'The text is too large.');
      const others = await this.options.db.select().from(servers);
      const columns = (await adapter.checkConfig?.(server, file, text, others)) ?? {};
      await writeServerFile(this.root(server, file), file.file, bytes);
      if (Object.keys(columns).length > 0) {
        await this.options.db.transaction((tx) => tx.update(servers).set({ ...columns, updatedAt: new Date() }).where(eq(servers.id, serverId)));
        this.options.bus.emit({ type: 'server.changed', serverId, reason: 'updated' });
      }
      return { file: await this.info(server, file), text };
    });
  }
}
