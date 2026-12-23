import { eq } from 'drizzle-orm';
import { readdir, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { resolveEntry } from '../archive/safe-path.js';
import { zipDirectory, readZipFile } from '../archive/zip-read.js';
import { extractZip } from '../archive/zip.js';
import type { Db } from '../db/client.js';
import { servers, type Server } from '../db/schema.js';
import { AppError } from '../http/errors.js';
import { allowedImageUrl } from '../lib/images.js';
import type { KeyedLock } from '../lib/keyed-lock.js';
import { copyServerFile, readServerText, removeFromServer, statServerFile, writeServerFile } from '../lib/server-files.js';
import { downloadToTmp } from '../mods/downloader.js';
import type { ServerRuntimeGuard } from '../mods/runtime-guard.js';
import { bepinexInstalled, isForeignLoader, thunderstoreProfile, type ThunderstoreProfile } from './thunderstore-profiles.js';

// Mods of Valheim and V Rising from Thunderstore (thunderstore.io, the source of r2modman and the Thunderstore Mod
// Manager). Almost every mod is a BepInEx plugin and depends on the BepInEx pack of its game, which is installed into
// the program folder like any other package. Packages carry no checksum; a download is checked for its host, the zip
// format and its manifest.
export const THUNDERSTORE = 'https://thunderstore.io';
const DOWNLOAD_HOSTS = ['thunderstore.io', 'ccdn.thunderstore.io', 'gcdn.thunderstore.io'];
const MANIFEST = '.worldfoundry-thunderstore.json';
export const PAGE_SIZE = 20;
const MAX_PACKAGES = 150;
const PART = /^[A-Za-z0-9_]{1,128}$/;
const VERSION = /^\d+\.\d+\.\d+$/;
// tools for players, not mods: they cannot run on a server
const NOT_MODS = new Set(['ebkr-r2modman', 'Thunderstore-Thunderstore_Mod_Manager']);
// files of a package that only describe it
const META_FILES = new Set(['manifest.json', 'icon.png', 'readme.md', 'changelog.md', 'license', 'license.md', 'license.txt']);

export const ORDERINGS = ['most-downloaded', 'last-updated', 'newest', 'top-rated'] as const;
export type Ordering = (typeof ORDERINGS)[number];

const VersionSchema = z.object({
  namespace: z.string(),
  name: z.string(),
  version_number: z.string(),
  full_name: z.string(),
  description: z.string().default(''),
  icon: z.string().nullish(),
  dependencies: z.array(z.string()).default([]),
  download_url: z.string(),
});
const PackageSchema = z.object({
  namespace: z.string(),
  name: z.string(),
  full_name: z.string(),
  is_deprecated: z.boolean().default(false),
  latest: VersionSchema,
});
export type ThunderstorePackage = z.infer<typeof PackageSchema>;

const ListingSchema = z.object({
  count: z.number(),
  results: z.array(
    z.object({
      namespace: z.string(),
      name: z.string(),
      description: z.string().nullish(),
      icon_url: z.string().nullish(),
      download_count: z.number().default(0),
      is_deprecated: z.boolean().default(false),
      categories: z.array(z.object({ slug: z.string(), name: z.string() })).default([]),
    }),
  ),
});
export type ThunderstoreListing = z.infer<typeof ListingSchema>;

export interface ThunderstoreApi {
  search(community: string, query: string, ordering: Ordering, page: number): Promise<ThunderstoreListing>;
  // the package with its newest version
  package(namespace: string, name: string): Promise<ThunderstorePackage>;
}

export class ThunderstoreClient implements ThunderstoreApi {
  constructor(
    private readonly fetchFn: typeof fetch = fetch,
    private readonly userAgent = 'WorldFoundry',
  ) {}

  private async get<T>(url: string, schema: z.ZodType<T>, notFound: () => AppError): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchFn(url, { headers: { Accept: 'application/json', 'User-Agent': this.userAgent }, signal: AbortSignal.timeout(20_000) });
    } catch {
      throw new AppError(502, 'UPSTREAM_UNREACHABLE', 'Thunderstore cannot be reached. Please check the internet connection.', undefined, { host: 'thunderstore.io' });
    }
    if (response.status === 404) throw notFound();
    if (!response.ok) throw new AppError(502, 'UPSTREAM_ERROR', `Thunderstore responded with HTTP ${response.status}.`, undefined, { host: 'thunderstore.io', status: response.status });
    const parsed = schema.safeParse(await response.json().catch(() => null));
    if (!parsed.success) throw new AppError(502, 'UPSTREAM_INVALID', 'Thunderstore returned data in an unexpected format.', undefined, { host: 'thunderstore.io' });
    return parsed.data;
  }

  search(community: string, query: string, ordering: Ordering, page: number): Promise<ThunderstoreListing> {
    const url = new URL(`${THUNDERSTORE}/api/cyberstorm/listing/${encodeURIComponent(community)}/`);
    url.searchParams.set('q', query.trim());
    url.searchParams.set('ordering', ordering);
    url.searchParams.set('page', String(page));
    url.searchParams.set('deprecated', 'False');
    url.searchParams.set('nsfw', 'False');
    // page 2 of a search with fewer hits is a 404; that is an empty page, not a missing package
    return this.get(url.href, ListingSchema, () => new AppError(404, 'THUNDERSTORE_PAGE_NOT_FOUND', 'There are no more results.'));
  }

  package(namespace: string, name: string): Promise<ThunderstorePackage> {
    return this.get(`${THUNDERSTORE}/api/experimental/package/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}/`, PackageSchema, () => notFoundPackage(`${namespace}-${name}`));
  }
}

const notFoundPackage = (fullName: string): AppError =>
  new AppError(404, 'THUNDERSTORE_PACKAGE_NOT_FOUND', `The package "${fullName}" was not found on Thunderstore.`, undefined, { name: fullName });

// "Namespace-Name-1.2.3" (a dependency) or "Namespace-Name" (a package)
export function parseReference(value: string): { namespace: string; name: string; version: string | null } | null {
  const parts = value.split('-');
  if (parts.length < 2 || parts.length > 3) return null;
  const [namespace, name, version] = parts as [string, string, string | undefined];
  if (!PART.test(namespace) || !PART.test(name)) return null;
  if (version !== undefined && !VERSION.test(version)) return null;
  return { namespace, name, version: version ?? null };
}

export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export interface InstalledPackage {
  // Namespace-Name
  fullName: string;
  name: string;
  version: string;
  // installed because another package needs it
  dependency: boolean;
  // Namespace-Name of the packages it needs, with the version it asked for
  requires: Record<string, string>;
  // files and folders it put into the server folder (relative to it); removed with the package. Configs stay.
  paths: string[];
  // Its files were being changed and that did not end: not all of them are there. `paths` names what may be left.
  incomplete?: boolean;
}

export interface ThunderstoreView {
  mods: InstalledPackage[];
  bepinex: boolean;
}

export interface ThunderstoreHit {
  fullName: string;
  name: string;
  owner: string;
  summary: string;
  icon: string | null;
  downloads: number;
  // Thunderstore's own labels: does the mod belong on the server, on the players' computers or both
  serverSide: boolean;
  clientSide: boolean;
  installed: boolean;
}

// Every file below `from`, relative to it
async function listFiles(from: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(path.join(from, prefix), { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : path.join(prefix, entry.name);
    if (entry.isDirectory()) out.push(...(await listFiles(from, rel)));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

// What a package puts into the program folder, worked out before anything changes there. Targets and paths are relative
// to it; `paths` is what InstalledPackage.paths records.
interface Placement {
  files: Array<{ source: string; target: string }>;
  paths: string[];
}

// BepInEx/config/...: a file that already exists there is kept (the user may have changed it), and none is ever removed
const isConfig = (target: string): boolean => {
  const [first, second] = target.split(path.sep);
  return first?.toLowerCase() === 'bepinex' && second?.toLowerCase() === 'config';
};

// BepInExPack_<game>/ holds BepInEx/, winhttp.dll and doorstop_config.ini for the program folder; for Valheim also
// doorstop_libs/, for V Rising dotnet/
async function loaderPlacement(from: string, folder: string): Promise<Placement> {
  const content = path.join(from, folder);
  if ((await stat(content).catch(() => null))?.isDirectory() !== true) throw new AppError(502, 'DOWNLOAD_INVALID_FILE', 'The BepInEx pack has an unexpected layout.', undefined, { name: folder });
  const names = await listFiles(content);
  return { files: names.map((rel) => ({ source: path.join(content, rel), target: rel })), paths: names.filter((rel) => !isConfig(rel)) };
}

// The layout r2modman uses for BepInEx games: plugins/, patchers/ and monomod/ into a folder of the package, config/
// into BepInEx/config, a BepInEx/ folder over the server's, and loose files into the package's plugin folder
async function pluginPlacement(from: string, key: string): Promise<Placement> {
  const files: Placement['files'] = [];
  const paths = new Set<string>();
  const own = (folder: string): string => path.join('BepInEx', folder, key);
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const lower = entry.name.toLowerCase();
    const source = path.join(from, entry.name);
    if (entry.isFile()) {
      if (META_FILES.has(lower)) continue;
      files.push({ source, target: path.join(own('plugins'), entry.name) });
      paths.add(own('plugins'));
    } else if (entry.isDirectory()) {
      const names = await listFiles(source);
      const to = (target: string): Placement['files'] => names.map((rel) => ({ source: path.join(source, rel), target: path.join(target, rel) }));
      if (['plugins', 'patchers', 'monomod'].includes(lower)) {
        files.push(...to(own(lower)));
        paths.add(own(lower));
      } else if (lower === 'config') {
        files.push(...to(path.join('BepInEx', 'config')));
      } else if (lower === 'bepinex') {
        const over = to('BepInEx');
        files.push(...over);
        for (const { target } of over) if (!isConfig(target)) paths.add(target);
      } else {
        // any other folder (assets, translations ...) goes next to the plugin
        files.push(...to(path.join(own('plugins'), entry.name)));
        paths.add(own('plugins'));
      }
    }
  }
  return { files, paths: [...paths] };
}

export class ThunderstoreService {
  constructor(
    private readonly options: { db: Db; serversDir: string; lock: KeyedLock; guard: ServerRuntimeGuard; api: ThunderstoreApi; fetch?: typeof fetch },
  ) {}

  private async server(serverId: string): Promise<{ server: Server; profile: ThunderstoreProfile }> {
    const row = (await this.options.db.select().from(servers).where(eq(servers.id, serverId)))[0];
    if (row === undefined) throw new AppError(404, 'SERVER_NOT_FOUND', 'The server was not found.');
    const profile = thunderstoreProfile(row.game);
    if (profile === null) throw new AppError(409, 'GAME_FEATURE_UNSUPPORTED', 'Thunderstore mods are not available for servers of this game.', undefined, { game: row.game });
    return { server: row, profile };
  }

  // the folder of the program; its parent is the server folder
  private root(server: Server, profile: ThunderstoreProfile): string {
    return path.join(this.options.serversDir, server.id, profile.programFolder);
  }

  private async manifest(root: string): Promise<Map<string, InstalledPackage>> {
    const text = await readServerText(path.dirname(root), path.join(root, MANIFEST), { missing: '{}' });
    try {
      const parsed = JSON.parse(text) as { mods?: InstalledPackage[] };
      return new Map((parsed.mods ?? []).map((mod) => [mod.fullName, mod]));
    } catch {
      return new Map();
    }
  }

  private async saveManifest(root: string, mods: Map<string, InstalledPackage>): Promise<void> {
    await writeServerFile(path.dirname(root), path.join(root, MANIFEST), `${JSON.stringify({ format: 1, mods: [...mods.values()].sort((a, b) => a.fullName.localeCompare(b.fullName)) }, null, 2)}\n`);
  }

  async list(serverId: string): Promise<ThunderstoreView> {
    const { server, profile } = await this.server(serverId);
    const root = this.root(server, profile);
    return {
      mods: [...(await this.manifest(root)).values()].sort((a, b) => Number(a.dependency) - Number(b.dependency) || a.name.localeCompare(b.name)),
      bepinex: await bepinexInstalled(profile, path.join(this.options.serversDir, server.id)),
    };
  }

  async search(serverId: string, query: string, ordering: Ordering, offset: number): Promise<{ hits: ThunderstoreHit[]; total: number; offset: number; limit: number }> {
    const { server, profile } = await this.server(serverId);
    const installed = await this.manifest(this.root(server, profile));
    const page = Math.floor(offset / PAGE_SIZE) + 1;
    let listing: ThunderstoreListing;
    try {
      listing = await this.options.api.search(profile.community, query, ordering, page);
    } catch (error) {
      if (error instanceof AppError && error.code === 'THUNDERSTORE_PAGE_NOT_FOUND') return { hits: [], total: 0, offset, limit: PAGE_SIZE };
      throw error;
    }
    return {
      hits: listing.results
        .filter((hit) => !hit.is_deprecated && !NOT_MODS.has(`${hit.namespace}-${hit.name}`))
        .map((hit) => {
          const slugs = new Set(hit.categories.map((category) => category.slug));
          const fullName = `${hit.namespace}-${hit.name}`;
          return {
            fullName,
            name: hit.name.replaceAll('_', ' '),
            owner: hit.namespace,
            summary: hit.description ?? '',
            icon: allowedImageUrl(hit.icon_url),
            downloads: hit.download_count,
            serverSide: slugs.has(profile.categories.server),
            clientSide: slugs.has(profile.categories.client),
            installed: installed.has(fullName) && installed.get(fullName)?.incomplete !== true,
          };
        }),
      total: listing.count,
      offset: (page - 1) * PAGE_SIZE,
      limit: PAGE_SIZE,
    };
  }

  private assertStopped(serverId: string): void {
    if (this.options.guard.isRunning(serverId)) throw new AppError(409, 'SERVER_RUNNING', 'The server is running. Please stop it before changing its mods.');
  }

  // Installs a package with every dependency that is missing or older than asked for. A modpack is a package that only
  // has dependencies, so it installs the same way.
  async install(serverId: string, fullName: string): Promise<{ installed: InstalledPackage[] }> {
    const wanted = parseReference(fullName);
    if (wanted === null || wanted.version !== null) throw new AppError(422, 'THUNDERSTORE_PACKAGE_INVALID', 'Invalid package name.');
    if (NOT_MODS.has(fullName)) throw new AppError(422, 'THUNDERSTORE_NOT_A_MOD', 'This package is a program for players, not a server mod.');
    this.assertStopped(serverId);
    return this.options.lock.run(serverId, async () => {
      this.assertStopped(serverId);
      const { server, profile } = await this.server(serverId);
      const root = this.root(server, profile);
      const installed = await this.manifest(root);
      const current = installed.get(fullName);
      if (current !== undefined && !current.dependency && current.incomplete !== true) throw new AppError(409, 'MOD_ALREADY_INSTALLED', 'This mod is already installed.', undefined, { name: current.name });

      const plan = new Map<string, { pkg: ThunderstorePackage; dependency: boolean }>();
      const queue: Array<{ namespace: string; name: string; minimum: string | null; dependency: boolean }> = [{ namespace: wanted.namespace, name: wanted.name, minimum: null, dependency: false }];
      while (queue.length > 0) {
        const next = queue.shift() as (typeof queue)[number];
        const key = `${next.namespace}-${next.name}`;
        if (plan.has(key)) continue;
        const have = installed.get(key);
        if (next.dependency && have !== undefined && have.incomplete !== true && (next.minimum === null || compareVersions(have.version, next.minimum) >= 0)) continue;
        if (isForeignLoader(profile, key)) throw new AppError(422, 'THUNDERSTORE_WRONG_LOADER', `"${key}" is the BepInEx pack of another game, so this mod does not work on this server.`, undefined, { name: key });
        if (plan.size >= MAX_PACKAGES) throw new AppError(422, 'THUNDERSTORE_TOO_MANY', 'The mod needs too many dependencies to install them at once.');
        const pkg = await this.options.api.package(next.namespace, next.name);
        if (next.minimum !== null && compareVersions(pkg.latest.version_number, next.minimum) < 0) {
          throw new AppError(422, 'NO_COMPATIBLE_VERSION', `"${pkg.name}" has no version ${next.minimum} or newer.`, undefined, { name: pkg.name });
        }
        plan.set(key, { pkg, dependency: next.dependency && (have === undefined || have.dependency) });
        for (const dep of pkg.latest.dependencies) {
          const ref = parseReference(dep);
          if (ref === null || ref.version === null) continue;
          queue.push({ namespace: ref.namespace, name: ref.name, minimum: ref.version, dependency: true });
        }
      }

      const staging = path.join(path.dirname(root), '.tmp', 'thunderstore');
      // the whole folder: a link in the place of .tmp would lead the download elsewhere
      await removeFromServer(path.dirname(root), path.dirname(staging));
      try {
        // everything is downloaded and checked before the first file of the server changes
        const placements = new Map<string, Placement>();
        for (const [key, { pkg }] of plan) {
          const version = pkg.latest;
          const archive = await downloadToTmp(
            {
              url: version.download_url,
              fileName: `${key}-${version.version_number}.zip`,
              fileKind: 'archive',
              requireZip: true,
              allowedHosts: DOWNLOAD_HOSTS,
            },
            path.join(staging, 'downloads'),
            { fetch: this.options.fetch ?? fetch, allowedHosts: DOWNLOAD_HOSTS, timeoutMs: 10 * 60_000 },
          );
          await this.checkManifest(archive, version.name, version.version_number);
          const into = path.join(staging, 'unpacked', key);
          await extractZip(archive, into, { maxBytes: 2 * 1024 * 1024 * 1024, maxEntries: 50_000 });
          placements.set(key, key === profile.loader ? await loaderPlacement(into, profile.loaderFolder) : await pluginPlacement(into, key));
        }
        // the BepInEx pack first: the plugin folders of the others live inside it
        const order = [...placements.keys()].sort((a, b) => Number(b === profile.loader) - Number(a === profile.loader));
        for (const key of order) {
          const entry = plan.get(key) as { pkg: ThunderstorePackage; dependency: boolean };
          const placement = placements.get(key) as Placement;
          await this.place(root, installed, placement, {
            fullName: key,
            name: entry.pkg.name.replaceAll('_', ' '),
            version: entry.pkg.latest.version_number,
            dependency: entry.dependency,
            requires: Object.fromEntries(
              entry.pkg.latest.dependencies.flatMap((dep) => {
                const ref = parseReference(dep);
                return ref === null || ref.version === null ? [] : [[`${ref.namespace}-${ref.name}`, ref.version]];
              }),
            ),
            paths: placement.paths,
          });
        }
        return { installed: [...plan.keys()].map((key) => installed.get(key) as InstalledPackage) };
      } finally {
        await removeFromServer(path.dirname(root), staging).catch(() => undefined);
        // only when it is empty: others put their downloads there as well
        await rmdir(path.dirname(staging)).catch(() => undefined);
      }
    });
  }

  // Puts one package in the place of its old version. The list on the disk is right at every moment: it names the package
  // as incomplete, with everything that may be there, before its first file changes. When that fails, the package is
  // taken away again; if even that is not possible, it stays listed as incomplete and can be installed again or removed.
  private async place(root: string, installed: Map<string, InstalledPackage>, { files, paths }: Placement, next: InstalledPackage): Promise<void> {
    const serverDir = path.dirname(root);
    const present = async (target: string): Promise<boolean> => (await statServerFile(serverDir, path.join(root, target))) !== null;
    const old = installed.get(next.fullName)?.paths ?? [];
    const wanted: Placement['files'] = [];
    for (const file of files) if (!isConfig(file.target) || !(await present(file.target))) wanted.push(file);
    // what is there already and not part of the old version belongs to the user or another package
    const added: string[] = [];
    for (const entry of paths) {
      if (!(await present(entry))) added.push(entry);
      else for (const { target } of files) if (target.startsWith(entry + path.sep) && !(await present(target))) added.push(target);
    }
    const touched = [...old, ...added];
    installed.set(next.fullName, { ...next, paths: touched, incomplete: true });
    await this.saveManifest(root, installed);
    try {
      await this.removePaths(root, old);
      for (const { source, target } of wanted) await copyServerFile(serverDir, source, path.join(root, target));
      installed.set(next.fullName, next);
      await this.saveManifest(root, installed);
    } catch (error) {
      try {
        await this.removePaths(root, touched);
        installed.delete(next.fullName);
        await this.saveManifest(root, installed);
      } catch {
        // the entry written above stays; what went wrong first is what the user has to know
      }
      throw error;
    }
  }

  // The package's manifest.json must name what was asked for; a wrong or broken download stops here
  private async checkManifest(archive: string, name: string, version: string): Promise<void> {
    const raw = await readZipFile(archive, await zipDirectory(archive), 'manifest.json', 1024 * 1024).catch(() => null);
    let manifest: { name?: unknown; version_number?: unknown } | null = null;
    try {
      manifest = raw === null ? null : (JSON.parse(raw.toString('utf8').replace(/^﻿/, '')) as { name?: unknown; version_number?: unknown });
    } catch {
      manifest = null;
    }
    if (manifest === null || manifest.name !== name || manifest.version_number !== version) {
      throw new AppError(502, 'DOWNLOAD_INVALID_FILE', `The download of "${name}" is not the expected Thunderstore package.`, undefined, { name });
    }
  }

  private async removePaths(root: string, paths: readonly string[]): Promise<void> {
    for (const rel of paths) {
      // a list from an older version can name one
      if (isConfig(rel)) continue;
      // a manifest edited by hand must not reach outside the server folder
      const { target } = resolveEntry(root, rel);
      await removeFromServer(path.dirname(root), target);
    }
  }

  async remove(serverId: string, fullName: string): Promise<{ removed: string }> {
    if (parseReference(fullName) === null) throw new AppError(422, 'THUNDERSTORE_PACKAGE_INVALID', 'Invalid package name.');
    this.assertStopped(serverId);
    return this.options.lock.run(serverId, async () => {
      this.assertStopped(serverId);
      const { server, profile } = await this.server(serverId);
      const root = this.root(server, profile);
      const installed = await this.manifest(root);
      const mod = installed.get(fullName);
      if (mod === undefined) throw new AppError(404, 'MOD_NOT_FOUND', 'The mod was not found.');
      const dependents = [...installed.values()].filter((other) => other.fullName !== fullName && fullName in other.requires);
      if (dependents.length > 0) {
        throw new AppError(409, 'MOD_REQUIRED_BY_OTHERS', `"${mod.name}" is required by other mods: ${dependents.map((other) => other.name).join(', ')}.`, { dependents: dependents.map((other) => ({ id: other.fullName, name: other.name })) }, {
          name: mod.name,
          dependents: dependents.map((other) => other.name).join(', '),
        });
      }
      await this.removePaths(root, mod.paths);
      installed.delete(fullName);
      await this.saveManifest(root, installed);
      return { removed: fullName };
    });
  }
}
