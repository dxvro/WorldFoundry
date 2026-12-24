import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { BackupLayout } from '../../backups/world.js';
import type { Server } from '../../db/schema.js';
import { AppError } from '../../http/errors.js';
import { a2sInfo } from '../../lib/a2s.js';
import { rconCommand } from '../../lib/rcon.js';
import { assertInstallFolder, copyServerFile, keepOrMakeServerFolder, removeFromServer } from '../../lib/server-files.js';
import { msg } from '../../messages.js';
import type { LineEvent } from '../../process/patterns.js';
import { ServerNameSchema, stripControlChars } from '../../servers/schemas.js';
import type { SteamCmd } from '../../steam/steamcmd.js';
import type { Rcon } from '../ark/adapter.js';
import { ensureProton, installedProton, protonVersion, requireVulkanLoader, wineLaunch } from '../asa/proton.js';
import { takenPorts } from '../ports.js';
import { steamProgramUpdate } from '../program-update.js';
import { gameDefinition } from '../registry.js';
import { allocatePorts, allocateSingle, exists, parseGameSettings, requireProgram, safeText, steamInstall } from '../steam-game.js';
import { bepinexConfigs, bepinexInstalled, VRISING_THUNDERSTORE } from '../thunderstore-profiles.js';
import type { ConfigFile, GameAdapter, InstallContext, LogSource, ModConfigSource, StartPlan, WorldImportSupport } from '../types.js';
import { findDirs, moveInto, noWorld } from '../../worldio/game-world.js';

// V Rising (Stunlock Studios). The dedicated server is a Windows program; on Linux it runs through GE-Proton like the
// ARK: Survival Ascended server. Everything WorldFoundry manages is passed on the command line, which the official
// instructions document as overrides of ServerHostSettings.json; the saves and settings live in -persistentDataPath.
export const VRISING_APP_ID = 1829350;
export const DEFAULT_PORT = 9876;
export const DEFAULT_RCON_PORT = 9900;

export const binaryDir = (dir: string): string => path.join(dir, 'server');
// -persistentDataPath: Saves/v4/<save name>/, Settings/ (adminlist.txt, banlist.txt, ServerGameSettings.json)
export const dataDir = (dir: string): string => path.join(dir, 'data');

const logFile = (dir: string): string => path.join(dataDir(dir), 'VRisingServer.log');

// The game writes this line when its world is loaded. RCON answers about 15 seconds earlier, and a "shutdown" sent in
// between is confirmed and then lost.
const STARTED_LINE = '[Server] Startup Completed';
// the line comes after about 130 KB; a server that has run for weeks is not read to its end
const MAX_SCAN_BYTES = 16 * 1024 * 1024;
export interface VRisingTimings {
  // without the line (a later version of the game may word it differently) the server counts as ready this long after
  // the first answer over RCON
  readyWithoutLineMs: number;
  // how long a stop waits for the line; the game then takes one more minute (stop timeout: 120 seconds)
  stopWaitMs: number;
  pollMs: number;
}
const TIMINGS: VRisingTimings = { readyWithoutLineMs: 180_000, stopWaitMs: 40_000, pollMs: 1_000 };

async function hasStarted(dir: string): Promise<boolean> {
  // The server can write here: a link or a pipe in place of the log must not lead out or block. Windows knows neither flag.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(logFile(dir), flags).catch(() => null);
  if (handle === null) return false;
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size === 0) return false;
    const end = Math.min(stats.size, MAX_SCAN_BYTES) - 1;
    let tail = '';
    for await (const chunk of handle.createReadStream({ encoding: 'latin1', start: 0, end, autoClose: false })) {
      const text = tail + String(chunk);
      if (text.includes(STARTED_LINE)) return true;
      tail = text.slice(-STARTED_LINE.length);
    }
    return false;
  } catch {
    return false;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

// Doorstop loads BepInEx through the winhttp.dll beside the program. Wine takes its own winhttp unless it is told to look
// there first; of two entries for one DLL the last one counts, so an override of the user for other DLLs stays.
function withDoorstop(env: Record<string, string>): Record<string, string> {
  const present = env['WINEDLLOVERRIDES'] ?? process.env['WINEDLLOVERRIDES'] ?? '';
  return { ...env, WINEDLLOVERRIDES: [...(present === '' ? [] : [present]), 'winhttp=n,b'].join(';') };
}

const SAVE = /^[A-Za-z0-9_-]{1,40}$/;
export const VRISING_MODES = ['StandardPvP', 'StandardPvE', 'custom'] as const;
export const VRISING_DIFFICULTIES = ['Difficulty_Easy', 'Difficulty_Normal', 'Difficulty_Brutal'] as const;

export const VRisingSettingsSchema = z
  .object({
    saveName: z.string().regex(SAVE),
    maxPlayers: z.number().int().min(1).max(128),
    password: z.string().max(64),
    // the game settings preset; 'custom' loads Settings/ServerGameSettings.json instead
    mode: z.enum(VRISING_MODES),
    difficulty: z.enum(VRISING_DIFFICULTIES),
    public: z.boolean(),
    queryPort: z.number().int(),
    rconPort: z.number().int(),
    rconPassword: z.string().min(8).max(64),
  })
  .strict();
export type VRisingSettings = z.infer<typeof VRisingSettingsSchema>;

export const CreateVRisingSchema = z
  .object({
    game: z.literal('vrising'),
    name: ServerNameSchema,
    saveName: z.string().regex(SAVE, 'Letters, digits, _ and - only').default('world1'),
    maxPlayers: z.number().int().min(1).max(128).default(40),
    password: z.string().max(64).default(''),
    mode: z.enum(VRISING_MODES).default('StandardPvP'),
    difficulty: z.enum(VRISING_DIFFICULTIES).default('Difficulty_Normal'),
    public: z.boolean().default(false),
    port: z.number().int().min(1024).max(65534).optional(),
  })
  .strict();

export const EditVRisingSchema = z
  .object({
    saveName: z.string().regex(SAVE),
    maxPlayers: z.number().int().min(1).max(128),
    password: z.string().max(64),
    mode: z.enum(VRISING_MODES),
    difficulty: z.enum(VRISING_DIFFICULTIES),
    public: z.boolean(),
  })
  .partial()
  .strict();

export const parseVRisingSettings = (server: Pick<Server, 'gameSettings'>): VRisingSettings => parseGameSettings(VRisingSettingsSchema, server);

// A save from the game or another server: a session folder with AutoSave_<n> folders inside (on Windows the local saves
// are in %USERPROFILE%\AppData\LocalLow\Stunlock Studios\VRising\Saves\v4\<id>). It goes to Saves/v4/<folder name>.
export const vrisingWorldImport: WorldImportSupport = {
  native: async (staged, out, ctx) => {
    const sessions = await findDirs(staged, async (dir) => (await readdir(dir).catch(() => [] as string[])).some((name) => /^AutoSave_\d+$/.test(name)));
    if (sessions.length === 0) throw noWorld('V Rising', 'a save folder with AutoSave_<n> folders (Saves/v4/<name>)');
    const names: string[] = [];
    for (const session of sessions) {
      const name = path.basename(session).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40) || 'imported';
      await moveInto(session, path.join(out, 'Saves', 'v4', name));
      names.push(name);
    }
    const current = parseVRisingSettings(ctx.server).saveName;
    const warnings = names.includes(current) ? [] : [msg('GAME_IMPORT_WORLD_NAME', { found: names.join(', '), current })];
    return { worlds: ['Saves'], configItems: [], warnings };
  },
};

export interface VRisingAdapterOptions {
  steam: SteamCmd;
  protonRoot: string;
  platform?: NodeJS.Platform;
  rcon?: Rcon;
  playerCount?: (queryPort: number) => Promise<number | null>;
  fetch?: typeof fetch;
  timings?: VRisingTimings;
}

export class VRisingAdapter implements GameAdapter {
  readonly definition = gameDefinition('vrising');
  readonly sandbox = { steam: true };
  readonly programUpdate = steamProgramUpdate(VRISING_APP_ID, binaryDir, (dir) => [this.executable(dir)]);
  readonly playerCount = 'poll' as const;
  readonly worldImport = vrisingWorldImport;
  // the server reads no console input; it saves on its own every two minutes (AutoSaveInterval)
  readonly stopCommand = null;
  readonly stopSignal = 'SIGINT' as const;
  private readonly platform: NodeJS.Platform;
  private readonly rcon: Rcon;
  private readonly timings: VRisingTimings;
  // stops that wait for a server to finish loading, per server
  private readonly waitingStops = new Map<string, AbortController>();

  constructor(private readonly options: VRisingAdapterOptions) {
    this.platform = options.platform ?? process.platform;
    this.rcon = options.rcon ?? ((target, command) => rconCommand(target, command));
    this.timings = options.timings ?? TIMINGS;
  }

  executable(dir: string): string {
    return path.join(binaryDir(dir), 'VRisingServer.exe');
  }

  classifyLine(): LineEvent | null {
    return null;
  }

  private target(server: Server): { port: number; password: string } {
    const settings = parseVRisingSettings(server);
    return { port: settings.rconPort, password: settings.rconPassword };
  }

  // "shutdown <minutes> <message>" warns the players, saves and exits; one minute is the shortest it takes. A signal
  // does not reach the game: on Windows it ends the process at once, under Wine it only reaches start.exe.
  async stop(server: Server, dir: string): Promise<void> {
    if (!(await this.loadedForStop(server.id, dir))) return;
    await this.rcon(this.target(server), 'shutdown 1 The server is shutting down.');
  }

  // Waits until the game takes a shutdown; false when the server was started anew meanwhile: the command would reach the
  // new process.
  private async loadedForStop(serverId: string, dir: string): Promise<boolean> {
    const waiting = new AbortController();
    this.waitingStops.get(serverId)?.abort();
    this.waitingStops.set(serverId, waiting);
    try {
      const end = Date.now() + this.timings.stopWaitMs;
      while (!waiting.signal.aborted && !(await hasStarted(dir)) && Date.now() < end) {
        await delay(this.timings.pollMs, undefined, { signal: waiting.signal }).catch(() => undefined);
      }
      return !waiting.signal.aborted;
    } finally {
      if (this.waitingStops.get(serverId) === waiting) this.waitingStops.delete(serverId);
    }
  }

  announce(text: string): string {
    return `announce ${text}`;
  }

  // RCON knows announce, password, name and a few more; the answer is shown in the console
  async sendCommand(server: Server, _dir: string, command: string): Promise<string[]> {
    const answer = await this.rcon(this.target(server), command);
    return answer.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line !== '');
  }

  async playerList(server: Server): Promise<{ names: string[] | null; count: number | null }> {
    const { queryPort } = parseVRisingSettings(server);
    const count = this.options.playerCount === undefined ? ((await a2sInfo(queryPort))?.players ?? null) : await this.options.playerCount(queryPort);
    return { names: null, count };
  }

  checkName(_server: Server, name: string): void {
    safeText(name, 'server name');
  }

  async createColumns(raw: unknown, others: Server[]): Promise<Partial<Server>> {
    const input = CreateVRisingSchema.parse(raw);
    safeText(input.name, 'server name');
    if (input.password !== '') safeText(input.password, 'password');
    const taken = takenPorts(others);
    const port = allocatePorts(input.port, DEFAULT_PORT, [0, 1], taken);
    taken.add(port);
    taken.add(port + 1);
    const rconPort = allocateSingle(undefined, DEFAULT_RCON_PORT, taken);
    const settings: VRisingSettings = {
      saveName: input.saveName,
      maxPlayers: input.maxPlayers,
      password: input.password,
      mode: input.mode,
      difficulty: input.difficulty,
      public: input.public,
      queryPort: port + 1,
      rconPort,
      rconPassword: randomBytes(12).toString('base64url'),
    };
    return { name: input.name, loader: 'vanilla', mcVersion: '', port, maxRamMb: 8192, minRamMb: 1024, eulaAccepted: true, gameSettings: JSON.stringify(settings) };
  }

  async applySettings(server: Server, raw: unknown): Promise<Partial<Server>> {
    const next = { ...parseVRisingSettings(server), ...EditVRisingSchema.parse(raw) };
    if (next.password !== '') safeText(next.password, 'password');
    return { gameSettings: JSON.stringify(VRisingSettingsSchema.parse(next)) };
  }

  installTitle(): string {
    return this.platform === 'win32' ? 'V Rising' : 'V Rising (Windows server through GE-Proton)';
  }

  async validateInstall(server: Server): Promise<void> {
    parseVRisingSettings(server);
    if (this.platform !== 'linux' && this.platform !== 'win32') throw new AppError(422, 'STEAMCMD_PLATFORM', 'SteamCMD servers are supported on Windows and Linux only.');
  }

  checkInstallFolder(_server: Server, dir: string): Promise<void> {
    return assertInstallFolder(dir, binaryDir(dir));
  }

  async install(server: Server, ctx: InstallContext): Promise<Partial<Server>> {
    await steamInstall(ctx, {
      steam: this.options.steam,
      appId: VRISING_APP_ID,
      branch: 'public',
      title: 'V Rising',
      dir: binaryDir(ctx.dir),
      check: () => this.checkInstallFolder(server, ctx.dir),
      ...(this.platform === 'win32' ? {} : { platformType: 'windows' as const }),
    });
    await requireProgram(ctx.dir, this.executable(ctx.dir), 'install');
    if (this.platform !== 'win32') {
      const proton = await ensureProton(this.options.protonRoot, ctx, this.options.fetch);
      ctx.log(`Proton: ${await protonVersion(proton)}`);
    }
    // the custom game settings start as the server's defaults, so "Custom" has a file to edit
    const settings = path.join(dataDir(ctx.dir), 'Settings');
    await keepOrMakeServerFolder(ctx.dir, settings);
    const defaults = path.join(binaryDir(ctx.dir), 'VRisingServer_Data', 'StreamingAssets', 'Settings', 'ServerGameSettings.json');
    if ((await exists(defaults)) && !(await exists(path.join(settings, 'ServerGameSettings.json')))) await copyServerFile(ctx.dir, defaults, path.join(settings, 'ServerGameSettings.json'), ctx.dir);
    return {};
  }

  // the arguments of the official start script, plus everything WorldFoundry manages
  startArgs(server: Server, dir: string): string[] {
    const settings = parseVRisingSettings(server);
    const serverName = stripControlChars(server.name).trim() || 'Server';
    const password = stripControlChars(settings.password);
    return [
      '-persistentDataPath',
      dataDir(dir),
      '-logFile',
      logFile(dir),
      '-serverName',
      serverName,
      '-saveName',
      settings.saveName,
      '-gamePort',
      String(server.port),
      '-queryPort',
      String(settings.queryPort),
      '-maxUsers',
      String(settings.maxPlayers),
      ...(password === '' ? [] : ['-password', password]),
      ...(settings.mode === 'custom' ? [] : ['-preset', settings.mode]),
      '-difficultyPreset',
      settings.difficulty,
      '-listOnSteam',
      String(settings.public),
      '-listOnEOS',
      String(settings.public),
      '-rconEnabled',
      'true',
      '-rconPort',
      String(settings.rconPort),
      '-rconPassword',
      settings.rconPassword,
    ];
  }

  async planStart(server: Server, dir: string): Promise<StartPlan> {
    const settings = parseVRisingSettings(server);
    const password = stripControlChars(settings.password);
    const executable = this.executable(dir);
    await requireProgram(dir, executable, 'start');
    await keepOrMakeServerFolder(dir, path.join(dataDir(dir), 'Settings'));
    const modded = await bepinexInstalled(VRISING_THUNDERSTORE, dir);
    let answeredAt: number | null = null;
    // a stop that still waits for this server has nothing left to stop
    const dropWaitingStop = (): void => this.waitingStops.get(server.id)?.abort();
    const common = {
      port: server.port,
      startLine: msg('SERVER_STARTING_GAME', { game: 'V Rising', port: server.port }),
      notes: [msg('VRISING_LOG_FILE', { file: 'data/VRisingServer.log' }), ...(modded ? [msg('VRISING_BEPINEX_ACTIVE')] : [])],
      beforeSpawn: async () => {
        dropWaitingStop();
        // the line of the last start must not count for this one
        await removeFromServer(dir, logFile(dir)).catch(() => undefined);
      },
      javaPath: null,
      redact: [
        settings.rconPassword,
        ...(password === '' ? [] : [password]),
        ...(settings.password !== '' && settings.password !== password ? [settings.password] : []),
      ],
      afterKill: async () => dropWaitingStop(),
      readiness: async () => {
        await this.rcon(this.target(server), 'version');
        answeredAt ??= Date.now();
        return (await hasStarted(dir)) || Date.now() - answeredAt >= this.timings.readyWithoutLineMs;
      },
    };
    if (this.platform === 'win32') {
      return { kind: 'launch', plan: { ...common, command: executable, args: this.startArgs(server, dir), cwd: binaryDir(dir) } };
    }
    const proton = await installedProton(this.options.protonRoot);
    if (proton === null) throw new AppError(409, 'SERVER_FILES_MISSING', 'GE-Proton is missing. Please start the installation again.');
    await requireVulkanLoader(proton);
    // Proton's Wine with a prefix of its own per server, so the save games of two servers stay apart
    const wine = wineLaunch(proton, dir, this.options.steam.directory);
    return {
      kind: 'launch',
      plan: {
        ...common,
        command: wine.command,
        args: [executable, ...this.startArgs(server, dir)],
        cwd: binaryDir(dir),
        // only the server: the commands that prepare the prefix have the environment of wineLaunch
        env: modded ? withDoorstop(wine.env) : wine.env,
        winePrefix: wine.prefix,
        afterKill: async () => {
          await common.afterKill();
          await wine.kill();
        },
        beforeSpawn: async (wrap) => {
          await common.beforeSpawn();
          await wine.prepare(wrap);
        },
      },
    };
  }

  // Saves/ holds the save games, Settings/ the admin and ban lists and the custom game settings
  async backupLayout(_server: Server, dir: string): Promise<BackupLayout> {
    return {
      root: dataDir(dir),
      levelName: 'Saves',
      worlds: () => ['Saves'],
      configFiles: [],
      configDirs: ['Settings'],
      live: false,
      validateLevel: (level) => {
        if (level !== 'Saves') throw new AppError(422, 'BACKUP_INVALID', 'The backup does not belong to a V Rising server.');
        return level;
      },
    };
  }

  logSources(_server: Server, dir: string): LogSource[] {
    return [
      { dir: dataDir(dir), match: /^VRisingServer\.log$/i, kind: 'log' },
      // BepInEx, when mods are installed
      { dir: path.join(binaryDir(dir), 'BepInEx'), match: /^LogOutput\.log/i, kind: 'log' },
    ];
  }

  async modConfigs(): Promise<ModConfigSource[]> {
    return [bepinexConfigs(VRISING_THUNDERSTORE)];
  }

  configFiles(_server: Server, dir: string): ConfigFile[] {
    const settings = path.join(dataDir(dir), 'Settings');
    return [
      {
        key: 'gamesettings',
        label: 'ServerGameSettings.json',
        description: 'The game rules (blood drain, castle limits, PvP times …). Used when the game mode is "Custom". The default is in server/VRisingServer_Data/StreamingAssets/Settings.',
        file: path.join(settings, 'ServerGameSettings.json'),
        display: 'data/Settings/ServerGameSettings.json',
        format: 'json',
      },
      { key: 'adminlist', label: 'Admins', description: 'One Steam id per line. Admins sign in in the game console with adminauth.', file: path.join(settings, 'adminlist.txt'), display: 'data/Settings/adminlist.txt', format: 'text' },
      { key: 'banlist', label: 'Banned players', description: 'One Steam id per line.', file: path.join(settings, 'banlist.txt'), display: 'data/Settings/banlist.txt', format: 'text' },
    ];
  }
}
