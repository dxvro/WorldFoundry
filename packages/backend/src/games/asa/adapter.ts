import { randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { BackupLayout } from '../../backups/world.js';
import type { Server } from '../../db/schema.js';
import { AppError } from '../../http/errors.js';
import { rconCommand } from '../../lib/rcon.js';
import { assertInstallFolder } from '../../lib/server-files.js';
import { msg } from '../../messages.js';
import type { LineEvent } from '../../process/patterns.js';
import { ServerNameSchema } from '../../servers/schemas.js';
import type { SteamCmd } from '../../steam/steamcmd.js';
import { arkModConfigs, listedPlayers, type Rcon } from '../ark/adapter.js';
import { takenPorts } from '../ports.js';
import { steamProgramUpdate } from '../program-update.js';
import { gameDefinition } from '../registry.js';
import { allocatePorts, allocateSingle, exists, parseGameSettings, requireProgram, safeText, steamInstall } from '../steam-game.js';
import type { ConfigFile, GameAdapter, InstallContext, LogSource, ModConfigSource, StartPlan, WorldImportSupport } from '../types.js';
import { findDirs, moveInto, noWorld } from '../../worldio/game-world.js';
import { ensureProton, installedProton, protonVersion, requireVulkanLoader, wineLaunch } from './proton.js';

export const ASA_APP_ID = 2430930;
export const DEFAULT_PORT = 7777;
export const DEFAULT_RCON_PORT = 27020;

// map ids of the official maps (the _WP suffix is part of the name the server expects)
export const ASA_MAPS: Record<string, string> = {
  TheIsland_WP: 'The Island',
  ScorchedEarth_WP: 'Scorched Earth',
  TheCenter_WP: 'The Center',
  Aberration_WP: 'Aberration',
  Extinction_WP: 'Extinction',
  Astraeos_WP: 'Astraeos',
  Ragnarok_WP: 'Ragnarok',
  Valguero_WP: 'Valguero',
};
const MAP_IDS = Object.keys(ASA_MAPS) as [string, ...string[]];

export const binaryDir = (dir: string): string => path.join(dir, 'server');
export const savedDir = (dir: string): string => path.join(binaryDir(dir), 'ShooterGame', 'Saved');

const MOD_ID = /^\d{1,12}$/;

export const AsaSettingsSchema = z
  .object({
    map: z.enum(MAP_IDS),
    maxPlayers: z.number().int().min(1).max(127),
    password: z.string().max(64),
    adminPassword: z.string().min(8).max(64),
    rconPort: z.number().int(),
    // CurseForge project ids; the server downloads them itself
    mods: z.array(z.string().regex(MOD_ID)).max(200),
    // the anti-cheat; servers created before this setting do not have the field
    battleye: z.boolean().default(false),
    // all platforms may join unless switched off (-ServerPlatform=PC); servers created before this setting lack the field
    crossplay: z.boolean().default(true),
  })
  .strict();
export type AsaSettings = z.infer<typeof AsaSettingsSchema>;

export const CreateAsaSchema = z
  .object({
    game: z.literal('asa'),
    name: ServerNameSchema,
    map: z.enum(MAP_IDS).default('TheIsland_WP'),
    maxPlayers: z.number().int().min(1).max(127).default(20),
    password: z.string().max(64).default(''),
    port: z.number().int().min(1024).max(65535).optional(),
  })
  .strict();

export const EditAsaSchema = z
  .object({ map: z.enum(MAP_IDS), maxPlayers: z.number().int().min(1).max(127), password: z.string().max(64), mods: z.array(z.string().regex(MOD_ID)).max(200), battleye: z.boolean(), crossplay: z.boolean() })
  .partial()
  .strict();

export const parseAsaSettings = (server: Pick<Server, 'gameSettings'>): AsaSettings => parseGameSettings(AsaSettingsSchema, server);

// name and password travel inside the ?-separated launch options
function checkAsaText(value: string, what: string): void {
  safeText(value, what);
  if (value.includes('?')) throw new AppError(422, 'VALUE_INVALID', `The ${what} must not contain "?".`, undefined, { what });
}

const sanitizeAsaOption = (value: string): string => value.replace(/[?"\\\u0000-\u001f\u007f]/g, '');

// A save from another server: SavedArks/<Map>_WP/<Map>_WP.ark with the .arkprofile and .arktribe files beside it
export const asaWorldImport: WorldImportSupport = {
  native: async (staged, out, ctx) => {
    const holders = await findDirs(staged, (_dir, files) => files.some((name) => /^[A-Za-z0-9]+_WP\.ark$/.test(name)));
    const holder = holders[0];
    if (holder === undefined) throw noWorld('ARK: Survival Ascended', 'a map folder with <Map>_WP.ark (ShooterGame/Saved/SavedArks/<Map>_WP)');
    const mapFile = (await readdir(holder)).find((name) => /^[A-Za-z0-9]+_WP\.ark$/.test(name)) ?? '';
    const map = mapFile.replace(/\.ark$/, '');
    await moveInto(holder, path.join(out, 'SavedArks', map));
    const current = parseAsaSettings(ctx.server).map;
    return { worlds: ['SavedArks'], configItems: [], warnings: current === map ? [] : [msg('GAME_IMPORT_ARK_MAP', { found: map, map: ASA_MAPS[current] ?? current })] };
  },
};

export interface AsaAdapterOptions {
  steam: SteamCmd;
  // <data>/runtimes/proton, where GE-Proton is kept
  protonRoot: string;
  platform?: NodeJS.Platform;
  rcon?: Rcon;
  fetch?: typeof fetch;
}

export class AsaAdapter implements GameAdapter {
  readonly definition = gameDefinition('asa');
  readonly sandbox = { steam: true };
  readonly programUpdate = steamProgramUpdate(ASA_APP_ID, binaryDir, (dir) => [this.windowsExecutable(dir), this.linuxExecutable(dir)]);
  readonly playerCount = 'poll' as const;
  readonly worldImport = asaWorldImport;
  // no console input: RCON for commands and players, SaveWorld + DoExit for a clean stop
  readonly stopCommand = null;
  announce(text: string): string {
    return `ServerChat ${text}`;
  }
  readonly playerActions = [
    { id: 'kick', label: 'Kick', confirm: false, command: (id: string) => `KickPlayer ${id}` },
    { id: 'ban', label: 'Ban', confirm: true, command: (id: string) => `BanPlayer ${id}` },
    { id: 'unban', label: 'Unban', confirm: false, command: (id: string) => `UnbanPlayer ${id}` },
  ];
  private readonly platform: NodeJS.Platform;
  private readonly rcon: Rcon;
  // the id ARK needs for kick and ban, per server and player name, from the last ListPlayers
  private readonly ids = new Map<string, Map<string, string>>();

  constructor(private readonly options: AsaAdapterOptions) {
    this.platform = options.platform ?? process.platform;
    this.rcon = options.rcon ?? ((target, command) => rconCommand(target, command));
  }

  windowsExecutable(dir: string): string {
    return path.join(binaryDir(dir), 'ShooterGame', 'Binaries', 'Win64', 'ArkAscendedServer.exe');
  }

  // a native Linux build, should the game ever ship one; until then Proton runs the Windows build
  linuxExecutable(dir: string): string {
    return path.join(binaryDir(dir), 'ShooterGame', 'Binaries', 'Linux', 'ArkAscendedServer');
  }

  classifyLine(): LineEvent | null {
    return null;
  }

  private target(server: Server): { port: number; password: string } {
    const settings = parseAsaSettings(server);
    return { port: settings.rconPort, password: settings.adminPassword };
  }

  async sendCommand(server: Server, _dir: string, command: string): Promise<string[]> {
    const answer = await this.rcon(this.target(server), command);
    return answer.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line !== '');
  }

  async stop(server: Server): Promise<void> {
    await this.rcon(this.target(server), 'SaveWorld');
    await this.rcon(this.target(server), 'DoExit');
  }

  async playerList(server: Server): Promise<{ names: string[] | null; count: number | null }> {
    const { players, names, count } = listedPlayers(await this.rcon(this.target(server), 'ListPlayers'));
    this.ids.set(server.id, new Map(players.map((player) => [player.name, player.steamId])));
    return { names, count };
  }

  resolvePlayer(serverId: string, nameOrId: string): string {
    return this.ids.get(serverId)?.get(nameOrId) ?? nameOrId;
  }

  checkName(_server: Server, name: string): void {
    checkAsaText(name, 'server name');
  }

  async createColumns(raw: unknown, others: Server[]): Promise<Partial<Server>> {
    const input = CreateAsaSchema.parse(raw);
    checkAsaText(input.name, 'server name');
    if (input.password !== '') checkAsaText(input.password, 'password');
    const taken = takenPorts(others);
    const port = allocatePorts(input.port, DEFAULT_PORT, [0], taken);
    taken.add(port);
    const rconPort = allocateSingle(undefined, DEFAULT_RCON_PORT, taken);
    const settings: AsaSettings = { map: input.map, maxPlayers: input.maxPlayers, password: input.password, adminPassword: randomBytes(12).toString('base64url'), rconPort, mods: [], battleye: false, crossplay: true };
    return { name: input.name, loader: 'vanilla', mcVersion: '', port, maxRamMb: 16_384, minRamMb: 1024, eulaAccepted: true, gameSettings: JSON.stringify(settings) };
  }

  async applySettings(server: Server, raw: unknown): Promise<Partial<Server>> {
    const patch = EditAsaSchema.parse(raw);
    if (patch.battleye === true && this.platform !== 'win32') throw new AppError(422, 'BATTLEYE_WINDOWS_ONLY', 'BattlEye works only when WorldFoundry runs on Windows.');
    const next = { ...parseAsaSettings(server), ...patch };
    if (patch.password !== undefined && patch.password !== '') checkAsaText(patch.password, 'password');
    return { gameSettings: JSON.stringify(AsaSettingsSchema.parse({ ...next, mods: [...new Set(next.mods)] })) };
  }

  installTitle(): string {
    return this.platform === 'win32' ? 'ARK: Survival Ascended' : 'ARK: Survival Ascended (Windows server through GE-Proton)';
  }

  async validateInstall(server: Server): Promise<void> {
    parseAsaSettings(server);
    if (this.platform !== 'linux' && this.platform !== 'win32') throw new AppError(422, 'STEAMCMD_PLATFORM', 'SteamCMD servers are supported on Windows and Linux only.');
  }

  // server/ also holds the worlds, which may lie on another disk
  checkInstallFolder(_server: Server, dir: string): Promise<void> {
    return assertInstallFolder(dir, binaryDir(dir), [path.join(savedDir(dir), 'SavedArks')]);
  }

  async install(server: Server, ctx: InstallContext): Promise<Partial<Server>> {
    await steamInstall(ctx, {
      steam: this.options.steam,
      appId: ASA_APP_ID,
      branch: 'public',
      title: 'ARK: Survival Ascended',
      dir: binaryDir(ctx.dir),
      check: () => this.checkInstallFolder(server, ctx.dir),
      ...(this.platform === 'win32' ? {} : { platformType: 'windows' as const }),
    });
    if (this.platform !== 'win32' && !(await exists(this.linuxExecutable(ctx.dir)))) {
      const proton = await ensureProton(this.options.protonRoot, ctx, this.options.fetch);
      ctx.log(`Proton: ${await protonVersion(proton)}`);
    }
    if (!(await exists(this.linuxExecutable(ctx.dir)))) await requireProgram(ctx.dir, this.windowsExecutable(ctx.dir), 'install');
    return {};
  }

  async planStart(server: Server, dir: string): Promise<StartPlan> {
    const settings = parseAsaSettings(server);
    const sessionName = sanitizeAsaOption(server.name).trim() || 'Server';
    const password = sanitizeAsaOption(settings.password);
    const query = [
      settings.map,
      'listen',
      `SessionName=${sessionName}`,
      `Port=${server.port}`,
      'RCONEnabled=True',
      `RCONPort=${settings.rconPort}`,
      ...(password === '' ? [] : [`ServerPassword=${password}`]),
      // must stay last: the game takes everything behind it, with the "?", as part of the admin password, and RCON
      // then refuses the real one
      `ServerAdminPassword=${settings.adminPassword}`,
    ].join('?');
    // BattlEye does not work under Proton; a data folder moved from Windows can still have it switched on
    const battleye = settings.battleye && this.platform === 'win32';
    const flags = [
      `-WinLiveMaxPlayers=${settings.maxPlayers}`,
      ...(settings.crossplay ? [] : ['-ServerPlatform=PC']),
      ...(battleye ? [] : ['-NoBattlEye']),
      '-log',
      ...(settings.mods.length > 0 ? [`-mods=${settings.mods.join(',')}`] : []),
    ];
    const common = {
      port: server.port,
      startLine: msg('SERVER_STARTING_GAME', { game: 'ARK: Survival Ascended', port: server.port }),
      notes: [],
      beforeSpawn: async () => undefined,
      javaPath: null,
      redact: [
        settings.adminPassword,
        ...(password === '' ? [] : [password]),
        ...(settings.password !== '' && settings.password !== password ? [settings.password] : []),
      ],
      readiness: async () => {
        await this.rcon(this.target(server), 'ListPlayers');
        return true;
      },
    };
    if (this.platform === 'win32' || (await exists(this.linuxExecutable(dir)))) {
      const executable = this.platform === 'win32' ? this.windowsExecutable(dir) : this.linuxExecutable(dir);
      await requireProgram(dir, executable, 'start');
      return { kind: 'launch', plan: { ...common, command: executable, args: [query, ...flags], cwd: path.dirname(executable) } };
    }
    await requireProgram(dir, this.windowsExecutable(dir), 'start');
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
        args: [this.windowsExecutable(dir), query, ...flags],
        cwd: path.dirname(this.windowsExecutable(dir)),
        env: wine.env,
        winePrefix: wine.prefix,
        afterKill: wine.kill,
        beforeSpawn: async (wrap) => {
          await common.beforeSpawn();
          await wine.prepare(wrap);
        },
      },
    };
  }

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
        if (level !== 'SavedArks') throw new AppError(422, 'BACKUP_INVALID', 'The backup does not belong to an ARK: Survival Ascended server.');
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

  // the Windows build writes WindowsServer, also under Proton
  async modConfigs(): Promise<ModConfigSource[]> {
    return arkModConfigs('WindowsServer');
  }

  configFiles(_server: Server, dir: string): ConfigFile[] {
    // the Windows build writes WindowsServer, also under Proton
    const folder = path.join(savedDir(dir), 'Config', 'WindowsServer');
    const display = 'server/ShooterGame/Saved/Config/WindowsServer';
    return [
      { key: 'gameusersettings', label: 'GameUserSettings.ini', description: 'Server settings ([ServerSettings]): difficulty, rates, PvE. Created on the first start.', file: path.join(folder, 'GameUserSettings.ini'), display: `${display}/GameUserSettings.ini`, format: 'ini' },
      { key: 'game', label: 'Game.ini', description: 'Detailed game rules (breeding, loot, level caps, engram points). Optional: the game does not create this file and runs on its defaults without it.', file: path.join(folder, 'Game.ini'), display: `${display}/Game.ini`, format: 'ini' },
    ];
  }
}
