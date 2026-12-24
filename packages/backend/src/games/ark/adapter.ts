import { randomBytes } from 'node:crypto';
import { cp } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { BackupLayout } from '../../backups/world.js';
import type { Server } from '../../db/schema.js';
import { AppError } from '../../http/errors.js';
import { rconCommand } from '../../lib/rcon.js';
import { removeTree } from '../../lib/remove-tree.js';
import { assertInstallFolder, inServerFolder, labelOf, rethrowDeleteError } from '../../lib/server-files.js';
import { msg } from '../../messages.js';
import type { LineEvent } from '../../process/patterns.js';
import { ServerNameSchema } from '../../servers/schemas.js';
import type { SteamCmd } from '../../steam/steamcmd.js';
import { readConfigText } from '../config-files.js';
import { takenPorts } from '../ports.js';
import { steamProgramUpdate } from '../program-update.js';
import { gameDefinition } from '../registry.js';
import { exists, parseGameSettings, requireProgram, steamInstall } from '../steam-game.js';
import type { ConfigFile, GameAdapter, InstallContext, LogSource, ModConfigSource, StartPlan } from '../types.js';
import { getSectionValue } from './ini.js';
import { arkWorldImport } from './world-import.js';
import { arkCustomMods, customArkIds } from './custom-mods.js';

export const ARK_APP_ID = 376030;
export const ARK_WORKSHOP_APP = 346110;

// The official maps of ARK: Survival Evolved and the names the server expects
export const ARK_MAPS = {
  TheIsland: 'The Island',
  TheCenter: 'The Center',
  ScorchedEarth_P: 'Scorched Earth',
  Ragnarok: 'Ragnarok',
  Aberration_P: 'Aberration',
  Extinction: 'Extinction',
  Valguero_P: 'Valguero',
  Genesis: 'Genesis: Part 1',
  CrystalIsles: 'Crystal Isles',
  Gen2: 'Genesis: Part 2',
  LostIsland: 'Lost Island',
  Fjordur: 'Fjordur',
} as const;
export type ArkMap = keyof typeof ARK_MAPS;
const MAP_IDS = Object.keys(ARK_MAPS) as [ArkMap, ...ArkMap[]];

export const binaryDir = (dir: string): string => path.join(dir, 'server');
export const savedDir = (dir: string): string => path.join(binaryDir(dir), 'ShooterGame', 'Saved');

export const ArkSettingsSchema = z
  .object({
    map: z.enum(MAP_IDS),
    maxPlayers: z.number().int().min(1).max(200),
    peerPort: z.number().int().min(1024).max(65535),
    queryPort: z.number().int().min(1024).max(65535),
    rconPort: z.number().int().min(1024).max(65535),
    // in-game admin password, also the RCON password; WorldFoundry creates it and shows it to the owner
    adminPassword: z.string().min(8).max(128),
  })
  .strict();
export type ArkSettings = z.infer<typeof ArkSettingsSchema>;

// characters that would break the ?Key=Value list of the command line
const SAFE_NAME = /^[^?"\\\u0000-\u001f\u007f]{1,60}$/;
const sanitizeArkOption = (value: string): string => value.replace(/[?"\\\u0000-\u001f\u007f]/g, '');

export const CreateArkSchema = z
  .object({
    game: z.literal('ark'),
    name: ServerNameSchema.regex(SAFE_NAME, 'No ?, quotes or backslashes'),
    map: z.enum(MAP_IDS).default('TheIsland'),
    maxPlayers: z.number().int().min(1).max(200).default(70),
    port: z.number().int().min(1024).max(65534).optional(),
    queryPort: z.number().int().min(1024).max(65535).optional(),
    rconPort: z.number().int().min(1024).max(65535).optional(),
  })
  .strict();

// The mods of both ARK games have no files of their own: each reads a section of GameUserSettings.ini or Game.ini that its
// author named. These are the sections of the game itself.
const ARK_SECTIONS = [
  'ServerSettings',
  'SessionSettings',
  'MessageOfTheDay',
  'MultiHome',
  'ModInstaller',
  'ScalabilityGroups',
  // the options of an official map
  'Ragnarok',
  '/Script/Engine.*',
  '/Script/ShooterGame.*',
];
export const arkModConfigs = (platformDir: string): ModConfigSource[] => [
  { folder: `server/ShooterGame/Saved/Config/${platformDir}`, files: ['GameUserSettings.ini', 'Game.ini'], gameSections: ARK_SECTIONS },
];

export const parseArkSettings = (server: Pick<Server, 'gameSettings'>): ArkSettings => parseGameSettings(ArkSettingsSchema, server);

// "0. Bob, 76561198000000001" per player (Survival Ascended: the 32 hex digits of an Epic account); "No Players
// Connected" when empty. Community-documented format.
export function parseListPlayers(text: string): Array<{ name: string; steamId: string }> {
  const players: Array<{ name: string; steamId: string }> = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*\d+\.\s+(.+?),\s*(\d{15,20}|[0-9a-f]{32})\s*$/i.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) players.push({ name: match[1], steamId: match[2] });
  }
  return players;
}

// What "ListPlayers" says about the players. An empty or unknown answer is not an empty server: the automatic stop
// relies on the count.
export function listedPlayers(text: string): { players: Array<{ name: string; steamId: string }>; names: string[] | null; count: number | null } {
  const players = parseListPlayers(text);
  if (players.length === 0 && !/No Players Connected/i.test(text)) return { players, names: null, count: null };
  return { players, names: players.map((player) => player.name), count: text.split(/\r?\n/).filter((line) => /^\s*\d+\.\s/.test(line)).length };
}

export type Rcon = (options: { port: number; password: string }, command: string) => Promise<string>;

export interface ArkAdapterOptions {
  steam: SteamCmd;
  platform?: NodeJS.Platform;
  rcon?: Rcon;
}

export class ArkAdapter implements GameAdapter {
  readonly definition = gameDefinition('ark');
  readonly sandbox = { steam: true };
  readonly programUpdate = steamProgramUpdate(ARK_APP_ID, binaryDir, (dir) => [this.executable(dir)]);
  readonly playerCount = 'poll' as const;
  // the server reads no console input: commands, players and the clean stop go through RCON
  readonly worldImport = arkWorldImport;
  readonly customMods = arkCustomMods((dir) => this.gameUserSettings(dir));
  readonly stopCommand = null;
  announce(text: string): string {
    return `ServerChat ${text}`;
  }
  readonly stopSignal = 'SIGINT' as const;
  private readonly platform: NodeJS.Platform;
  private readonly rcon: Rcon;
  // name -> Steam id from the last player list, per server, so actions can work by name
  private readonly known = new Map<string, Map<string, string>>();

  readonly playerActions = [
    { id: 'kick', label: 'Kick', confirm: false, command: (who: string) => `KickPlayer ${who}` },
    { id: 'ban', label: 'Ban', confirm: true, command: (who: string) => `BanPlayer ${who}` },
    { id: 'unban', label: 'Unban', confirm: false, command: (who: string) => `UnbanPlayer ${who}` },
  ] as const;

  constructor(private readonly options: ArkAdapterOptions) {
    this.platform = options.platform ?? process.platform;
    this.rcon = options.rcon ?? ((rcon, command) => rconCommand(rcon, command));
  }

  private get platformDir(): string {
    return this.platform === 'win32' ? 'WindowsServer' : 'LinuxServer';
  }

  executable(dir: string): string {
    return this.platform === 'win32'
      ? path.join(binaryDir(dir), 'ShooterGame', 'Binaries', 'Win64', 'ShooterGameServer.exe')
      : path.join(binaryDir(dir), 'ShooterGame', 'Binaries', 'Linux', 'ShooterGameServer');
  }

  gameUserSettings(dir: string): string {
    return path.join(savedDir(dir), 'Config', this.platformDir, 'GameUserSettings.ini');
  }

  classifyLine(): LineEvent | null {
    return null;
  }

  checkName(_server: Server, name: string): void {
    if (!SAFE_NAME.test(name)) {
      throw new AppError(422, 'VALUE_INVALID', 'The server name must not contain "?", quotes, backslashes or control characters.', undefined, { what: 'server name' });
    }
  }

  async createColumns(raw: unknown, others: Server[]): Promise<Partial<Server>> {
    const input = CreateArkSchema.parse(raw);
    const taken = takenPorts(others);
    const free = (from: number, count: number): number => {
      let start = from;
      while (Array.from({ length: count }, (_, index) => start + index).some((port) => taken.has(port))) start += count;
      return start;
    };
    const port = input.port ?? free(7777, 2);
    if (taken.has(port) || taken.has(port + 1)) throw new AppError(409, 'PORT_IN_USE', `Port ${taken.has(port) ? port : port + 1} is already used by another server.`, { port }, { port });
    taken.add(port);
    taken.add(port + 1);
    const queryPort = input.queryPort ?? free(27015, 1);
    taken.add(queryPort);
    const rconPort = input.rconPort ?? free(27020, 1);
    if (new Set([port, port + 1, queryPort, rconPort]).size !== 4) throw new AppError(422, 'PORT_INVALID', 'The game, peer, query and RCON ports must all differ.');
    const settings: ArkSettings = { map: input.map, maxPlayers: input.maxPlayers, peerPort: port + 1, queryPort, rconPort, adminPassword: randomBytes(12).toString('base64url') };
    return { name: input.name, loader: 'vanilla', mcVersion: '', port, maxRamMb: 8192, minRamMb: 1024, eulaAccepted: true, gameSettings: JSON.stringify(settings) };
  }

  installTitle(): string {
    return 'ARK: Survival Evolved';
  }

  async validateInstall(server: Server): Promise<void> {
    parseArkSettings(server);
    if (this.platform !== 'linux' && this.platform !== 'win32') throw new AppError(422, 'STEAMCMD_PLATFORM', 'SteamCMD servers are supported on Windows and Linux only.');
  }

  // server/ also holds the worlds, which may lie on another disk
  checkInstallFolder(_server: Server, dir: string): Promise<void> {
    return assertInstallFolder(dir, binaryDir(dir), [path.join(savedDir(dir), 'SavedArks')]);
  }

  async install(server: Server, ctx: InstallContext): Promise<Partial<Server>> {
    await steamInstall(ctx, { steam: this.options.steam, appId: ARK_APP_ID, branch: 'public', title: 'ARK', dir: binaryDir(ctx.dir), check: () => this.checkInstallFolder(server, ctx.dir) });
    await requireProgram(ctx.dir, this.executable(ctx.dir), 'install');
    return {};
  }

  async activeMods(dir: string): Promise<string[]> {
    const { text } = await readConfigText(dir, this.gameUserSettings(dir));
    return (getSectionValue(text, 'ServerSettings', 'ActiveMods') ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter((id) => /^\d{1,20}$/.test(id));
  }

  async planStart(server: Server, dir: string): Promise<StartPlan> {
    const settings = parseArkSettings(server);
    const executable = this.executable(dir);
    await requireProgram(dir, executable, 'start');
    // uploaded mods are already in place; only Workshop mods make the server run SteamCMD (-automanagedmods)
    const custom = new Set(await customArkIds(dir));
    const mods = (await this.activeMods(dir)).filter((id) => !custom.has(id));
    if (mods.length > 0 && this.platform === 'linux') {
      // -automanagedmods runs the SteamCMD the server ships beside the engine; ARK does not bring it on Linux
      const target = path.join(binaryDir(dir), 'Engine', 'Binaries', 'ThirdParty', 'SteamCMD', 'Linux');
      if (!(await exists(path.join(target, 'steamcmd.sh')))) {
        await this.options.steam.prepare(new AbortController().signal, () => undefined);
        await inServerFolder(dir, target, async (folder) => {
          // only the program itself: the folder of a configured SteamCMD may hold anything else
          for (const entry of ['steamcmd.sh', 'linux32', 'linux64']) {
            const from = path.join(this.options.steam.directory, entry);
            if (!(await exists(from))) continue;
            // a link in its place must not be followed
            await removeTree(folder, entry).catch((error: unknown) => {
              rethrowDeleteError(error, labelOf(dir, path.join(target, entry)));
            });
            await cp(from, path.join(folder, entry), { recursive: true });
          }
        });
      }
    }
    const sessionName = sanitizeArkOption(server.name).trim() || 'Server';
    const query = [
      settings.map,
      'listen',
      `SessionName=${sessionName}`,
      `Port=${server.port}`,
      `QueryPort=${settings.queryPort}`,
      `MaxPlayers=${settings.maxPlayers}`,
      'RCONEnabled=True',
      `RCONPort=${settings.rconPort}`,
      `ServerAdminPassword=${settings.adminPassword}`,
    ].join('?');
    const rcon = { port: settings.rconPort, password: settings.adminPassword };
    return {
      kind: 'launch',
      plan: {
        command: executable,
        args: [query, '-server', '-log', ...(mods.length > 0 ? ['-automanagedmods'] : [])],
        cwd: path.dirname(executable),
        port: server.port,
        startLine: msg('SERVER_STARTING_GAME', { game: 'ARK', port: server.port }),
        notes: [],
        beforeSpawn: async () => undefined,
        javaPath: null,
        redact: [settings.adminPassword],
        readiness: async () => {
          await this.rcon(rcon, 'GetGameLog');
          return true;
        },
      },
    };
  }

  async sendCommand(server: Server, _dir: string, command: string): Promise<string[]> {
    const settings = parseArkSettings(server);
    const answer = await this.rcon({ port: settings.rconPort, password: settings.adminPassword }, command);
    return answer.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line !== '');
  }

  // saveworld first, so nothing since the last autosave is lost, then doexit
  async stop(server: Server): Promise<void> {
    const settings = parseArkSettings(server);
    const rcon = { port: settings.rconPort, password: settings.adminPassword };
    await this.rcon(rcon, 'SaveWorld');
    await this.rcon(rcon, 'DoExit');
  }

  async playerList(server: Server): Promise<{ names: string[] | null; count: number | null }> {
    const settings = parseArkSettings(server);
    const { players, names, count } = listedPlayers(await this.rcon({ port: settings.rconPort, password: settings.adminPassword }, 'ListPlayers'));
    this.known.set(server.id, new Map(players.map((player) => [player.name, player.steamId])));
    return { names, count };
  }

  // the player actions of ARK need the Steam id; a name is looked up in the last player list
  resolvePlayer(serverId: string, nameOrId: string): string {
    if (/^\d{15,20}$/.test(nameOrId)) return nameOrId;
    const id = this.known.get(serverId)?.get(nameOrId);
    if (id === undefined) throw new AppError(422, 'PLAYER_ID_UNKNOWN', 'ARK needs the Steam id of a player who is not online (17 digits).');
    return id;
  }

  // SavedArks holds the world, the players and the tribes; the server is stopped for the copy
  async backupLayout(_server: Server, dir: string): Promise<BackupLayout> {
    return {
      root: savedDir(dir),
      levelName: 'SavedArks',
      worlds: () => ['SavedArks'],
      configFiles: [],
      configDirs: ['Config'],
      live: false,
      saveCommand: 'SaveWorld',
      validateLevel: (level) => {
        if (level !== 'SavedArks') throw new AppError(422, 'BACKUP_INVALID', 'The backup does not belong to an ARK server.');
        return level;
      },
    };
  }

  logSources(_server: Server, dir: string): LogSource[] {
    return [
      { dir: path.join(savedDir(dir), 'Logs'), match: /\.log$/i, kind: 'log' },
      { dir: path.join(savedDir(dir), 'Logs'), match: /\.crashstack$/i, kind: 'crash' },
    ];
  }

  async modConfigs(): Promise<ModConfigSource[]> {
    return arkModConfigs(this.platformDir);
  }

  configFiles(_server: Server, dir: string): ConfigFile[] {
    const folder = path.join(savedDir(dir), 'Config', this.platformDir);
    const display = `server/ShooterGame/Saved/Config/${this.platformDir}`;
    return [
      { key: 'gameusersettings', label: 'GameUserSettings.ini', description: 'Server settings ([ServerSettings]): difficulty, rates, PvE, passwords, ActiveMods. Created on the first start.', file: path.join(folder, 'GameUserSettings.ini'), display: `${display}/GameUserSettings.ini`, format: 'ini' },
      { key: 'game', label: 'Game.ini', description: 'Detailed game rules (breeding, loot, level caps, engram points). Optional: the game does not create this file and runs on its defaults without it.', file: path.join(folder, 'Game.ini'), display: `${display}/Game.ini`, format: 'ini' },
    ];
  }
}
