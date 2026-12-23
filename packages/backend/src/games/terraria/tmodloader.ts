import { readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { extractTarGz } from '../../archive/tar.js';
import { extractZip } from '../../archive/zip.js';
import { AppError } from '../../http/errors.js';
import { msg } from '../../messages.js';
import { downloadToTmp, fetchAllowed, type HashAlgorithm } from '../../mods/downloader.js';
import type { InstallContext } from '../types.js';

// tModLoader (https://github.com/tModLoader/tModLoader, open source): the Terraria server that can load mods. The newest
// release comes from GitHub, as Steam gives it only to accounts that own Terraria. It is a .NET program and needs the
// runtime of the version it names itself, which comes from Microsoft. The runtime lies inside the program folder
// (server/dotnet, where the start script of tModLoader has it as well): both are replaced in one step, so a program never
// meets a runtime it was not installed with, and nothing is left behind when the server goes back to vanilla.
export const TMODLOADER_RELEASE_URL = 'https://api.github.com/repos/tModLoader/tModLoader/releases/latest';
export const dotnetReleasesUrl = (channel: string): string => `https://builds.dotnet.microsoft.com/dotnet/release-metadata/${channel}/releases.json`;
const GITHUB_HOSTS = ['api.github.com', 'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'];
const DOTNET_HOSTS = ['builds.dotnet.microsoft.com'];
const LOOKUP_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const MIB = 1024 * 1024;

const ReleaseSchema = z.object({
  tag_name: z.string().regex(/^v?\d+(?:\.\d+){1,4}$/),
  assets: z.array(z.object({ name: z.string(), browser_download_url: z.string(), digest: z.string().nullish() })),
});
const RuntimeConfigSchema = z.object({ runtimeOptions: z.object({ framework: z.object({ name: z.literal('Microsoft.NETCore.App'), version: z.string().regex(/^\d+\.\d+\.\d+/) }) }) });
const DotnetReleasesSchema = z.object({
  'latest-runtime': z.string(),
  releases: z.array(z.object({ runtime: z.object({ version: z.string(), files: z.array(z.object({ name: z.string(), url: z.string(), hash: z.string() })) }).nullish() })),
});

interface Source {
  fetch: typeof fetch;
  signal: AbortSignal;
}

async function lookUp<T>(url: string, hosts: readonly string[], schema: z.ZodType<T>, source: Source): Promise<T> {
  const host = new URL(url).hostname;
  const response = await fetchAllowed(url, hosts, { ...source, timeoutMs: LOOKUP_TIMEOUT_MS }, { Accept: 'application/json' });
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new AppError(502, 'UPSTREAM_ERROR', `The service "${host}" responded with HTTP ${response.status}.`, undefined, { host, status: response.status });
  }
  const parsed = schema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw new AppError(502, 'UPSTREAM_INVALID', `The response from "${host}" has an unexpected format.`, undefined, { host });
  return parsed.data;
}

const latestRelease = (source: Source): Promise<z.infer<typeof ReleaseSchema>> => lookUp(TMODLOADER_RELEASE_URL, GITHUB_HOSTS, ReleaseSchema, source);
const versionOf = (release: { tag_name: string }): string => release.tag_name.replace(/^v/, '');

export const latestTmodloader = async (source: Source): Promise<string> => versionOf(await latestRelease(source));

// ---- what the computer needs ----

// Without ICU a .NET program ends before its first line, with a stack trace that does not name a package
const ICU_DIRS = ['/usr/lib/x86_64-linux-gnu', '/lib/x86_64-linux-gnu', '/usr/lib64', '/lib64', '/usr/lib', '/lib', '/usr/local/lib'];

export async function requireTmodloaderHost(platform: NodeJS.Platform, arch: string, icuDirs: readonly string[] = ICU_DIRS): Promise<void> {
  if ((platform !== 'linux' && platform !== 'win32') || arch !== 'x64') {
    throw new AppError(422, 'TMODLOADER_PLATFORM_UNSUPPORTED', 'WorldFoundry can run tModLoader only on 64-bit Windows and Linux computers with an Intel or AMD processor (x64).');
  }
  if (platform !== 'linux') return;
  for (const dir of icuDirs) if ((await readdir(dir).catch(() => [])).some((name) => /^libicuuc\.so\.\d+/.test(name))) return;
  throw new AppError(409, 'TMODLOADER_ICU_MISSING', 'tModLoader needs the system library ICU (libicu). On Debian or Ubuntu install it with: sudo apt install libicu-dev');
}

// ---- installation ----

const noChecksum = (name: string): AppError => new AppError(502, 'DOWNLOAD_HASH_MISMATCH', `The source gives no valid checksum for ${name}, so it is not installed.`);

// Downloads tModLoader and its .NET runtime into `tmp` and unpacks both, ready to be moved into the server folder.
export async function fetchTmodloader(ctx: InstallContext, tmp: string, platform: NodeJS.Platform, fetcher: typeof fetch): Promise<{ folder: string; version: string }> {
  const source: Source = { fetch: fetcher, signal: ctx.signal };
  const download = (url: string, fileName: string, hash: { algorithm: HashAlgorithm; value: string }, allowedHosts: readonly string[]): Promise<string> =>
    downloadToTmp(
      {
        url,
        fileName,
        fileKind: 'archive',
        hash,
        onProgress: (received, total) => ctx.progress('download', total === null ? null : (received / total) * 100, msg('INSTALL_STEP_DOWNLOAD', { fileName, kib: Math.round(received / 1024) })),
      },
      tmp,
      { ...source, allowedHosts, timeoutMs: DOWNLOAD_TIMEOUT_MS },
    );
  const checkpoint = (): void => ctx.signal.throwIfAborted();

  const release = await latestRelease(source);
  const version = versionOf(release);
  const asset = release.assets.find((entry) => entry.name === 'tModLoader.zip');
  if (asset === undefined) throw new AppError(502, 'UPSTREAM_INVALID', 'The newest release of tModLoader on GitHub has no tModLoader.zip.', undefined, { host: 'github.com' });
  const sha256 = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest ?? '')?.[1];
  if (sha256 === undefined) throw noChecksum(asset.name);
  ctx.log(`GitHub: tModLoader ${version}`);
  const folder = path.join(tmp, 'unpacked');
  await extractZip(await download(asset.browser_download_url, asset.name, { algorithm: 'sha256', value: sha256 }, GITHUB_HOSTS), folder, { maxBytes: 1024 * MIB, maxEntries: 20_000, platform, checkpoint });

  const config = RuntimeConfigSchema.safeParse(await readFile(path.join(folder, 'tModLoader.runtimeconfig.json'), 'utf8').then(JSON.parse).catch(() => null));
  if (!config.success) throw new AppError(502, 'SERVER_FILES_MISSING', 'The download of tModLoader does not say which .NET it needs.');
  const channel = config.data.runtimeOptions.framework.version.split('.').slice(0, 2).join('.');
  const releases = await lookUp(dotnetReleasesUrl(channel), DOTNET_HOSTS, DotnetReleasesSchema, source);
  const fileName = platform === 'win32' ? 'dotnet-runtime-win-x64.zip' : 'dotnet-runtime-linux-x64.tar.gz';
  const runtime = releases.releases.find((entry) => entry.runtime?.version === releases['latest-runtime'])?.runtime;
  const file = runtime?.files.find((entry) => entry.name === fileName);
  if (runtime == null || file === undefined) throw new AppError(502, 'UPSTREAM_INVALID', `Microsoft does not offer ${fileName} for .NET ${channel}.`, undefined, { host: 'builds.dotnet.microsoft.com' });
  if (!/^[0-9a-f]{128}$/i.test(file.hash)) throw noChecksum(fileName);
  ctx.log(`Microsoft: .NET runtime ${runtime.version}`);
  const archive = await download(file.url, fileName, { algorithm: 'sha512', value: file.hash }, DOTNET_HOSTS);
  const dotnet = path.join(folder, 'dotnet');
  await rm(dotnet, { recursive: true, force: true });
  await (platform === 'win32' ? extractZip : extractTarGz)(archive, dotnet, { maxBytes: 512 * MIB, maxEntries: 5000, platform, checkpoint });
  return { folder, version };
}
