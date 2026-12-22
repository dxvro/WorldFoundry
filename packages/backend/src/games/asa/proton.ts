import { execFile } from 'node:child_process';
import { mkdir, readdir, readFile, readlink, rename, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { extractTarGz } from '../../archive/tar.js';
import { AppError } from '../../http/errors.js';
import { readServerText } from '../../lib/server-files.js';
import { msg } from '../../messages.js';
import { downloadToTmp, fetchAllowed } from '../../mods/downloader.js';
import { childEnv } from '../../process/child-env.js';
import { ownFolder, type CommandWrap } from '../../process/sandbox.js';
import { exists } from '../steam-game.js';
import type { InstallContext } from '../types.js';

// GE-Proton (https://github.com/GloriousEggroll/proton-ge-custom, open source): runs the Windows-only ARK: Survival
// Ascended server on Linux. The newest release is downloaded once into <data>/runtimes/proton and checked against the
// SHA-512 the release publishes next to it.
const RELEASES = 'https://api.github.com/repos/GloriousEggroll/proton-ge-custom/releases/latest';
const HOSTS = ['api.github.com', 'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'];
const ASSET = /^GE-Proton[\w.-]*-x86_64\.tar\.gz$/;

interface ReleaseAsset {
  name: string;
  browser_download_url: string;
  size?: number;
}

// the newest proton that is already unpacked, or null
export async function installedProton(root: string): Promise<string | null> {
  const names = (await readdir(root).catch(() => [])).filter((name) => name.startsWith('GE-Proton')).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const name of names) if (await exists(path.join(root, name, 'proton'))) return path.join(root, name, 'proton');
  return null;
}

// GE-Proton 11 and later load the Vulkan loader at start (vulkan.py), even for a server without a graphics card; a
// system without libvulkan.so.1 fails there with a Python traceback. Checked before the start for a clear message.
const VULKAN_DIRS = ['/usr/lib/x86_64-linux-gnu', '/lib/x86_64-linux-gnu', '/usr/lib64', '/lib64', '/usr/lib', '/lib'];

export async function requireVulkanLoader(protonScript: string, dirs: readonly string[] = VULKAN_DIRS): Promise<void> {
  if (!(await exists(path.join(path.dirname(protonScript), 'vulkan.py')))) return;
  for (const dir of dirs) if (await exists(path.join(dir, 'libvulkan.so.1'))) return;
  throw new AppError(409, 'PROTON_VULKAN_MISSING', 'Proton needs the Vulkan loader (libvulkan.so.1). On Debian or Ubuntu install it with: sudo apt install libvulkan1');
}

export async function ensureProton(root: string, ctx: InstallContext, fetcher: typeof fetch = fetch): Promise<string> {
  const present = await installedProton(root);
  if (present !== null) return present;
  ctx.log('GE-Proton: looking up the newest release on GitHub');
  const options = { fetch: fetcher, timeoutMs: 30_000, signal: ctx.signal };
  const release = (await (await fetchAllowed(RELEASES, HOSTS, options, { Accept: 'application/vnd.github+json' })).json().catch(() => null)) as { tag_name?: unknown; assets?: ReleaseAsset[] } | null;
  const tarball = release?.assets?.find((asset) => ASSET.test(asset.name));
  const sums = release?.assets?.find((asset) => asset.name === tarball?.name.replace(/\.tar\.gz$/, '.sha512sum'));
  if (tarball === undefined || sums === undefined) throw new AppError(502, 'UPSTREAM_UNREACHABLE', 'The GE-Proton release on GitHub could not be read.', undefined, { host: 'github.com' });
  const sumText = await (await fetchAllowed(sums.browser_download_url, HOSTS, options)).text();
  const sha512 = /^([0-9a-f]{128})\s/m.exec(sumText)?.[1];
  if (sha512 === undefined) throw new AppError(502, 'DOWNLOAD_HASH_MISMATCH', 'The checksum file of GE-Proton is invalid.');
  ctx.log(`GE-Proton: ${tarball.name}`);
  const tmp = path.join(root, '.download');
  await rm(tmp, { recursive: true, force: true });
  try {
    const archive = await downloadToTmp(
      {
        url: tarball.browser_download_url,
        fileName: tarball.name,
        fileKind: 'archive',
        hash: { algorithm: 'sha512', value: sha512 },
        onProgress: (received, total) => ctx.progress('download', total === null ? null : (received / total) * 100, msg('INSTALL_STEP_DOWNLOAD', { fileName: tarball.name, kib: Math.round(received / 1024) })),
      },
      tmp,
      { fetch: fetcher, allowedHosts: HOSTS, timeoutMs: 30 * 60_000, signal: ctx.signal },
    );
    const unpacked = path.join(tmp, 'unpacked');
    // Proton ships symlinks between its libraries; extraction still keeps every path inside the folder
    await extractTarGz(archive, unpacked, { maxBytes: 4 * 1024 * 1024 * 1024, maxEntries: 200_000, allowSymlinks: true, checkpoint: () => ctx.signal.throwIfAborted() });
    const top = (await readdir(unpacked)).find((name) => name.startsWith('GE-Proton'));
    if (top === undefined || !(await exists(path.join(unpacked, top, 'proton')))) throw new AppError(502, 'DOWNLOAD_INVALID_FILE', 'The GE-Proton download does not contain proton.');
    await mkdir(root, { recursive: true });
    await rm(path.join(root, top), { recursive: true, force: true });
    await rename(path.join(unpacked, top), path.join(root, top));
    return path.join(root, top, 'proton');
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

export const protonVersion = async (protonScript: string): Promise<string> => (await readFile(path.join(path.dirname(protonScript), 'version'), 'utf8').catch(() => path.basename(path.dirname(protonScript)))).trim();

// ---- starting a Windows server with Proton's Wine ----
//
// `proton run` starts the game through Proton's steam.exe, which waits for a Steam client and a desktop that a
// headless server does not have: the game never gets past loading. So the server runs through Proton's own Wine
// (files/bin/wine) directly, in a prefix of its own, with what Proton's script and a desktop would otherwise provide:
// - the prefix exists (wineboot --init);
// - Wine's "null" graphics driver, so the Windows desktop starts without a display (no Xvfb needed);
// - the Linux steamclient.so of SteamCMD in HOME/.steam/sdk64, where Proton's Steam bridge (lsteamclient) looks for
//   it; without it the game reports "Steamworks GameServer is not initialized";
// - WINEDLLPATH with Proton's vkd3d folder, as the proton script sets it: wined3d.dll, and with it dxgi.dll, needs the
//   libvkd3d DLLs from there. Wine copies them into the prefix when it creates or updates it; a prefix made without
//   them stays broken until it is updated.

export const winePaths = (protonScript: string): { wine: string; wineserver: string } => {
  const bin = path.join(path.dirname(protonScript), 'files', 'bin');
  return { wine: path.join(bin, 'wine'), wineserver: path.join(bin, 'wineserver') };
};

const libDir = (protonScript: string): string => path.join(path.dirname(protonScript), 'files', 'lib');

// whether a DLL of Proton's vkd3d folder is missing in the prefix
async function lacksVkd3d(protonScript: string, prefix: string): Promise<boolean> {
  const names = await readdir(path.join(libDir(protonScript), 'vkd3d', 'x86_64-windows')).catch(() => []);
  for (const name of names) {
    if (name.endsWith('.dll') && !(await exists(path.join(prefix, 'drive_c', 'windows', 'system32', name)))) return true;
  }
  return false;
}

export type WineRunner = (command: string, args: string[], env: Record<string, string>, timeoutMs: number, label?: string) => Promise<void>;

const runWineTool: WineRunner = (command, args, env, timeoutMs, label = `${path.basename(command)} ${args[0] ?? ''}`) =>
  new Promise((resolve, reject) => {
    execFile(command, args, { env: childEnv(env), timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, _stdout, stderr) => {
      if (error === null) resolve();
      else reject(new AppError(500, 'PROTON_PREFIX_FAILED', `Wine could not prepare the Windows environment of the server (${label}): ${String(stderr).trim().split('\n').slice(-3).join(' ') || error.message}`));
    });
  });

const NULL_DRIVER = /"Graphics"="null"/;

export interface WineLaunch {
  command: string;
  env: Record<string, string>;
  prefix: string;
  // creates the prefix and the Steam link; runs right before the start
  // (through `wrap`: Wine runs programs of the prefix, which the game can change)
  prepare: (wrap?: CommandWrap) => Promise<void>;
  // ends every process of the prefix (after the started start.exe was killed, the game itself still runs)
  kill: () => Promise<void>;
}

export function wineLaunch(protonScript: string, serverDir: string, steamcmdDir: string, run: WineRunner = runWineTool): WineLaunch {
  const { wine, wineserver } = winePaths(protonScript);
  const prefix = path.join(serverDir, 'proton-prefix', 'pfx');
  const home = path.join(serverDir, 'proton-home');
  // fixme lines are Wine's notes about unfinished functions: thousands of them, none useful in the console
  const lib = libDir(protonScript);
  const env = { WINEPREFIX: prefix, HOME: home, WINEDEBUG: 'fixme-all', WINEDLLPATH: `${path.join(lib, 'vkd3d')}:${path.join(lib, 'wine')}` };
  const prepare = async (wrap: CommandWrap = (line) => line): Promise<void> => {
    const runIn = (command: string, args: string[], timeoutMs: number): Promise<void> => {
      const line = wrap({ command, args, env });
      // isolated, the command itself is the launcher
      return run(line.command, line.args, line.env ?? {}, timeoutMs, `${path.basename(command)} ${args[0] ?? ''}`);
    };
    const steamclient = path.join(steamcmdDir, 'linux64', 'steamclient.so');
    if (!(await exists(steamclient))) {
      throw new AppError(409, 'PROTON_STEAMCLIENT_MISSING', `The server needs steamclient.so from SteamCMD (${steamclient}). Please start the installation again.`);
    }
    const sdk = path.join(home, '.steam', 'sdk64');
    await ownFolder(serverDir, sdk);
    const link = path.join(sdk, 'steamclient.so');
    if ((await readlink(link).catch(() => null)) !== steamclient) {
      await rm(link, { force: true });
      await symlink(steamclient, link);
    }
    await ownFolder(serverDir, prefix);
    if (!(await exists(path.join(prefix, 'system.reg')))) {
      await runIn(wine, ['wineboot', '--init'], 5 * 60_000);
      // isolated, every command has its own sandbox: the next one must not use the Wine server of this one
      await runIn(wineserver, ['-w'], 60_000);
    } else if (await lacksVkd3d(protonScript, prefix)) {
      // a prefix from before WINEDLLPATH was set: the update adds the DLLs and keeps the registry and the files
      await runIn(wine, ['wineboot', '-u'], 5 * 60_000);
      await runIn(wineserver, ['-w'], 60_000);
    }
    const userReg = await readServerText(serverDir, path.join(prefix, 'user.reg')).catch(() => '');
    if (!NULL_DRIVER.test(userReg)) await runIn(wine, ['reg', 'add', 'HKCU\\Software\\Wine\\Drivers', '/v', 'Graphics', '/d', 'null', '/f'], 2 * 60_000);
    // the registry is written to disk once the Wine server of the prefix has ended
    await runIn(wineserver, ['-w'], 60_000);
  };
  const kill = (): Promise<void> => run(wineserver, ['-k'], env, 30_000).catch(() => undefined);
  return { command: wine, env, prefix, prepare, kill };
}
