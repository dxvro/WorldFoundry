import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import type { WorkshopDetails } from '../src/games/zomboid/workshop.js';
import type { InstallerRunner } from '../src/installer/runner.js';

// Mod files of tModLoader made for tests, and a Steam Workshop that hands them out: the answers of Steam, the pages with the
// required items, and SteamCMD as a function in place of a process. Nothing here reaches the network.

export const lengthOf = (value: number): Buffer => {
  const out: number[] = [];
  for (let rest = value; ; rest = Math.floor(rest / 128)) {
    if (rest < 128) return Buffer.from([...out, rest]);
    out.push((rest % 128) + 128);
  }
};
export const text = (value: string | Buffer): Buffer => Buffer.concat([lengthOf(Buffer.byteLength(value)), Buffer.from(value)]);
export const int32 = (value: number): Buffer => {
  const out = Buffer.alloc(4);
  out.writeInt32LE(value);
  return out;
};
const list = (values: readonly string[]): Buffer => Buffer.concat([...values.map(text), text('')]);

export interface TmodSpec {
  name: string;
  version?: string;
  displayName?: string;
  requires?: string[];
  // 1 client, 2 server, 3 nosync; 0 is never written
  side?: number;
  tmlVersion?: string;
  // of the file, to tell two apart
  content?: string;
}

export interface TmodRaw {
  magic?: string;
  checksum?: Buffer;
  dataLength?: number;
  // in place of the whole data
  data?: Buffer;
  info?: Buffer;
  infoLength?: number;
}

export const infoOf = ({ version = '1.0', displayName, requires = [], side = 0 }: TmodSpec): Buffer =>
  Buffer.concat([
    ...(requires.length === 0 ? [] : [text('modReferences'), list(requires), text('sortAfter'), list(requires.map((entry) => entry.split('@')[0] as string))]),
    text('author'),
    text('someone'),
    text('version'),
    text(version),
    ...(displayName === undefined ? [] : [text('displayName'), text(displayName)]),
    text('!hideCode'),
    ...(side === 0 ? [] : [text('side'), Buffer.from([side])]),
    text('buildVersion'),
    text('2026.9.1.0'),
    text(''),
  ]);

export function tmod(spec: TmodSpec, raw: TmodRaw = {}): Buffer {
  const info = raw.info ?? infoOf(spec);
  const packed = deflateRawSync(info);
  const content = Buffer.from(spec.content ?? 'MZ');
  const data =
    raw.data ??
    Buffer.concat([
      text(spec.name),
      text(spec.version ?? '1.0'),
      int32(2),
      text(`${spec.name}.dll`),
      int32(content.length),
      int32(content.length),
      text('Info'),
      int32(raw.infoLength ?? info.length),
      int32(packed.length === info.length ? info.length : packed.length),
      content,
      packed.length === info.length ? info : packed,
    ]);
  return Buffer.concat([
    Buffer.from(raw.magic ?? 'TMOD'),
    text(spec.tmlVersion ?? '2026.9.1.0'),
    raw.checksum ?? createHash('sha1').update(data).digest(),
    Buffer.alloc(256),
    int32(raw.dataLength ?? data.length),
    data,
  ]);
}

interface Item {
  title: string;
  appId: number | null;
  updatedAt: number;
  // by folder: YYYY.M
  files: Record<string, Buffer>;
  required: string[];
}

export class FakeTmlWorkshop {
  readonly items = new Map<string, Item>();
  // every run of SteamCMD, as the ids it was asked for
  readonly downloads: string[][] = [];
  // items SteamCMD does not get, and how often
  readonly failing = new Map<string, number>();
  // called while SteamCMD runs
  during: () => Promise<void> = () => Promise.resolve();
  pageError: Error | null = null;
  readonly pagesRead: string[] = [];

  add(id: string, spec: TmodSpec, options: { required?: string[]; updatedAt?: number; appId?: number | null; files?: Record<string, Buffer> } = {}): void {
    this.items.set(id, {
      title: spec.displayName ?? spec.name,
      appId: options.appId === undefined ? 1281930 : options.appId,
      updatedAt: options.updatedAt ?? 1000,
      files: options.files ?? { '2026.9': tmod(spec) },
      required: options.required ?? [],
    });
  }

  readonly api = {
    details: (ids: readonly string[]): Promise<WorkshopDetails[]> =>
      Promise.resolve(
        ids.map((id) => {
          const item = this.items.get(id);
          return { id, found: item !== undefined, title: item?.title ?? null, previewUrl: null, sizeBytes: 1000, updatedAt: item?.updatedAt ?? null, modIds: [], mapFolders: [], forZomboid: false, appId: item?.appId ?? null };
        }),
      ),
  };

  readonly pages = {
    requiredItems: (id: string): Promise<string[]> => {
      this.pagesRead.push(id);
      return this.pageError === null ? Promise.resolve(this.items.get(id)?.required ?? []) : Promise.reject(this.pageError);
    },
  };

  readonly runner: InstallerRunner = async ({ args, onLine, signal }) => {
    const dir = args[args.indexOf('+force_install_dir') + 1] as string;
    const ids = args.flatMap((arg, index) => (arg === '+workshop_download_item' ? [args[index + 2] as string] : []));
    this.downloads.push(ids);
    onLine('Connecting anonymously to Steam Public...OK');
    await this.during();
    if (signal.aborted) return { exitCode: null, timedOut: false, aborted: true };
    for (const id of ids) {
      onLine(`Downloading item ${id} ...`);
      const fails = this.failing.get(id) ?? 0;
      if (fails > 0) {
        this.failing.set(id, fails - 1);
        onLine(`ERROR! Download item ${id} failed (Failure).`);
        continue;
      }
      const folder = path.join(dir, 'steamapps', 'workshop', 'content', '1281930', id);
      for (const [release, data] of Object.entries(this.items.get(id)?.files ?? {})) {
        await mkdir(path.join(folder, release), { recursive: true });
        await writeFile(path.join(folder, release, 'File.tmod'), data);
      }
      await writeFile(path.join(folder, 'workshop.json'), '{}');
      onLine(`Success. Downloaded item ${id} to "${folder}" (1000 bytes) `);
    }
    return { exitCode: 0, timedOut: false, aborted: false };
  };
}
