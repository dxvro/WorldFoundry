import { randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { BackupLayout } from '../../backups/world.js';
import type { Server } from '../../db/schema.js';
import { AppError } from '../../http/errors.js';
import { astroCommand, type AstroConsole } from '../../lib/astro-console.js';
import { isPublicIPv4 } from '../../lib/network.js';
import { assertInstallFolder } from '../../lib/server-files.js';
import { msg, type Msg } from '../../messages.js';
import { fetchAllowed } from '../../mods/downloader.js';
import type { LineEvent } from '../../process/patterns.js';
import { ServerNameSchema } from '../../servers/schemas.js';
import type { SteamCmd } from '../../steam/steamcmd.js';
import { ensureProton, installedProton, protonVersion, requireVulkanLoader, wineLaunch } from '../asa/proton.js';
import { readConfigText, writeConfigText } from '../config-files.js';
import { takenPorts } from '../ports.js';
import { steamProgramUpdate } from '../program-update.js';
import { gameDefinition } from '../registry.js';
import { allocatePorts, allocateSingle, exists, parseGameSettings, requireProgram, safeText, steamInstall } from '../steam-game.js';
import type { ConfigFile, GameAdapter, InstallContext, LogSource, StartPlan, WorldImportSupport } from '../types.js';
import { findFiles, moveInto, noWorld } from '../../worldio/game-world.js';
import { cleanValue, iniValue, setIniValues } from './ini.js';

// Astroneer (System Era Softworks). The dedicated server is a Windows program; on Linux it runs through GE-Proton like
// the V Rising server. It takes its settings from ini files, which it writes back when it stops, and is controlled
// through a console on a TCP port. Built after the publisher's guide and tested only against a simulated server.
export const ASTRONEER_APP_ID = 728470;
export const DEFAULT_PORT = 8777;
export const DEFAULT_CONSOLE_PORT = 1234;

export const binaryDir = (dir: string): string => path.join(dir, 'server');
export const savedDir = (dir: string): string => path.join(binaryDir(dir), 'Astro', 'Saved');
const savesDir = (dir: string): string => path.join(savedDir(dir), 'SaveGames');
const configFile = (dir: string, name: string): string => path.join(savedDir(dir), 'Config', 'WindowsServer', name);
export const serverSettingsFile = (dir: string): string => configFile(dir, 'AstroServerSettings.ini');
export const engineFile = (dir: string): string => configFile(dir, 'Engine.ini');

const SECTION = '/Script/Astro.AstroServerSettings';
const DEFAULT_SAVE = 'SAVE_1';

const maxPlayers = z.number().int().min(1).max(8);
const password = z.string().max(64);
const ownerName = z.string().trim().max(64);
const publicIp = z.string().trim().max(64);

export const AstroneerSettingsSchema = z
  .object({
    maxPlayers,
    password,
    // the Steam name of the owner; empty: the first player who joins
    ownerName,
    // empty: found out at every start
    publicIp,
    // the network encryption of the game
    encryption: z.boolean(),
    // the console of the server
    rconPort: z.number().int(),
    rconPassword: z.string().min(8).max(64),
  })
  .strict();
export type AstroneerSettings = z.infer<typeof AstroneerSettingsSchema>;

export const CreateAstroneerSchema = z
  .object({
    game: z.literal('astroneer'),
    name: ServerNameSchema,
    maxPlayers: maxPlayers.default(8),
    password: password.default(''),
    ownerName: ownerName.default(''),
    publicIp: publicIp.default(''),
    encryption: z.boolean().default(true),
    port: z.number().int().min(1024).max(65535).optional(),
  })
  .strict();

export const EditAstroneerSchema = z.object({ maxPlayers, password, ownerName, publicIp, encryption: z.boolean() }).partial().strict();

export const parseAstroneerSettings = (server: Pick<Server, 'gameSettings'>): AstroneerSettings => parseGameSettings(AstroneerSettingsSchema, server);

function checkAddress(address: string): void {
  if (address !== '' && !isPublicIPv4(address)) {
    throw new AppError(422, 'PUBLIC_IP_INVALID', 'The public address must be an IPv4 address that can be reached from the internet. An address of the home network (such as 192.168.x.x) does not work. Leave it empty to have it found out at every start.');
  }
}

function checkValues(values: Pick<AstroneerSettings, 'password' | 'ownerName' | 'publicIp'>): void {
  if (values.password !== '') safeText(values.password, 'password');
  if (values.ownerName !== '') safeText(values.ownerName, 'owner name');
  checkAddress(values.publicIp);
}

// ---- the public address ----

const ADDRESS_URL = 'https://api.ipify.org';
const ADDRESS_HOSTS = ['api.ipify.org'];
const MAX_ADDRESS_BYTES = 64;

// The address this computer has on the internet, as api.ipify.org sees it; null when that cannot be told
export async function findPublicAddress(fetcher: typeof fetch = fetch): Promise<string | null> {
  try {
    const response = await fetchAllowed(ADDRESS_URL, ADDRESS_HOSTS, { fetch: fetcher, timeoutMs: 10_000 });
    if (!response.ok || response.body === null) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > MAX_ADDRESS_BYTES) return null;
      chunks.push(chunk);
    }
    const address = Buffer.concat(chunks).toString('utf8').trim();
    return isPublicIPv4(address) ? address : null;
  } catch {
    return null;
  }
}

// ---- the answers of the console ----

const jsonOf = (text: string): Record<string, unknown> | null => {
  try {
    const value = JSON.parse(text) as unknown;
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

interface AstroPlayer {
  name: string;
  guid: string;
}

// The players in the game from the answer to DSListPlayers, which names everyone the server knows; null when it is no list
export function onlinePlayers(answer: string): AstroPlayer[] | null {
  const list = jsonOf(answer)?.['playerInfo'];
  if (!Array.isArray(list)) return null;
  return list.flatMap((entry) => {
    const player = (entry ?? {}) as { playerName?: unknown; playerGuid?: unknown; inGame?: unknown };
    if (player.inGame !== true) return [];
    return [{ name: typeof player.playerName === 'string' ? player.playerName.trim() : '', guid: typeof player.playerGuid === 'string' ? player.playerGuid : '' }];
  });
}

const linesOf = (answer: string): string[] => answer.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line !== '');

// ---- save games ----

// SAVE_1$2026.12.24-18.30.00.savegame: the name of the game, then when it was saved
const SAVE_FILE = /^([\p{L}\p{N}_-][\p{L}\p{N} _.()-]{0,63})\$(\d{4}\.\d{2}\.\d{2}-\d{2}\.\d{2}\.\d{2})\.savegame$/u;
const MAX_SAVES = 1000;

const saveOf = (fileName: string): { name: string; date: string } | null => {
  const match = SAVE_FILE.exec(fileName);
  return match === null ? null : { name: match[1] as string, date: match[2] as string };
};

export const astroneerWorldImport: WorldImportSupport = {
  // a single .savegame straight from the game
  singleFile: (fileName) => saveOf(fileName) !== null,
  native: async (staged, out) => {
    const saves = await findFiles(staged, (name) => saveOf(name) !== null, MAX_SAVES + 1);
    if (saves.length === 0) throw noWorld('Astroneer', 'save games named <name>$<date>.savegame, as the game writes them, alone or in a .zip');
    if (saves.length > MAX_SAVES) throw noWorld('Astroneer', `at most ${MAX_SAVES} save games`);
    const used = new Set<string>();
    for (const file of saves) {
      const name = path.basename(file);
      // the same game saved in the same second is the same save, for example in a folder with copies
      if (used.has(name.toLowerCase())) continue;
      used.add(name.toLowerCase());
      await moveInto(file, path.join(out, 'SaveGames', name));
    }
    return { worlds: ['SaveGames'], configItems: [], warnings: [] };
  },
};

export interface AstroneerAdapterOptions {
  steam: SteamCmd;
  protonRoot: string;
  platform?: NodeJS.Platform;
  console?: AstroConsole;
  // for GE-Proton and the public address
  fetch?: typeof fetch;
}

const category = (id: string, label: string, confirm: boolean, name: 'Admin' | 'Whitelisted' | 'Blacklisted' | 'Unlisted') => ({
  id,
  label,
  confirm,
  command: (player: string) => `DSSetPlayerCategoryForPlayerName "${player}" ${name}`,
});

export class AstroneerAdapter implements GameAdapter {
  readonly definition = gameDefinition('astroneer');
  readonly sandbox = { steam: true };
  readonly programUpdate = steamProgramUpdate(ASTRONEER_APP_ID, binaryDir, (dir) => [this.executable(dir)]);
  readonly playerCount = 'poll' as const;
  readonly worldImport: WorldImportSupport = { ...astroneerWorldImport, after: (ctx) => this.pointAtImportedSave(ctx.dir) };
  // the server reads no console input: saving and stopping go through its TCP console
  readonly stopCommand = null;
  readonly stopSignal = 'SIGINT' as const;
  readonly playerActions = [
    { id: 'kick', label: 'Kick', confirm: false, command: (name: string) => `kick ${name}` },
    category('admin', 'Make admin', true, 'Admin'),
    category('whitelist', 'Add to whitelist', false, 'Whitelisted'),
    category('block', 'Block', true, 'Blacklisted'),
    category('reset', 'Reset to normal player', false, 'Unlisted'),
  ];
  private readonly platform: NodeJS.Platform;
  private readonly console: AstroConsole;

  constructor(private readonly options: AstroneerAdapterOptions) {
    this.platform = options.platform ?? process.platform;
    this.console = options.console ?? astroCommand;
  }

  executable(dir: string): string {
    return path.join(binaryDir(dir), 'AstroServer.exe');
  }

  classifyLine(): LineEvent | null {
    return null;
  }

  private send(server: Server, command: string): Promise<string> {
    const settings = parseAstroneerSettings(server);
    // the password as it stands in the settings file
    return this.console({ port: settings.rconPort, password: cleanValue(settings.rconPassword) }, command);
  }

  // A signal does not reach the game: on Windows it ends the process at once, under Wine it only reaches start.exe
  async stop(server: Server): Promise<void> {
    // a save that does not get through is no reason to end the process by force
    await this.send(server, 'DSSaveGame').catch(() => undefined);
    await this.send(server, 'DSServerShutdown');
  }

  // Commands of the console, and "kick <name>", because the game kicks by the id of a player only
  async sendCommand(server: Server, _dir: string, command: string): Promise<string[]> {
    const name = /^kick\s+(.+)$/i.exec(command.trim())?.[1]?.replace(/^"(.*)"$/, '$1').trim();
    if (name === undefined || name === '') return linesOf(await this.send(server, command.trim()));
    const players = onlinePlayers(await this.send(server, 'DSListPlayers'));
    if (players === null) throw new AppError(502, 'GAME_CONSOLE_UNREACHABLE', 'The console of the server did not answer with its players.');
    const player = players.find((entry) => entry.name === name || entry.guid === name);
    if (player === undefined || player.guid === '') throw new AppError(404, 'PLAYER_NOT_FOUND', `"${name}" is not online.`, undefined, { name });
    const answer = linesOf(await this.send(server, `DSKickPlayerGuid ${player.guid}`));
    return answer.length > 0 ? answer : [`Kick sent for ${name}`];
  }

  async playerList(server: Server): Promise<{ names: string[] | null; count: number | null }> {
    const players = onlinePlayers(await this.send(server, 'DSListPlayers'));
    // no list is not an empty one, and a player without a name counts
    if (players === null) return { names: null, count: null };
    return { names: players.map((player) => player.name).filter((name) => name !== ''), count: players.length };
  }

  checkName(_server: Server, name: string): void {
    safeText(name, 'server name');
  }

  async createColumns(raw: unknown, others: Server[]): Promise<Partial<Server>> {
    const input = CreateAstroneerSchema.parse(raw);
    safeText(input.name, 'server name');
    checkValues(input);
    const taken = takenPorts(others);
    const port = allocatePorts(input.port, DEFAULT_PORT, [0], taken);
    taken.add(port);
    const settings: AstroneerSettings = {
      maxPlayers: input.maxPlayers,
      password: input.password,
      ownerName: input.ownerName,
      publicIp: input.publicIp,
      encryption: input.encryption,
      rconPort: allocateSingle(undefined, DEFAULT_CONSOLE_PORT, taken),
      rconPassword: randomBytes(12).toString('base64url'),
    };
    return { name: input.name, loader: 'vanilla', mcVersion: '', port, maxRamMb: 6144, minRamMb: 1024, eulaAccepted: true, gameSettings: JSON.stringify(settings) };
  }

  async applySettings(server: Server, raw: unknown): Promise<Partial<Server>> {
    const next = { ...parseAstroneerSettings(server), ...EditAstroneerSchema.parse(raw) };
    checkValues(next);
    return { gameSettings: JSON.stringify(AstroneerSettingsSchema.parse(next)) };
  }

  installTitle(): string {
    return this.platform === 'win32' ? 'Astroneer' : 'Astroneer (Windows server through GE-Proton)';
  }

  async validateInstall(server: Server): Promise<void> {
    parseAstroneerSettings(server);
    if (this.platform !== 'linux' && this.platform !== 'win32') throw new AppError(422, 'STEAMCMD_PLATFORM', 'SteamCMD servers are supported on Windows and Linux only.');
  }

  // server/ also holds the save games, which may lie on another disk
  checkInstallFolder(_server: Server, dir: string): Promise<void> {
    return assertInstallFolder(dir, binaryDir(dir), [savesDir(dir)]);
  }

  async install(server: Server, ctx: InstallContext): Promise<Partial<Server>> {
    await steamInstall(ctx, {
      steam: this.options.steam,
      appId: ASTRONEER_APP_ID,
      branch: 'public',
      title: 'Astroneer',
      dir: binaryDir(ctx.dir),
      check: () => this.checkInstallFolder(server, ctx.dir),
      ...(this.platform === 'win32' ? {} : { platformType: 'windows' as const }),
    });
    await requireProgram(ctx.dir, this.executable(ctx.dir), 'install');
    if (this.platform !== 'win32') {
      const proton = await ensureProton(this.options.protonRoot, ctx, this.options.fetch);
      ctx.log(`Proton: ${await protonVersion(proton)}`);
    }
    return {};
  }

  // The server registers with its public address and ends without one. It can change between two starts, so it is asked
  // for every time unless the user entered it.
  private async publicAddress(settings: AstroneerSettings, ini: string): Promise<{ address: string; notes: Msg[] }> {
    if (settings.publicIp !== '') return { address: settings.publicIp, notes: [] };
    const found = await findPublicAddress(this.options.fetch);
    if (found !== null) return { address: found, notes: [] };
    const last = iniValue(ini, SECTION, 'PublicIP') ?? '';
    if (isPublicIPv4(last)) return { address: last, notes: [msg('ASTRONEER_ADDRESS_KEPT', { address: last })] };
    throw new AppError(502, 'PUBLIC_IP_UNKNOWN', 'The public address of this computer could not be found out, because api.ipify.org did not answer. Please enter it in the game settings of the server.');
  }

  // The values WorldFoundry owns are written on every start; everything else belongs to the user and the game
  private async writeSettings(server: Server, dir: string): Promise<{ address: string; notes: Msg[] }> {
    const settings = parseAstroneerSettings(server);
    checkAddress(settings.publicIp);
    const file = serverSettingsFile(dir);
    const current = await readConfigText(dir, file);
    const engine = await readConfigText(dir, engineFile(dir));
    const { address, notes } = await this.publicAddress(settings, current.text);
    const owner = cleanValue(settings.ownerName).trim();
    // the owner the game has stored stays until another name is entered; id 0 means that nobody has claimed the server
    const newOwner = owner !== '' && owner !== iniValue(current.text, SECTION, 'OwnerName')?.trim();
    // the owner can choose another save in the game, which the server remembers here
    const hasSave = (iniValue(current.text, SECTION, 'ActiveSaveFileDescriptiveName') ?? '') !== '';
    await writeConfigText(dir, file, {
      ...current,
      text: setIniValues(current.text, SECTION, {
        PublicIP: address,
        ServerName: cleanValue(server.name).trim() || 'Server',
        ServerPassword: settings.password,
        MaximumPlayerCount: settings.maxPlayers,
        ConsolePort: settings.rconPort,
        ConsolePassword: settings.rconPassword,
        ...(newOwner ? { OwnerName: owner, OwnerGuid: 0 } : {}),
        ...(hasSave ? {} : { ActiveSaveFileDescriptiveName: DEFAULT_SAVE }),
      }),
    });
    const withPort = setIniValues(engine.text, 'URL', { Port: server.port });
    await writeConfigText(dir, engineFile(dir), { ...engine, text: setIniValues(withPort, 'SystemSettings', { 'net.AllowEncryption': settings.encryption ? null : false }) });
    return { address, notes };
  }

  // players under older Wine could not join an encrypted server; GE-Proton 11 is the first one based on Wine 11
  private protonNotes(proton: string, settings: AstroneerSettings): Msg[] {
    const version = path.basename(path.dirname(proton));
    const major = Number(/^GE-Proton(\d+)/.exec(version)?.[1] ?? Number.NaN);
    return settings.encryption && major <= 10 ? [msg('ASTRONEER_PROTON_OLD', { version })] : [];
  }

  async planStart(server: Server, dir: string): Promise<StartPlan> {
    const settings = parseAstroneerSettings(server);
    const executable = this.executable(dir);
    await requireProgram(dir, executable, 'start');
    const proton = this.platform === 'win32' ? null : await installedProton(this.options.protonRoot);
    if (this.platform !== 'win32') {
      if (proton === null) throw new AppError(409, 'SERVER_FILES_MISSING', 'GE-Proton is missing. Please start the installation again.');
      await requireVulkanLoader(proton);
    }
    const { address, notes } = await this.writeSettings(server, dir);
    const common = {
      port: server.port,
      startLine: msg('SERVER_STARTING_GAME', { game: 'Astroneer', port: server.port }),
      notes: [
        msg('ASTRONEER_ADDRESS', { address, port: server.port }),
        ...notes,
        ...(settings.encryption ? [] : [msg('ASTRONEER_ENCRYPTION_OFF')]),
        ...(proton === null ? [] : this.protonNotes(proton, settings)),
      ],
      beforeSpawn: async () => undefined,
      javaPath: null,
      redact: [...new Set([settings.rconPassword, cleanValue(settings.rconPassword), settings.password, cleanValue(settings.password)])].filter((secret) => secret !== ''),
      readiness: async () => {
        const answer = jsonOf(await this.send(server, 'DSServerStatistics'));
        return typeof answer?.['build'] === 'string' || typeof answer?.['serverName'] === 'string';
      },
    };
    if (proton === null) return { kind: 'launch', plan: { ...common, command: executable, args: [], cwd: binaryDir(dir) } };
    // Proton's Wine with a prefix of its own per server
    const wine = wineLaunch(proton, dir, this.options.steam.directory);
    return {
      kind: 'launch',
      plan: { ...common, command: wine.command, args: [executable], cwd: binaryDir(dir), env: wine.env, winePrefix: wine.prefix, afterKill: wine.kill, beforeSpawn: (wrap) => wine.prepare(wrap) },
    };
  }

  // Ports, name and passwords are written at the next start. The id the server got for itself must not exist twice.
  async afterClone(_clone: Server, dir: string): Promise<void> {
    const file = serverSettingsFile(dir);
    if (!(await exists(file))) return;
    const current = await readConfigText(dir, file);
    const text = setIniValues(current.text, SECTION, { ServerGuid: null });
    if (text !== current.text) await writeConfigText(dir, file, { ...current, text });
  }

  // After an import the folder holds the imported saves only: the server is set to the one saved last
  private async pointAtImportedSave(dir: string): Promise<Msg[]> {
    const saves = (await readdir(savesDir(dir)).catch(() => [])).flatMap((file) => saveOf(file) ?? []);
    const newest = saves.reduce<{ name: string; date: string } | null>((best, save) => (best === null || save.date > best.date ? save : best), null);
    if (newest === null) return [];
    const file = serverSettingsFile(dir);
    const current = await readConfigText(dir, file);
    await writeConfigText(dir, file, { ...current, text: setIniValues(current.text, SECTION, { ActiveSaveFileDescriptiveName: newest.name }) });
    const names = new Set(saves.map((save) => save.name));
    return names.size > 1 ? [msg('GAME_IMPORT_SATISFACTORY_SAVES', { count: names.size, newest: newest.name })] : [];
  }

  async backupLayout(_server: Server, dir: string): Promise<BackupLayout> {
    return {
      root: savedDir(dir),
      levelName: 'SaveGames',
      worlds: () => ['SaveGames'],
      configFiles: [],
      configDirs: ['Config'],
      live: false,
      saveCommand: 'DSSaveGame',
      validateLevel: (level) => {
        if (level !== 'SaveGames') throw new AppError(422, 'BACKUP_INVALID', 'The backup does not belong to an Astroneer server.');
        return level;
      },
    };
  }

  logSources(_server: Server, dir: string): LogSource[] {
    return [
      { dir: path.join(savedDir(dir), 'Logs'), match: /\.log$/i, kind: 'log' },
      // Unreal Engine puts every crash into a folder of its own
      { dir: path.join(savedDir(dir), 'Crashes'), match: /\.(?:log|runtime-xml)$/i, kind: 'crash', depth: 1 },
    ];
  }

  configFiles(_server: Server, dir: string): ConfigFile[] {
    const display = 'server/Astro/Saved/Config/WindowsServer';
    return [
      {
        key: 'serversettings',
        label: 'AstroServerSettings.ini',
        description:
          'Saving, whitelist (DenyUnlistedPlayers) and the save that is loaded (ActiveSaveFileDescriptiveName). WorldFoundry sets PublicIP, ServerName, ServerPassword, MaximumPlayerCount, ConsolePort and ConsolePassword on every start, and OwnerName with OwnerGuid when another owner is entered in the game settings.',
        file: serverSettingsFile(dir),
        display: `${display}/AstroServerSettings.ini`,
        format: 'ini',
      },
      {
        key: 'engine',
        label: 'Engine.ini',
        description: 'Settings of the Unreal Engine. WorldFoundry sets Port under [URL] and net.AllowEncryption under [SystemSettings] on every start.',
        file: engineFile(dir),
        display: `${display}/Engine.ini`,
        format: 'ini',
      },
    ];
  }
}
