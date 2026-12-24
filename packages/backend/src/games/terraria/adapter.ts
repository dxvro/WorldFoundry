import { cp, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { extractZip } from '../../archive/zip.js';
import type { BackupLayout } from '../../backups/world.js';
import type { Server } from '../../db/schema.js';
import { AppError } from '../../http/errors.js';
import { renameWithRetry } from '../../lib/fs-retry.js';
import { assertInstallFolder, keepOrMakeServerFolder, makeServerFolder, removeFromServer } from '../../lib/server-files.js';
import { msg } from '../../messages.js';
import { downloadToTmp } from '../../mods/downloader.js';
import { stripColors } from '../../process/lines.js';
import type { LineEvent } from '../../process/patterns.js';
import { ServerNameSchema } from '../../servers/schemas.js';
import { readConfigText, writePlainConfigText } from '../config-files.js';
import { takenPorts } from '../ports.js';
import { gameDefinition } from '../registry.js';
import { allocatePorts, exists, parseGameSettings, requireProgram, safeText } from '../steam-game.js';
import type { ConfigFile, GameAdapter, InstallContext, LogSource, ModConfigSource, ProgramUpdateSupport, StartPlan, WorldImportSupport } from '../types.js';
import { findFiles, moveInto, noWorld } from '../../worldio/game-world.js';
import { setIniValues } from '../zomboid/ini.js';
import { modNames, modsDir, tmodloaderDir, writeEnabled } from './mod-store.js';
import { fetchTmodloader, latestTmodloader, requireTmodloaderHost } from './tmodloader.js';

// The official dedicated server comes as one zip per version from terraria.org; the list names the current one.
export const TERRARIA_LIST_URL = 'https://terraria.org/api/get/dedicated-servers-names';
export const terrariaDownloadUrl = (fileName: string): string => `https://terraria.org/api/download/pc-dedicated-server/${fileName}`;
const TERRARIA_HOSTS = ['terraria.org'];
export const DEFAULT_PORT = 7777;
const versionOf = (fileName: string): string => /(\d+)\.zip$/.exec(fileName)?.[1] ?? '';

export const binaryDir = (dir: string): string => path.join(dir, 'server');
// The two programs never share a world: tModLoader has an older Terraria, which cannot read the worlds of the current one.
// The names are also the level names of the backups.
export const WORLD_FOLDERS = { vanilla: 'worlds', tmodloader: 'worlds-tmodloader' } as const;
export type TerrariaProgram = keyof typeof WORLD_FOLDERS;
const PROGRAM_NAMES: Record<TerrariaProgram, string> = { vanilla: 'Terraria', tmodloader: 'tModLoader' };
export const worldsDir = (dir: string, program: TerrariaProgram): string => path.join(dir, WORLD_FOLDERS[program]);
// A library of tModLoader (MonoMod) unpacks a small helper on every start and never deletes it. It would go to /tmp, where an
// isolated server may not write.
const helperDir = (dir: string): string => path.join(binaryDir(dir), 'native-helper');
export const configFile = (dir: string): string => path.join(dir, 'serverconfig.txt');

// a name in backups, so with this slash on every system
const MOD_SETTINGS = 'tmodloader/ModConfigs';

const WORLD = /^[A-Za-z0-9_ -]{1,40}$/;

const ProgramSchema = z.enum(['vanilla', 'tmodloader']);

export const TerrariaSettingsSchema = z
  .object({
    world: z.string().regex(WORLD),
    // 1 small, 2 medium, 3 large
    size: z.union([z.literal(1), z.literal(2), z.literal(3)]),
    // 0 classic (normal), 1 expert, 2 master, 3 journey
    difficulty: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
    maxPlayers: z.number().int().min(1).max(255),
    password: z.string().max(64),
    // the program the server is to run
    program: ProgramSchema.default('vanilla'),
    // the program that lies in server/, and its version; '' until the first installation has ended
    installedProgram: ProgramSchema.default('vanilla'),
    version: z.string().max(40),
  })
  .strict();
export type TerrariaSettings = z.infer<typeof TerrariaSettingsSchema>;

export const CreateTerrariaSchema = z
  .object({
    game: z.literal('terraria'),
    name: ServerNameSchema,
    world: z.string().regex(WORLD, 'Letters, digits, spaces, _ and - only').default('World'),
    size: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(2),
    difficulty: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]).default(0),
    maxPlayers: z.number().int().min(1).max(255).default(8),
    password: z.string().max(64).default(''),
    program: ProgramSchema.default('vanilla'),
    port: z.number().int().min(1024).max(65535).optional(),
  })
  .strict();

export const EditTerrariaSchema = z
  .object({ world: z.string().regex(WORLD), size: TerrariaSettingsSchema.shape.size, difficulty: TerrariaSettingsSchema.shape.difficulty, maxPlayers: z.number().int().min(1).max(255), password: z.string().max(64), program: ProgramSchema })
  .partial()
  .strict();

export const parseTerrariaSettings = (server: Pick<Server, 'gameSettings'>): TerrariaSettings => parseGameSettings(TerrariaSettingsSchema, server);

const READY = /^\s*Server started\s*$/;
const JOIN = /^(.{1,40}) has joined\.$/;
const LEAVE = /^(.{1,40}) has left\.$/;
// "12.5% - Generating hills - 40.2%": more than 20,000 lines for a small world. The first one of every step is kept.
const WORLD_PROGRESS = /^\d{1,3}(?:\.\d+)?% - .* - (?!0(?:\.0+)?%)\d{1,3}(?:\.\d+)?%$/;
// The menu for a person at the keyboard: the server asks for a world when it cannot open the one of its settings
const WORLD_MENU = /^n\s+New World$/;
// tModLoader switches the mod off and starts without it
const MOD_FAILED = /^An error occurred while loading (\S.{0,200})$/;

export function classifyTerrariaLine(line: string): LineEvent | null {
  if (line.length > 400) return null;
  const text = line.replace(/^:\s*/, '').trim();
  if (READY.test(text)) return { type: 'done' };
  if (WORLD_PROGRESS.test(text)) return { type: 'progress' };
  const failed = MOD_FAILED.exec(text)?.[1];
  if (failed !== undefined) return { type: 'warning', text: msg('TMODLOADER_MOD_DISABLED', { mod: failed }) };
  if (WORLD_MENU.test(text)) return { type: 'warning', text: msg('TERRARIA_WORLD_NOT_OPENED') };
  const joined = JOIN.exec(text)?.[1];
  if (joined !== undefined) return { type: 'join', name: joined };
  const left = LEAVE.exec(text)?.[1];
  if (left !== undefined) return { type: 'leave', name: left };
  return null;
}

// Output of the "playing" command: "No players connected." or player lines followed by "N player(s) connected.".
// Anchored after the optional leading ": " console prompt so player chat ("<Bob> No players connected.") cannot match.
const NO_PLAYERS = /^No players connected\.$/;
const PLAYERS_CONNECTED = /^(\d{1,6}) player(?:\(s\)|s)? connected\.$/;

export function parseTerrariaPlayerCount(line: string): number | null {
  if (line.length > 400) return null;
  const text = stripColors(line).replace(/^(?::\s*)+/, '').trim();
  if (NO_PLAYERS.test(text)) return 0;
  const match = PLAYERS_CONNECTED.exec(text)?.[1];
  return match === undefined ? null : Number(match);
}

// serverconfig.txt: key=value lines; the keys WorldFoundry owns are written, everything else the user added stays. The
// server compares the start of each line without letter case, and the last line of a key wins.
export const writeConfig = (current: string, values: Record<string, string>): string => setIniValues(current, values);

// A world from single player or another server: <name>.wld, maybe with .wld.bak and the .twld of tModLoader
export const terrariaWorldImport: WorldImportSupport = {
  singleFile: (fileName) => /\.wld$/i.test(fileName),
  native: async (staged, out, ctx) => {
    const worlds = await findFiles(staged, (name) => /\.wld$/i.test(name));
    if (worlds.length === 0) throw noWorld('Terraria', 'a world file (<name>.wld), alone or in a .zip');
    const names: string[] = [];
    const folder = ctx.layout.levelName;
    for (const file of worlds) {
      const base = path.basename(file).replace(/\.wld$/i, '');
      for (const entry of await readdir(path.dirname(file))) {
        const ending = entry.startsWith(base) ? entry.slice(base.length) : '';
        // in small letters, which is how the server looks for them
        if (/^\.t?wld(?:\.|$)/i.test(ending)) await moveInto(path.join(path.dirname(file), entry), path.join(out, folder, `${base}${ending.toLowerCase()}`));
      }
      names.push(base);
    }
    const world = parseTerrariaSettings(ctx.server).world;
    return { worlds: [folder], configItems: [], warnings: names.includes(world) ? [] : [msg('GAME_IMPORT_WORLD_NAME', { found: names.join(', '), current: world })] };
  },
};

export interface TerrariaAdapterOptions {
  fetch?: typeof fetch;
  platform?: NodeJS.Platform;
  // tests: the processor, and where the ICU library is looked for
  arch?: string;
  icuDirs?: readonly string[];
  tmpDir: string;
}

export class TerrariaAdapter implements GameAdapter {
  readonly definition = gameDefinition('terraria');
  readonly playerCount = 'console' as const;
  readonly countQuery = { command: 'playing', parse: parseTerrariaPlayerCount };
  readonly worldImport = terrariaWorldImport;
  // "exit" saves the world and quits
  readonly stopCommand = 'exit';
  announce(text: string): string {
    return `say ${text}`;
  }
  readonly playerActions = [
    { id: 'kick', label: 'Kick', confirm: false, command: (name: string) => `kick ${name}` },
    { id: 'ban', label: 'Ban', confirm: true, command: (name: string) => `ban ${name}` },
  ];
  private readonly platform: NodeJS.Platform;

  constructor(private readonly options: TerrariaAdapterOptions) {
    this.platform = options.platform ?? process.platform;
  }

  // The files a program cannot start without, relative to its folder; the first one is what is started
  private programFiles(program: TerrariaProgram): [string, ...string[]] {
    const windows = this.platform === 'win32';
    if (program === 'tmodloader') return [path.join('dotnet', windows ? 'dotnet.exe' : 'dotnet'), 'tModLoader.dll'];
    return [windows ? 'TerrariaServer.exe' : 'TerrariaServer.bin.x86_64'];
  }

  executable(dir: string, program: TerrariaProgram): string {
    return path.join(binaryDir(dir), this.programFiles(program)[0]);
  }

  private async requireFiles(dir: string, folder: string, program: TerrariaProgram, after: 'install' | 'start'): Promise<void> {
    for (const file of this.programFiles(program)) await requireProgram(dir, path.join(folder, file), after);
  }

  // refused before anything is saved or downloaded
  private async requireHost(program: TerrariaProgram): Promise<void> {
    if (program === 'tmodloader') await requireTmodloaderHost(this.platform, this.options.arch ?? process.arch, this.options.icuDirs);
  }

  classifyLine(line: string): LineEvent | null {
    return classifyTerrariaLine(line);
  }

  checkName(_server: Server, name: string): void {
    safeText(name, 'server name');
  }

  async createColumns(raw: unknown, others: Server[]): Promise<Partial<Server>> {
    const input = CreateTerrariaSchema.parse(raw);
    safeText(input.name, 'server name');
    if (input.password !== '') safeText(input.password, 'password');
    await this.requireHost(input.program);
    const port = allocatePorts(input.port, DEFAULT_PORT, [0], takenPorts(others));
    const settings: TerrariaSettings = { world: input.world.trim(), size: input.size, difficulty: input.difficulty, maxPlayers: input.maxPlayers, password: input.password, program: input.program, installedProgram: input.program, version: '' };
    return { name: input.name, loader: 'vanilla', mcVersion: '', port, maxRamMb: 2048, minRamMb: 512, eulaAccepted: true, gameSettings: JSON.stringify(settings) };
  }

  async applySettings(server: Server, raw: unknown): Promise<Partial<Server>> {
    const current = parseTerrariaSettings(server);
    const next = { ...current, ...EditTerrariaSchema.parse(raw) };
    if (next.password !== '') safeText(next.password, 'password');
    const patch = { gameSettings: JSON.stringify(TerrariaSettingsSchema.parse(next)) };
    if (next.program === current.program) return patch;
    await this.requireHost(next.program);
    // Another program has to be installed first. The old one stays in server/ until that has worked, so going back to it
    // before then (after a failed download, for example) needs no installation.
    return { ...patch, installState: next.version !== '' && next.installedProgram === next.program ? 'installed' : 'pending' };
  }

  installTitle(server: Server): string {
    return parseTerrariaSettings(server).program === 'tmodloader' ? 'Terraria (tModLoader from GitHub)' : 'Terraria (dedicated server from terraria.org)';
  }

  async validateInstall(server: Server): Promise<void> {
    const { program } = parseTerrariaSettings(server);
    if (this.platform !== 'linux' && this.platform !== 'win32') throw new AppError(422, 'PLATFORM_UNSUPPORTED', 'The Terraria server runs on Windows and Linux only.');
    await this.requireHost(program);
  }

  readonly programUpdate: ProgramUpdateSupport = {
    installed: async (server, dir) => {
      const { program, installedProgram, version } = parseTerrariaSettings(server);
      if (program !== installedProgram) return { version: null, updatedAt: null };
      return { version: version || null, updatedAt: (await stat(this.executable(dir, program)).catch(() => null))?.mtime ?? null };
    },
    usable: async (dir, server) => {
      for (const file of this.programFiles(parseTerrariaSettings(server).program)) if (!(await exists(path.join(binaryDir(dir), file)))) return false;
      return true;
    },
    latest: async (signal, server) =>
      parseTerrariaSettings(server).program === 'tmodloader' ? latestTmodloader({ fetch: this.options.fetch ?? fetch, signal }) : versionOf(await this.currentFile(signal)),
  };

  // the zip of the current version
  private async currentFile(signal: AbortSignal): Promise<string> {
    const response = await (this.options.fetch ?? fetch)(TERRARIA_LIST_URL, { signal }).catch(() => null);
    const names: unknown = response?.ok === true ? await response.json().catch(() => null) : null;
    const fileName = Array.isArray(names) ? names.find((name): name is string => typeof name === 'string' && /^terraria-server-\d{3,6}\.zip$/.test(name)) : undefined;
    if (fileName === undefined) throw new AppError(502, 'UPSTREAM_UNREACHABLE', 'The list of Terraria servers on terraria.org could not be read.', undefined, { host: 'terraria.org' });
    return fileName;
  }

  // The new program is swapped in as a whole, so only server/ itself counts. The swap would move a link away and leave
  // the folder behind it, which the administrator set up, unused.
  async checkInstallFolder(_server: Server, dir: string): Promise<void> {
    await assertInstallFolder(dir, binaryDir(dir));
  }

  // Downloads the newest server from the official list into `tmp` and unpacks it for this platform
  private async fetchVanilla(ctx: InstallContext, tmp: string): Promise<{ folder: string; version: string }> {
    const fileName = await this.currentFile(ctx.signal);
    ctx.log(`terraria.org: ${fileName}`);
    const archive = await downloadToTmp(
      {
        url: terrariaDownloadUrl(fileName),
        fileName,
        fileKind: 'archive',
        requireZip: true,
        onProgress: (received, total) => ctx.progress('download', total === null ? null : (received / total) * 100, msg('INSTALL_STEP_DOWNLOAD', { fileName, kib: Math.round(received / 1024) })),
      },
      tmp,
      { fetch: this.options.fetch ?? fetch, allowedHosts: TERRARIA_HOSTS, timeoutMs: 10 * 60_000, signal: ctx.signal },
    );
    const unpacked = path.join(tmp, 'unpacked');
    await extractZip(archive, unpacked, { maxBytes: 512 * 1024 * 1024, maxEntries: 5000, platform: this.platform, checkpoint: () => ctx.signal.throwIfAborted() });
    // <version>/Linux or <version>/Windows
    const top = (await readdir(unpacked))[0];
    const folder = top === undefined ? null : path.join(unpacked, top, this.platform === 'win32' ? 'Windows' : 'Linux');
    if (folder === null || !(await exists(folder))) throw new AppError(502, 'SERVER_FILES_MISSING', 'The download from terraria.org does not contain the server for this system.');
    return { folder, version: versionOf(fileName) };
  }

  // the newest version of the chosen program, as a whole into server/
  async install(server: Server, ctx: InstallContext): Promise<Partial<Server>> {
    const settings = parseTerrariaSettings(server);
    const { program } = settings;
    let version = '';
    ctx.progress('resolve', null, msg('INSTALL_STEP_RESOLVE'));
    const tmp = path.join(this.options.tmpDir, `terraria-${server.id}`);
    await rm(tmp, { recursive: true, force: true });
    try {
      const fetched = program === 'tmodloader' ? await fetchTmodloader(ctx, tmp, this.platform, this.options.fetch ?? fetch) : await this.fetchVanilla(ctx, tmp);
      version = fetched.version;
      // copied next to the old program and swapped at the end, so a failed update leaves the old version as it was
      const next = `${binaryDir(ctx.dir)}.new`;
      const old = `${binaryDir(ctx.dir)}.old`;
      await removeFromServer(ctx.dir, next);
      await removeFromServer(ctx.dir, old);
      try {
        await cp(fetched.folder, next, { recursive: true });
        await this.requireFiles(ctx.dir, next, program, 'install');
        ctx.signal.throwIfAborted();
        // before the swap: when it cannot be made, the old program stays
        await keepOrMakeServerFolder(ctx.dir, worldsDir(ctx.dir, program));
        const replaces = await exists(binaryDir(ctx.dir));
        // with retries: a virus scanner holds new programs open for a moment on Windows
        if (replaces) await renameWithRetry(binaryDir(ctx.dir), old);
        try {
          await renameWithRetry(next, binaryDir(ctx.dir));
        } catch (error) {
          if (replaces) await renameWithRetry(old, binaryDir(ctx.dir)).catch((rollback: unknown) => ctx.log(`The old program stays in ${old}: ${String(rollback)}`));
          throw error;
        }
      } finally {
        await removeFromServer(ctx.dir, next).catch(() => undefined);
      }
      await removeFromServer(ctx.dir, old).catch(() => undefined);
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
    await this.requireFiles(ctx.dir, binaryDir(ctx.dir), program, 'install');
    return { gameSettings: JSON.stringify({ ...settings, installedProgram: program, version }) };
  }

  // serverconfig.txt is written from the settings on every start; lines the user added (motd, secure, ...) stay
  private async writeSettings(server: Server, dir: string): Promise<void> {
    const settings = parseTerrariaSettings(server);
    const { text } = await readConfigText(dir, configFile(dir));
    await writePlainConfigText(
      dir,
      configFile(dir),
      writeConfig(text, {
        world: path.join(worldsDir(dir, settings.program), `${settings.world}.wld`),
        autocreate: String(settings.size),
        worldname: settings.world,
        difficulty: String(settings.difficulty),
        maxplayers: String(settings.maxPlayers),
        port: String(server.port),
        password: settings.password,
        worldpath: worldsDir(dir, settings.program),
        banlist: path.join(dir, 'banlist.txt'),
      }),
    );
  }

  async afterClone(clone: Server, dir: string): Promise<void> {
    if (await exists(configFile(dir))) await this.writeSettings(clone, dir);
  }

  async planStart(server: Server, dir: string): Promise<StartPlan> {
    const settings = parseTerrariaSettings(server);
    const { program } = settings;
    const tmodloader = program === 'tmodloader';
    await this.requireHost(program);
    await this.requireFiles(dir, binaryDir(dir), program, 'start');
    await keepOrMakeServerFolder(dir, worldsDir(dir, program));
    if (tmodloader) {
      await keepOrMakeServerFolder(dir, modsDir(dir));
      await writeEnabled(dir);
    }
    await this.writeSettings(server, dir);
    return {
      kind: 'launch',
      plan: {
        command: this.executable(dir, program),
        ...(tmodloader
          ? {
              // tModLoader finds its libraries only from its own folder
              args: [path.join(binaryDir(dir), 'tModLoader.dll'), '-server', '-config', configFile(dir), '-nosteam', '-tmlsavedirectory', tmodloaderDir(dir)],
              cwd: binaryDir(dir),
              env: { DOTNET_ROOT: path.join(binaryDir(dir), 'dotnet'), MONOMOD_HelperDropPath: helperDir(dir) },
            }
          : { args: ['-config', configFile(dir)], cwd: dir }),
        port: server.port,
        startLine: msg('SERVER_STARTING_GAME', { game: PROGRAM_NAMES[program], port: server.port }),
        notes: [],
        beforeSpawn: async () => {
          if (!tmodloader) return;
          await removeFromServer(dir, helperDir(dir));
          await makeServerFolder(dir, helperDir(dir));
        },
        javaPath: null,
        ...(settings.password === '' ? {} : { redact: [settings.password] }),
      },
    };
  }

  // Only the worlds of the chosen program: a restore replaces every world folder of the layout, and must leave those of
  // the other program alone.
  async backupLayout(server: Server, dir: string): Promise<BackupLayout> {
    const { program } = parseTerrariaSettings(server);
    const own = WORLD_FOLDERS[program];
    return {
      root: dir,
      levelName: own,
      worlds: (level) => [level],
      configFiles: ['serverconfig.txt', 'banlist.txt'],
      // the settings of the mods, which belong to the worlds of tModLoader; not the mods, which can be installed again
      configDirs: program === 'tmodloader' ? [MOD_SETTINGS] : [],
      otherConfigItems: [MOD_SETTINGS],
      live: false,
      saveCommand: 'save',
      validateLevel: (level) => {
        if (!Object.values<string>(WORLD_FOLDERS).includes(level)) throw new AppError(422, 'BACKUP_INVALID', 'The backup does not belong to a Terraria server.');
        return level;
      },
      assertUsable: (level) => {
        if (level === own) return;
        const [found, current] = own === WORLD_FOLDERS.vanilla ? [PROGRAM_NAMES.tmodloader, PROGRAM_NAMES.vanilla] : [PROGRAM_NAMES.vanilla, PROGRAM_NAMES.tmodloader];
        throw new AppError(409, 'TERRARIA_OTHER_PROGRAM', `These worlds belong to the server program ${found}, but this server runs ${current}. Choose ${found} in the settings of the server first.`, undefined, { found, current });
      },
    };
  }

  unusedWorlds(server: Server, dir: string): string[] {
    const other: TerrariaProgram = parseTerrariaSettings(server).program === 'vanilla' ? 'tmodloader' : 'vanilla';
    return [worldsDir(dir, other), path.join(tmodloaderDir(dir), 'Worlds')];
  }

  logSources(server: Server, dir: string): LogSource[] {
    return [
      { dir, match: /^server-crashlog\.txt$/i, kind: 'crash' },
      ...(parseTerrariaSettings(server).program === 'tmodloader' ? [{ dir: path.join(binaryDir(dir), 'tModLoader-Logs'), match: /^server\.log$/i, kind: 'log' as const }] : []),
    ];
  }

  // <Mod>_<Config>.json. Both names may hold a "_", so an installed mod decides where the first one ends.
  async modConfigs(server: Server, dir: string): Promise<ModConfigSource[]> {
    if (parseTerrariaSettings(server).program !== 'tmodloader') return [];
    const installed = await modNames(dir);
    return [
      {
        folder: MOD_SETTINGS,
        modOf: ([file = '']) => {
          const [known] = installed.filter((name) => file.startsWith(`${name}_`)).sort((a, b) => b.length - a.length);
          const end = file.indexOf('_');
          return known ?? (end > 0 ? file.slice(0, end) : null);
        },
      },
    ];
  }

  configFiles(_server: Server, dir: string): ConfigFile[] {
    return [
      { key: 'serverconfig', label: 'serverconfig.txt', description: 'Further settings (motd, secure, npcstream …). World, size, difficulty, players, port and password are set by WorldFoundry on every start.', file: configFile(dir), display: 'serverconfig.txt', format: 'text' },
      { key: 'banlist', label: 'Ban list', description: 'Banned players, as the server writes them.', file: path.join(dir, 'banlist.txt'), display: 'banlist.txt', format: 'text' },
    ];
  }
}
