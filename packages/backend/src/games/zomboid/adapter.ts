import { randomBytes, randomInt } from 'node:crypto';
import dgram from 'node:dgram';
import path from 'node:path';
import { z } from 'zod';
import type { BackupLayout } from '../../backups/world.js';
import type { Server } from '../../db/schema.js';
import { AppError } from '../../http/errors.js';
import { assertInstallFolder, keepOrMakeServerFolder, readServerText, writeServerFile } from '../../lib/server-files.js';
import { msg } from '../../messages.js';
import { stripColors } from '../../process/lines.js';
import type { LineEvent } from '../../process/patterns.js';
import { ServerNameSchema } from '../../servers/schemas.js';
import type { SteamCmd } from '../../steam/steamcmd.js';
import { readConfigText, writePlainConfigText } from '../config-files.js';
import { portsOf, takenPorts } from '../ports.js';
import { steamProgramUpdate } from '../program-update.js';
import { gameDefinition } from '../registry.js';
import { exists, parseGameSettings, requireProgram, steamInstall } from '../steam-game.js';
import type { ConfigFile, GameAdapter, InstallContext, LogSource, ModConfigSource, StartPlan } from '../types.js';
import { readIniValues, setIniValues } from './ini.js';
import { zomboidWorldImport } from './world-import.js';
import { zomboidCustomMods } from './custom-mods.js';

export const ZOMBOID_APP_ID = 380870;
export const DEFAULT_GAME_PORT = 16261;

// A server folder: server/ holds the files from SteamCMD, data/ is the game's cache folder (-cachedir) with
// Server/<profile>.ini, Saves/ and db/. Keeping them apart lets a reinstall replace the program without touching worlds.
export const binaryDir = (dir: string): string => path.join(dir, 'server');
// also the name of files and folders
export const PROFILE_NAME = /^[A-Za-z0-9_-]{1,64}$/;
export const dataDir = (dir: string): string => path.join(dir, 'data');
export const iniFile = (dir: string, profile: string): string => path.join(dataDir(dir), 'Server', `${profile}.ini`);

export const ZomboidSettingsSchema = z
  .object({
    profile: z.string().regex(PROFILE_NAME, 'Letters, digits, _ and - only'),
    branch: z.string().regex(/^[A-Za-z0-9_.-]{1,80}$/).refine((value) => !value.startsWith('-')),
    udpPort: z.number().int().min(1024).max(65535),
    // the in-game admin account of the first start; shown in the interface, needed to log in as admin
    adminPassword: z.string().min(8).max(128),
  })
  .strict();
export type ZomboidSettings = z.infer<typeof ZomboidSettingsSchema>;

export const CreateZomboidSchema = z
  .object({
    game: z.literal('zomboid'),
    name: ServerNameSchema,
    profile: z.string().regex(PROFILE_NAME).default('servertest'),
    branch: z.string().regex(/^[A-Za-z0-9_.-]{1,80}$/).refine((value) => !value.startsWith('-'), 'Invalid branch').default('public'),
    port: z.number().int().min(1024).max(65535).optional(),
    udpPort: z.number().int().min(1024).max(65535).optional(),
    maxRamMb: z.number().int().min(1024).max(262_144).default(4096),
  })
  .strict();

// What the game itself has in <profile>_SandboxVars.lua (build 41 and 42): SandboxVars with its values and tables. The
// options of a mod stand in a table with the name the mod chose. Listed with and without the name of the outer table.
const SANDBOX_SECTIONS = ['', 'Basement', 'Map', 'ZombieLore', 'ZombieConfig', 'MultiplierConfig'].flatMap((name) => [name, name === '' ? 'SandboxVars' : `SandboxVars.${name}`]);

export const parseZomboidSettings = (server: Pick<Server, 'gameSettings'>): ZomboidSettings => parseGameSettings(ZomboidSettingsSchema, server);

// The game tells servers and worlds apart by these two numbers: with the same ones, a player would share one character
// between two servers, or keep the character and the map of a world that is gone.
function newIds(values: ReadonlyMap<string, string>): Record<string, string> {
  return Object.fromEntries(['ServerPlayerID', 'ResetID'].filter((key) => values.has(key)).map((key) => [key, String(randomInt(1, 1_000_000_000))]));
}

// PZ listens on UDP; the core only checks the TCP side of the game port
export function probeUdp(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', () => {
      socket.close();
      resolve(false);
    });
    socket.bind(port, '0.0.0.0', () => socket.close(() => resolve(true)));
  });
}

// Log lines of the dedicated server (build 41 and 42). Player lines are best effort: the format is not documented.
const READY = /\*\*\* SERVER STARTED \*\*\*/;
const JOIN = /ConnectionManager: \[fully-connected\].*\busername="([^"\r\n]{1,64})"/;
const LEAVE = /ConnectionManager: \[disconnect\].*\busername="([^"\r\n]{1,64})"/;

export function classifyZomboidLine(line: string): LineEvent | null {
  if (line.length > 1000) return null;
  if (READY.test(line)) return { type: 'done' };
  const joined = JOIN.exec(line)?.[1];
  if (joined !== undefined) return { type: 'join', name: joined };
  const left = LEAVE.exec(line)?.[1];
  if (left !== undefined) return { type: 'leave', name: left };
  return null;
}

// Output of the "players" command: "Players connected (0):" (plain or after a PZ General log prefix).
// Anchored so player chat ("<Bob> Players connected (0):" or Chat log lines) cannot match.
const ZOMBOID_GENERAL_PREFIX = String.raw`(?:\[[^\]\r\n]{1,40}\]\s+)?LOG\s*:\s*General\s*,\s*\d+>(?:\s*[\d,]+>){0,2}\s*`;
const ZOMBOID_PLAYERS = new RegExp(`^(?:${ZOMBOID_GENERAL_PREFIX})?Players connected \\((\\d{1,6})\\):\\s*$`);

export function parseZomboidPlayerCount(line: string): number | null {
  const clean = stripColors(line).trim();
  if (clean.length > 400) return null;
  const match = ZOMBOID_PLAYERS.exec(clean)?.[1];
  return match === undefined ? null : Number(match);
}

export interface ZomboidAdapterOptions {
  steam: SteamCmd;
  platform?: NodeJS.Platform;
  probeUdp?: (port: number) => Promise<boolean>;
}

export class ZomboidAdapter implements GameAdapter {
  readonly definition = gameDefinition('zomboid');
  readonly sandbox = { steam: true, javaEnv: true };
  readonly programUpdate = steamProgramUpdate(ZOMBOID_APP_ID, binaryDir, (dir) => [this.startFile(dir)]);
  readonly playerCount = 'console' as const;
  readonly countQuery = { command: 'players', parse: parseZomboidPlayerCount };
  readonly worldImport = zomboidWorldImport;
  readonly customMods = zomboidCustomMods;
  readonly stopCommand = 'quit';
  announce(text: string): string {
    return `servermsg "${text}"`;
  }
  // admin commands of the server console; names are quoted, so spaces work
  readonly playerActions = [
    { id: 'kick', label: 'Kick', confirm: false, command: (name: string) => `kickuser "${name}"` },
    { id: 'ban', label: 'Ban', confirm: true, command: (name: string) => `banuser "${name}"` },
    { id: 'unban', label: 'Unban', confirm: false, command: (name: string) => `unbanuser "${name}"` },
    { id: 'admin', label: 'Make admin', confirm: true, command: (name: string) => `setaccesslevel "${name}" admin` },
    { id: 'user', label: 'Remove admin rights', confirm: false, command: (name: string) => `setaccesslevel "${name}" none` },
  ] as const;
  private readonly platform: NodeJS.Platform;

  constructor(private readonly options: ZomboidAdapterOptions) {
    this.platform = options.platform ?? process.platform;
  }

  // Server/ holds the settings; db/ the accounts of the players (the administrator is created again at the start)
  withoutWorld(_server: Server, dir: string): { leaveOut: string[]; keep: string[] } {
    return { leaveOut: [path.join(dataDir(dir), 'Saves'), path.join(dataDir(dir), 'db')], keep: [] };
  }

  async afterClone(clone: Server, dir: string): Promise<void> {
    const settings = parseZomboidSettings(clone);
    const file = iniFile(dir, settings.profile);
    const { text } = await readConfigText(dir, file);
    await writePlainConfigText(
      dir,
      file,
      setIniValues(text, {
        DefaultPort: String(clone.port),
        UDPPort: String(settings.udpPort),
        ...newIds(readIniValues(text)),
      }),
    );
  }

  // The backup made before holds the settings file with the old numbers, so a restored world gets them back
  async afterReset(server: Server, dir: string): Promise<void> {
    const file = iniFile(dir, parseZomboidSettings(server).profile);
    const { text } = await readConfigText(dir, file);
    const ids = newIds(readIniValues(text));
    if (Object.keys(ids).length > 0) await writePlainConfigText(dir, file, setIniValues(text, ids));
  }

  // Server/ (settings), Saves/ (the world) and db/ (players) belong together; the game has no "pause saving",
  // so its backups run while the server is stopped
  async backupLayout(server: Server, dir: string): Promise<BackupLayout> {
    const { profile } = parseZomboidSettings(server);
    return {
      root: dataDir(dir),
      levelName: profile,
      worlds: () => ['Server', 'Saves', 'db'],
      configFiles: [],
      configDirs: [],
      live: false,
      saveCommand: 'save',
      validateLevel: (level) => {
        if (!PROFILE_NAME.test(level)) throw new AppError(422, 'BACKUP_INVALID', 'The backup belongs to an invalid profile name.');
        return level;
      },
    };
  }

  logSources(_server: Server, dir: string): LogSource[] {
    return [
      { dir: dataDir(dir), match: /^server-console\.txt$/i, kind: 'log' },
      // older ones are moved into a folder per day
      { dir: path.join(dataDir(dir), 'Logs'), match: /\.txt$/i, kind: 'log', depth: 1 },
      { dir: binaryDir(dir), match: /^hs_err_pid\d+\.log$/i, kind: 'crash' },
    ];
  }

  async modConfigs(server: Server): Promise<ModConfigSource[]> {
    return [
      { folder: 'data/Server', files: [`${parseZomboidSettings(server).profile}_SandboxVars.lua`], gameSections: SANDBOX_SECTIONS },
      // where the scripts of a mod write their own files
      { folder: 'data/Lua', maxDepth: 3 },
    ];
  }

  configFiles(server: Server, dir: string): ConfigFile[] {
    const { profile } = parseZomboidSettings(server);
    const file = (name: string): { file: string; display: string } => ({ file: path.join(dataDir(dir), 'Server', name), display: `data/Server/${name}` });
    return [
      { key: 'ini', label: 'Server settings', description: 'Name, password, player limit, PvP, Workshop items and mods (Key=Value).', format: 'ini', ...file(`${profile}.ini`) },
      { key: 'sandbox', label: 'Sandbox settings', description: 'World rules: zombies, loot, day length, start conditions. Created on the first start.', format: 'lua', ...file(`${profile}_SandboxVars.lua`) },
      { key: 'spawnregions', label: 'Spawn regions', description: 'Where new players can start. Created on the first start.', format: 'lua', ...file(`${profile}_spawnregions.lua`) },
      { key: 'spawnpoints', label: 'Spawn points', description: 'Exact start points per profession. Created on the first start.', format: 'lua', ...file(`${profile}_spawnpoints.lua`) },
    ];
  }

  // The ports in the .ini decide where the game listens; the server row follows them, and taken ports are refused.
  async checkConfig(server: Server, file: ConfigFile, text: string, others: Server[]): Promise<Partial<Server>> {
    if (file.key !== 'ini') return {};
    const values = readIniValues(text);
    const settings = parseZomboidSettings(server);
    const read = (key: string, fallback: number): number => {
      const raw = values.get(key);
      if (raw === undefined) return fallback;
      const port = Number(raw.trim());
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new AppError(422, 'PORT_INVALID', `${key} must be a port from 1024 to 65535.`);
      return port;
    };
    const port = read('DefaultPort', server.port);
    const udpPort = read('UDPPort', settings.udpPort);
    if (port === udpPort) throw new AppError(422, 'PORT_INVALID', 'DefaultPort and UDPPort must differ.');
    for (const other of others) {
      if (other.id === server.id) continue;
      const used = new Set(portsOf(other));
      for (const candidate of [port, udpPort]) {
        if (used.has(candidate)) throw new AppError(409, 'PORT_IN_USE', `Port ${candidate} is already used by another server.`, { port: candidate }, { port: candidate });
      }
    }
    if (port === server.port && udpPort === settings.udpPort) return {};
    return { port, gameSettings: JSON.stringify({ ...settings, udpPort }) };
  }

  classifyLine(line: string): LineEvent | null {
    return classifyZomboidLine(line);
  }

  async createColumns(raw: unknown, others: Server[]): Promise<Partial<Server>> {
    const input = CreateZomboidSchema.parse(raw);
    const taken = takenPorts(others);
    let port = input.port ?? DEFAULT_GAME_PORT;
    if (input.port === undefined) while (taken.has(port) || taken.has(port + 1)) port += 2;
    const udpPort = input.udpPort ?? port + 1;
    if (udpPort === port) throw new AppError(422, 'PORT_INVALID', 'The two UDP ports must differ.');
    for (const candidate of [port, udpPort]) {
      if (taken.has(candidate)) throw new AppError(409, 'PORT_IN_USE', `Port ${candidate} is already used by another server.`, { port: candidate }, { port: candidate });
    }
    const settings: ZomboidSettings = { profile: input.profile, branch: input.branch, udpPort, adminPassword: randomBytes(12).toString('base64url') };
    return {
      name: input.name,
      loader: 'vanilla',
      mcVersion: '',
      port,
      maxRamMb: input.maxRamMb,
      minRamMb: Math.min(1024, input.maxRamMb),
      // anonymous SteamCMD downloads need no license step from WorldFoundry; the game's own terms apply to the user
      eulaAccepted: true,
      gameSettings: JSON.stringify(settings),
    };
  }

  installTitle(server: Server): string {
    return `Project Zomboid (Steam branch ${parseZomboidSettings(server).branch})`;
  }

  async validateInstall(server: Server): Promise<void> {
    parseZomboidSettings(server);
    if (this.platform !== 'linux' && this.platform !== 'win32') throw new AppError(422, 'STEAMCMD_PLATFORM', 'SteamCMD servers are supported on Windows and Linux only.');
  }

  checkInstallFolder(_server: Server, dir: string): Promise<void> {
    return assertInstallFolder(dir, binaryDir(dir));
  }

  async install(server: Server, ctx: InstallContext): Promise<Partial<Server>> {
    const settings = parseZomboidSettings(server);
    await steamInstall(ctx, { steam: this.options.steam, appId: ZOMBOID_APP_ID, branch: settings.branch, title: 'Project Zomboid', dir: binaryDir(ctx.dir), check: () => this.checkInstallFolder(server, ctx.dir) });
    await requireProgram(ctx.dir, this.startFile(ctx.dir), 'install');
    // the first settings: ports and name; everything else is created by the game on its first start
    const ini = iniFile(ctx.dir, settings.profile);
    const { text } = await readConfigText(ctx.dir, ini);
    await writePlainConfigText(
      ctx.dir,
      ini,
      setIniValues(text, {
        DefaultPort: String(server.port),
        UDPPort: String(settings.udpPort),
        ...(readIniValues(text).has('PublicName') ? {} : { PublicName: server.name }),
      }),
    );
    ctx.log(`Settings: ${path.relative(ctx.dir, ini)}`);
    return {};
  }

  private startFile(dir: string): string {
    return this.platform === 'win32' ? path.join(binaryDir(dir), 'jre64', 'bin', 'java.exe') : path.join(binaryDir(dir), 'start-server.sh');
  }

  async planStart(server: Server, dir: string): Promise<StartPlan> {
    const settings = parseZomboidSettings(server);
    const bin = binaryDir(dir);
    const start = this.startFile(dir);
    await requireProgram(dir, start, 'start');
    const cache = path.resolve(dataDir(dir));
    await keepOrMakeServerFolder(dir, cache);
    // the game listens on the ports in the file: they must be the checked ones of this server, however the file spells them
    const ini = iniFile(dir, settings.profile);
    const { text } = await readConfigText(dir, ini);
    await writePlainConfigText(dir, ini, setIniValues(text, { DefaultPort: String(server.port), UDPPort: String(settings.udpPort) }));
    // without a player database the dedicated server waits for an admin password on the console
    const firstStart = !(await exists(path.join(cache, 'db', `${settings.profile}.db`)));
    const gameArgs = ['-servername', settings.profile, `-cachedir=${cache}`, ...(firstStart ? ['-adminpassword', settings.adminPassword] : [])];
    const memory = [`-Xms${Math.min(server.minRamMb, server.maxRamMb)}m`, `-Xmx${server.maxRamMb}m`];

    let command: string;
    let args: string[];
    if (this.platform === 'win32') {
      // the bundled Java directly, so no user value ever passes through cmd.exe
      command = start;
      args = [...memory, '-Dzomboid.steam=1', '-Dzomboid.znetlog=1', '-Djava.library.path=natives/;win64/;.', '-cp', 'java/;java/*', 'zombie.network.GameServer', ...gameArgs];
    } else {
      // start-server.sh reads the heap size from ProjectZomboid64.json, not from its arguments
      const json = path.join(bin, 'ProjectZomboid64.json');
      let config: { vmArgs?: unknown };
      try {
        config = JSON.parse(await readServerText(dir, json)) as { vmArgs?: unknown };
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(409, 'SERVER_FILES_MISSING', 'ProjectZomboid64.json is missing or damaged. Please start the installation again.');
      }
      if (!Array.isArray(config.vmArgs) || !config.vmArgs.every((value) => typeof value === 'string')) {
        throw new AppError(409, 'SERVER_FILES_MISSING', 'ProjectZomboid64.json has no valid vmArgs. Please start the installation again.');
      }
      config.vmArgs = [...config.vmArgs.filter((value) => !/^-Xm[sx]/.test(value)), ...memory];
      await writeServerFile(dir, json, `${JSON.stringify(config, null, 2)}\n`);
      command = '/bin/bash';
      args = [start, ...gameArgs];
    }
    const probe = this.options.probeUdp ?? probeUdp;
    return {
      kind: 'launch',
      plan: {
        command,
        args,
        cwd: bin,
        port: server.port,
        startLine: msg('SERVER_STARTING_GAME', { game: 'Project Zomboid', port: server.port }),
        notes: [],
        beforeSpawn: async () => {
          for (const port of [server.port, settings.udpPort]) {
            if (!(await probe(port))) throw new AppError(409, 'PORT_IN_USE', `UDP port ${port} is already in use by another program.`, { port }, { port });
          }
        },
        javaPath: null,
        redact: [settings.adminPassword],
      },
    };
  }
}
