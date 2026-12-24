import { createHash } from 'node:crypto';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { ModConfigFile, ModConfigFormat, ModConfigList, ModConfigText } from '../contract.js';
import type { Db } from '../db/client.js';
import { mods, servers, type Server } from '../db/schema.js';
import { AppError } from '../http/errors.js';
import type { KeyedLock } from '../lib/keyed-lock.js';
import { readHandleLimited } from '../lib/read-limited.js';
import { listServerFolder, openServerFile, realServerPath, REFUSED_REASONS, ServerFileReader, statServerFile, writeServerFile } from '../lib/server-files.js';
import type { ServerRuntimeGuard } from '../mods/runtime-guard.js';
import type { GameAdapters } from './adapters.js';
import { decodeConfig, encodeConfig, MAX_CONFIG_BYTES, notInWindows1252 } from './config-files.js';
import type { ModConfigSource } from './types.js';

// The settings files mods write at the first start of a server. The adapter of a game says where they are
// (GameAdapter.modConfigs); one rule (`placeOf`) decides both what the list shows and which path a request may name.

export const MAX_MOD_CONFIGS = 500;
// a server can fill its folders with anything; a list that ends at one of these limits says so (`truncated`)
const MAX_FOLDER_ENTRIES = 5000;
const MAX_ENTRIES = 20_000;
const MAX_FOLDERS = 2000;
// following a link takes many times longer than reading a name; further ones are left out
const MAX_LINKS = 500;
const MAX_LIST_MS = 3000;
const HEAD_BYTES = 1024;
const MAX_PATH = 1000;

const FORMATS: Readonly<Record<string, ModConfigFormat>> = {
  cfg: 'ini',
  ini: 'ini',
  // HOCON, or whatever a mod takes for one
  conf: 'text',
  toml: 'toml',
  json: 'json',
  json5: 'json',
  jsonc: 'json',
  yml: 'yaml',
  yaml: 'yaml',
  properties: 'properties',
  lua: 'lua',
  xml: 'text',
  txt: 'text',
};

export const ModConfigSaveSchema = z.object({ path: z.string(), text: z.string(), version: z.string() }).strict();
export type ModConfigSave = z.infer<typeof ModConfigSaveSchema>;

export interface ModConfigsOptions {
  db: Db;
  serversDir: string;
  lock: KeyedLock;
  games: GameAdapters;
  guard: ServerRuntimeGuard;
  maxListMs?: number;
}

interface Place {
  source: ModConfigSource;
  // the path inside the folder of the source
  parts: string[];
}

interface OpenServer {
  dir: string;
  sources: ModConfigSource[];
  // the names of the installed mods (Minecraft)
  installed: string[];
}

// One part of a path. Hidden ones (with ".." among them) are never settings of a mod. A ":" names a second content of a
// file on Windows, which also drops dots and spaces at the end, so another name would lead to the same file.
const usableName = (name: string): boolean => name !== '' && !name.startsWith('.') && !/[\\/:\p{Cc}]/u.test(name) && !/[. ]$/.test(name) && Buffer.byteLength(name) <= 255;

function formatOf(source: ModConfigSource, name: string): ModConfigFormat | null {
  const ending = /[^.]\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase();
  if (ending === undefined || !Object.hasOwn(FORMATS, ending)) return null;
  return source.formats?.[ending] ?? FORMATS[ending] ?? null;
}

const accepts = (source: ModConfigSource, parts: readonly string[]): boolean => {
  const name = parts.at(-1) ?? '';
  if (!parts.every(usableName) || formatOf(source, name) === null) return false;
  const depth = parts.length - 1;
  if (source.files !== undefined) return depth === 0 && source.files.includes(name);
  return depth >= (source.minDepth ?? 0) && depth <= (source.maxDepth ?? 0) && source.skip?.test(name) !== true;
};

function placeOf(sources: readonly ModConfigSource[], file: string): Place | null {
  if (file.length > MAX_PATH) return null;
  const names = file.split('/');
  for (const source of sources) {
    const folder = source.folder.split('/');
    if (!folder.every((name, index) => names[index] === name)) continue;
    const parts = names.slice(folder.length);
    if (accepts(source, parts)) return { source, parts };
  }
  return null;
}

const pathOf = ({ source, parts }: Place): string => [source.folder, ...parts].join('/');

const foldName = (name: string): string => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

// The installed mod a file or folder of this name belongs to: equal names, else the longest common beginning, where one
// name is the whole beginning of the other ("create-common" and "Create"). Two mods that fit equally well are no answer.
export function matchInstalled(name: string, installed: readonly string[]): string | null {
  const wanted = foldName(name);
  if (wanted === '') return null;
  let best: { mod: string; folded: string; length: number } | null = null;
  let unsure = false;
  for (const mod of installed) {
    const folded = foldName(mod);
    if (folded === wanted) return mod;
    const length = Math.min(folded.length, wanted.length);
    if (length < 4 || !(folded.startsWith(wanted) || wanted.startsWith(folded)) || length < (best?.length ?? 0)) continue;
    unsure = best?.length === length && (unsure || best.folded !== folded);
    best = { mod, folded, length };
  }
  return unsure ? null : (best?.mod ?? null);
}

const notFound = (): AppError => new AppError(404, 'CONFIG_FILE_NOT_FOUND', 'This settings file does not exist for the server.');
const tooLarge = (): AppError => new AppError(413, 'CONFIG_FILE_TOO_LARGE', 'The file is too large to be edited here.');
const versionOf = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

// names the file system does not take are names of nothing
const MISSING_CODES: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'EINVAL']);
const fileError = (error: unknown, name: string, action: 'read' | 'save'): unknown => {
  if (error instanceof AppError) return error;
  const code = String((error as NodeJS.ErrnoException | null)?.code);
  if (MISSING_CODES.has(code)) return notFound();
  const refused = Object.hasOwn(REFUSED_REASONS, code) ? REFUSED_REASONS[code] : undefined;
  if (refused === undefined) return error;
  const text = `"${name}" could not be ${action === 'read' ? 'read' : 'saved'} (${refused.text}).`;
  return new AppError(409, 'CONFIG_FILE_REFUSED', text, undefined, { name, action, reason: refused.reason }, undefined, { cause: error });
};

// A link inside the server folder can lead to what WorldFoundry keeps there for itself, and to other hidden files
const isHidden = (real: string): boolean => real !== '.' && real.split('/').some((name) => name.startsWith('.'));

// The bytes of a changed text in the encoding of the file. Everything that was not changed must stay as it is, so
// nothing is saved when the encoding cannot carry the old content or the new one.
function encodeChange(text: string, bytes: Buffer, name: string): Buffer {
  const before = decodeConfig(bytes, name);
  if (!encodeConfig(before.text, before.encoding).equals(bytes)) {
    throw new AppError(422, 'CONFIG_FILE_DAMAGED', `"${name}" holds something that cannot be kept as text, and saving it here would damage it. Please change the file with another program.`, undefined, { name });
  }
  const character = before.encoding === 'windows-1252' ? notInWindows1252(text) : null;
  if (character !== null) {
    throw new AppError(422, 'CONFIG_FILE_CHARACTER', `"${name}" is saved in an old encoding (Windows-1252), which does not have the character "${character}". Nothing was saved.`, undefined, { name, character });
  }
  const next = encodeConfig(text, before.encoding);
  // half a character pair, or old characters that by chance make up valid UTF-8
  if (decodeConfig(next, name).text !== text) throw new AppError(422, 'CONFIG_FILE_INVALID', 'The text contains characters that cannot be saved.');
  return next;
}

const byName = (a: string, b: string): number => a.localeCompare(b, 'en') || (a < b ? -1 : 1);

export class ModConfigsService {
  constructor(private readonly options: ModConfigsOptions) {}

  private async open(serverId: string): Promise<OpenServer> {
    const server: Server | undefined = (await this.options.db.select().from(servers).where(eq(servers.id, serverId)))[0];
    if (server === undefined) throw new AppError(404, 'SERVER_NOT_FOUND', 'The server was not found.');
    const dir = path.join(this.options.serversDir, server.id);
    const sources = (await this.options.games.forServer(server).modConfigs?.(server, dir)) ?? [];
    const rows = await this.options.db.select({ name: mods.name }).from(mods).where(eq(mods.serverId, serverId));
    return { dir, sources, installed: rows.map((row) => row.name) };
  }

  private async describe(place: Place, installed: readonly string[], stats: { size: number; mtime: Date }, head: () => Promise<Buffer>): Promise<ModConfigFile> {
    const { source, parts } = place;
    const mod = await source.modOf?.(parts, {
      head: async () => (await head()).toString('utf8').replace(/^\ufeff/, ''),
      installed: (name) => matchInstalled(name, installed),
    });
    return {
      path: pathOf(place),
      name: parts.join('/'),
      mod: mod ?? null,
      format: formatOf(source, parts.at(-1) ?? '') ?? 'text',
      sizeBytes: stats.size,
      modifiedAt: stats.mtime.toISOString(),
      gameSections: [...(source.gameSections ?? [])],
    };
  }

  async list(serverId: string): Promise<ModConfigList> {
    const { dir, sources, installed } = await this.open(serverId);
    const files: ModConfigFile[] = [];
    const reader = new ServerFileReader();
    // a link that leads outside, a pipe or a file that is gone by now is left out, and the rest is shown
    const add = async (place: Place): Promise<void> => {
      const target = path.join(dir, pathOf(place));
      const real = await realServerPath(dir, target).catch(() => null);
      if (real === null || isHidden(real)) return;
      const handle = await reader.open(dir, target).catch(() => null);
      if (handle === null) return;
      try {
        const head = async (): Promise<Buffer> => {
          const buffer = Buffer.alloc(HEAD_BYTES);
          return buffer.subarray(0, (await handle.read(buffer, 0, HEAD_BYTES, 0)).bytesRead);
        };
        files.push(await this.describe(place, installed, await handle.stat(), head));
      } catch {
        // cannot be read
      } finally {
        await handle.close();
      }
    };
    const seen = new Set<string>();
    let entriesLeft = MAX_ENTRIES;
    let foldersLeft = MAX_FOLDERS;
    let linksLeft = MAX_LINKS;
    const end = performance.now() + (this.options.maxListMs ?? MAX_LIST_MS);
    const late = (): boolean => performance.now() >= end;
    let truncated = false;
    try {
      // all folders of one level before those below them: the files at the top matter most
      let level: Place[] = sources.map((source) => ({ source, parts: [] }));
      while (level.length > 0) {
        const below: Place[] = [];
        for (const { source, parts } of level) {
          let found: string[];
          if (source.files !== undefined) found = [...source.files];
          else {
            if (late() || entriesLeft <= 0 || foldersLeft-- <= 0) return { files, truncated: true };
            const folder = path.join(dir, source.folder, ...parts);
            const listed = await listServerFolder(dir, folder, Math.min(MAX_FOLDER_ENTRIES, entriesLeft)).catch(() => null);
            // links can lead to the same folder more than once, or in a circle
            if (listed === null || isHidden(listed.real) || seen.has(listed.real)) continue;
            seen.add(listed.real);
            entriesLeft -= listed.entries.length;
            truncated ||= listed.more;
            found = [];
            for (const entry of listed.entries.sort((a, b) => byName(a.name, b.name))) {
              if (late()) return { files, truncated: true };
              if (!usableName(entry.name)) continue;
              if (entry.isSymbolicLink() && linksLeft-- <= 0) {
                truncated = true;
                continue;
              }
              const isFolder = entry.isSymbolicLink()
                ? (await statServerFile(dir, path.join(folder, entry.name)).catch(() => null))?.isDirectory() === true
                : entry.isDirectory();
              if (!isFolder) found.push(entry.name);
              else if (parts.length < (source.maxDepth ?? 0)) below.push({ source, parts: [...parts, entry.name] });
            }
          }
          for (const name of found) {
            const place = { source, parts: [...parts, name] };
            if (!accepts(source, place.parts) || pathOf(place).length > MAX_PATH) continue;
            if (late() || files.length >= MAX_MOD_CONFIGS) return { files, truncated: true };
            await add(place);
          }
        }
        level = below;
      }
    } finally {
      await reader.close();
    }
    return { files, truncated };
  }

  private async load({ dir, installed }: OpenServer, place: Place): Promise<{ file: ModConfigFile; bytes: Buffer }> {
    const target = path.join(dir, pathOf(place));
    const name = place.parts.join('/');
    const refuse = (error: unknown): never => {
      throw fileError(error, name, 'read');
    };
    if (isHidden(await realServerPath(dir, target).catch(refuse))) throw notFound();
    // a folder can have the name of a settings file
    if ((await statServerFile(dir, target).catch(refuse))?.isDirectory() === true) throw notFound();
    const { handle, stats } = await openServerFile(dir, target).catch(refuse);
    try {
      // the limit counts while reading: a running server may still write to the file
      const bytes = await readHandleLimited(handle, MAX_CONFIG_BYTES, tooLarge);
      const file = await this.describe(place, installed, { size: bytes.length, mtime: stats.mtime }, async () => bytes.subarray(0, HEAD_BYTES));
      return { file, bytes };
    } catch (error) {
      return refuse(error);
    } finally {
      await handle.close();
    }
  }

  private async view(server: OpenServer, place: Place): Promise<ModConfigText> {
    const { file, bytes } = await this.load(server, place);
    return { file, text: decodeConfig(bytes, file.name).text, version: versionOf(bytes) };
  }

  async read(serverId: string, file: string): Promise<ModConfigText> {
    const server = await this.open(serverId);
    const place = placeOf(server.sources, file);
    if (place === null) throw notFound();
    return this.view(server, place);
  }

  // Changes a file that exists, and only while it is still the one the text was made from
  async write(serverId: string, input: ModConfigSave): Promise<ModConfigText> {
    const text = input.text.replace(/^\ufeff/, '');
    if (text.includes('\u0000')) throw new AppError(422, 'CONFIG_FILE_INVALID', 'The text contains invalid characters.');
    const assertStopped = (): void => {
      if (this.options.guard.isRunning(serverId)) throw new AppError(409, 'SERVER_RUNNING', 'The server is running. Please stop it before changing the settings of its mods.');
    };
    assertStopped();
    return this.options.lock.run(serverId, async () => {
      assertStopped();
      const server = await this.open(serverId);
      const place = placeOf(server.sources, input.path);
      if (place === null) throw notFound();
      const { file, bytes } = await this.load(server, place);
      if (versionOf(bytes) !== input.version) throw new AppError(409, 'CONFIG_FILE_CHANGED', 'The file was changed in the meantime. Please load it again.');
      const next = encodeChange(text, bytes, file.name);
      // the size in the encoding of the file counts, so everything that is saved can be opened again
      if (next.length > MAX_CONFIG_BYTES) throw new AppError(413, 'CONFIG_FILE_TOO_LARGE', 'The text is too large.');
      await writeServerFile(server.dir, path.join(server.dir, pathOf(place)), next).catch((error: unknown) => {
        throw fileError(error, file.name, 'save');
      });
      return this.view(server, place);
    });
  }
}
