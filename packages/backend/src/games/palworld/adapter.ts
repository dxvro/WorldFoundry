import { randomBytes } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { BackupLayout } from '../../backups/world.js';
import type { Server } from '../../db/schema.js';
import { AppError } from '../../http/errors.js';
import { assertInServer, assertInstallFolder, copyServerFile, removeFromServer, } from '../../lib/server-files.js';
import { msg } from '../../messages.js';
import type { LineEvent } from '../../process/patterns.js';
import { CONTROL_CHARS, ServerNameSchema } from '../../servers/schemas.js';
import type { SteamCmd } from '../../steam/steamcmd.js';
import { readConfigText, writeConfigText } from '../config-files.js';
import { takenPorts } from '../ports.js';
import { steamProgramUpdate } from '../program-update.js';
import { gameDefinition } from '../registry.js';
import { foldKey, newlineOf, splitLines, unreadableConfig } from '../setting-key.js';
import { allocatePorts, allocateSingle, exists, parseGameSettings, requireProgram, safeText, steamInstall } from '../steam-game.js';
import type { ConfigFile, CustomMod, CustomModSupport, GameAdapter, InstallContext, LogSource, StartPlan, WorldImportSupport } from '../types.js';
import { findDirs, findFiles, isDir, moveInto, noWorld } from '../../worldio/game-world.js';
import { folderSize, invalidMod } from '../custom-mods.js';

export const PALWORLD_APP_ID = 2394010;
export const DEFAULT_PORT = 8211;
export const DEFAULT_QUERY_PORT = 27015;
export const DEFAULT_REST_PORT = 8212;

export const binaryDir = (dir: string): string => path.join(dir, 'server');
export const savedDir = (dir: string): string => path.join(binaryDir(dir), 'Pal', 'Saved');

export const PalworldSettingsSchema = z
  .object({
    maxPlayers: z.number().int().min(1).max(32),
    password: z.string().max(64),
    adminPassword: z.string().min(8).max(64),
    public: z.boolean(),
    queryPort: z.number().int(),
    restPort: z.number().int(),
  })
  .strict();
export type PalworldSettings = z.infer<typeof PalworldSettingsSchema>;

export const CreatePalworldSchema = z
  .object({
    game: z.literal('palworld'),
    name: ServerNameSchema,
    maxPlayers: z.number().int().min(1).max(32).default(16),
    password: z.string().max(64).default(''),
    public: z.boolean().default(false),
    port: z.number().int().min(1024).max(65535).optional(),
  })
  .strict();

export const EditPalworldSchema = z.object({ maxPlayers: z.number().int().min(1).max(32), password: z.string().max(64), public: z.boolean() }).partial().strict();

export const parsePalworldSettings = (server: Pick<Server, 'gameSettings'>): PalworldSettings => parseGameSettings(PalworldSettingsSchema, server);

const SECTION = '[/Script/Pal.PalGameWorldSettings]';

// The entries of "(Key=Value,Text="quoted",List=(A,B),...)". Strict: whatever another reader could split in another way
// (a quotation mark or a bracket inside a value, a missing one, a key that is no plain name) is refused.
function parseOptions(text: string): Array<{ key: string; value: string }> {
  const entries: Array<{ key: string; value: string }> = [];
  let at = 0;
  let key = '';
  const fail = (problem: string): AppError => unreadableConfig('PalWorldSettings.ini', `OptionSettings, ${key === '' ? 'at the start' : `at "${key.slice(0, 40)}"`}: ${problem}`);
  const skipSpace = (): void => {
    while (text[at] === ' ' || text[at] === '\t') at++;
  };
  const scalar = (): void => {
    skipSpace();
    if (text[at] === '"') {
      const close = text.indexOf('"', at + 1);
      if (close === -1) throw fail('a closing quotation mark is missing');
      // some readers take \" as a quotation mark inside the text
      if (text[close - 1] === '\\') throw fail('a text must not contain \\"');
      at = close + 1;
      skipSpace();
    } else {
      const start = at;
      while (at < text.length && !',()"'.includes(text[at] as string)) at++;
      const value = text.slice(start, at);
      // Unreal takes "//" for the start of a comment, "|" for the end of the line and joins lines at the others
      if (/[|{}\\]/.test(value) || value.includes('//')) throw fail('a value with "//", "|", "{", "}" or "\\" needs quotation marks, for example Key="https://example.com"');
    }
  };
  const list = (): void => {
    do {
      at++;
      const start = at;
      scalar();
      const item = text.slice(start, at).trim();
      if (!item.startsWith('"') && item.includes('=')) throw fail('a list must not contain "="');
    } while (text[at] === ',');
    if (text[at] !== ')') throw fail('the list is not closed');
    at++;
    skipSpace();
  };

  text = text.trim();
  if (text === '') return entries;
  if (text[0] !== '(') throw fail('it must start with "("');
  if (text.endsWith('\\')) throw fail('all settings must stand in one line');
  do {
    at++;
    const start = at;
    while (at < text.length && !'=,()"'.includes(text[at] as string)) at++;
    const name = text.slice(start, at).trim();
    // nothing between two commas or before the last bracket
    if (name === '' && (text[at] === ',' || text[at] === ')')) continue;
    if (name === '' && at === text.length) break;
    // Unreal also takes "Key[0]" for "Key"
    if (text[at] === '(') while (at < text.length && !'=,'.includes(text[at] as string)) at++;
    const raw = text.slice(start, at).trim();
    const plain = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[\d+\]|\(\d+\))?$/.exec(raw);
    if (text[at] !== '=' || plain === null) throw fail(`"${raw.slice(0, 40)}" is not followed by "=" or not a plain name`);
    key = raw;
    const valueStart = ++at;
    skipSpace();
    if (text[at] === '(') list();
    else scalar();
    entries.push({ key: raw, value: text.slice(valueStart, at).trim() });
  } while (text[at] === ',');
  if (text[at] !== ')') throw fail('a comma or the closing bracket is missing; all settings must stand in one line');
  if (at !== text.length - 1) throw fail('there is text behind the closing bracket');
  return entries;
}

const optionValue = (raw: string | number | boolean): string =>
  typeof raw === 'string' ? `"${raw.replace(/["\\\u0000-\u001f\u007f]/g, '')}"` : typeof raw === 'boolean' ? (raw ? 'True' : 'False') : String(raw);

const isHeader = (line: string): boolean => foldKey(line).startsWith('[');
const isOwnHeader = (line: string): boolean => isHeader(line) && `${foldKey(line).split(']')[0] ?? ''}]` === foldKey(SECTION);
// also "+OptionSettings", ".OptionSettings" and the like, with which Unreal adds to a value, and "OptionSettings[0]"
const isOptionLine = (line: string): boolean =>
  line.includes('=') && foldKey(line.slice(0, line.indexOf('='))).replace(/^[-+.!@*^~]+/, '').replace(/[[(].*$/, '') === 'optionsettings';
// Unreal joins lines behind a "\" at the end and between curly brackets, and starts a new one behind "|", all of this in
// comments too. So a line would not be what it looks like. ("//" only cuts off the rest of its line, which is harmless.)
const splitsOrJoins = (line: string): boolean => /[|{}]/.test(line) || line.trimEnd().endsWith('\\');

// OptionSettings=(Key=Value,Text="quoted",...) in one line. Afterwards the file holds one section of the game with one
// such line, and in it each key of `values` once; a missing one is appended inside the brackets. The line counts from the
// first section that has one. Everything else stays, only spaces around the entries go.
export function setOptions(ini: string, values: Record<string, string | number | boolean>): string {
  const lines = splitLines(ini);
  const newline = newlineOf(lines);

  const header = lines.findIndex((line) => isOwnHeader(line.text));
  const options: Array<{ index: number; section: number }> = [];
  let section = -1;
  lines.forEach((line, index) => {
    if (isHeader(line.text)) section = index;
    if (isOptionLine(line.text)) options.push({ index, section });
    else if (splitsOrJoins(line.text)) throw unreadableConfig('PalWorldSettings.ini', `line ${index + 1}: "|", "{", "}" and a "\\" at the end of a line are not allowed, also not in a comment`);
  });
  const source = options.find((option) => isOwnHeader(lines[option.section]?.text ?? '')) ?? options[0];
  // the option line to replace; without one in the first section of the game it goes right below the header
  const place = header === -1 ? undefined : options.find((option) => option.section === header)?.index;

  const pending = new Map(Object.entries(values).map(([key, value]) => [key.toLowerCase(), `${key}=${optionValue(value)}`]));
  const own = new Set(pending.keys());
  const entries: string[] = [];
  const current = source === undefined ? '' : (lines[source.index]?.text ?? '');
  for (const { key, value } of parseOptions(current.slice(current.indexOf('=') + 1))) {
    // names in Unreal have no letter case
    const name = key.replace(/[[(].*$/, '').toLowerCase();
    if (!own.has(name)) entries.push(`${key}=${value}`);
    else {
      const entry = pending.get(name);
      if (entry !== undefined) entries.push(entry);
      pending.delete(name);
    }
  }
  const optionLine = `OptionSettings=(${[...entries, ...pending.values()].join(',')})`;
  const block = `${SECTION}${newline}${optionLine}${newline}`;

  const out: string[] = [];
  // what a repeated section of the game holds goes to the end of the first one
  const moved: string[] = [];
  let firstEnd = -1;
  let repeated = false;
  lines.forEach((line, index) => {
    if (isHeader(line.text)) {
      repeated = index !== header && isOwnHeader(line.text);
      if (index === header) out.push(place === undefined ? block : `${SECTION}${line.eol}`);
      else if (!repeated) {
        if (header !== -1 && index > header && firstEnd === -1) firstEnd = out.length;
        out.push(line.text + line.eol);
      }
    } else if (index === place) out.push(optionLine + line.eol);
    else if (!isOptionLine(line.text)) {
      if (repeated) moved.push(line.text + (line.eol || newline));
      else out.push(line.text + line.eol);
    }
  });
  if (header === -1) out.push(out.length > 0 && !out.at(-1)?.endsWith('\n') ? newline : '', block);
  out.splice(firstEnd === -1 ? out.length : firstEnd, 0, moved.join(''));
  return out.join('');
}

// ---- the REST API of the dedicated server (Basic auth, user "admin", the admin password) ----

export type PalRest = (settings: Pick<PalworldSettings, 'restPort' | 'adminPassword'>, method: 'GET' | 'POST', route: string, body?: unknown) => Promise<unknown>;

export const palRest: PalRest = async (settings, method, route, body) => {
  const response = await fetch(`http://127.0.0.1:${settings.restPort}/v1/api/${route}`, {
    method,
    headers: { Authorization: `Basic ${Buffer.from(`admin:${settings.adminPassword}`).toString('base64')}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) throw new AppError(502, 'GAME_CONSOLE_UNREACHABLE', `The server answered ${response.status}.`);
  const text = await response.text();
  return text === '' ? null : (JSON.parse(text) as unknown);
};

interface PalPlayer {
  name: string;
  userId: string;
}

const playersOf = (answer: unknown): PalPlayer[] => {
  const list = (answer as { players?: unknown } | null)?.players;
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    const player = entry as { name?: unknown; userId?: unknown };
    return typeof player.name === 'string' && typeof player.userId === 'string' ? [{ name: player.name, userId: player.userId }] : [];
  });
};

// A world from another server or a co-op host: SaveGames/0/<world id>/Level.sav (with Players/). The server loads the
// world named by DedicatedServerName in GameUserSettings.ini, which `after` sets to the imported one.
export const palworldWorldImport: WorldImportSupport = {
  native: async (staged, out) => {
    const worlds = await findDirs(staged, (_dir, files) => files.includes('Level.sav'));
    const world = worlds[0];
    if (world === undefined) throw noWorld('Palworld', 'a world folder with Level.sav (Pal/Saved/SaveGames/0/<id>)');
    await moveInto(world, path.join(out, 'SaveGames', '0', path.basename(world)));
    return { worlds: ['SaveGames'], configItems: [], warnings: worlds.length > 1 ? [msg('GAME_IMPORT_FIRST_OF_SEVERAL', { count: worlds.length, name: path.basename(world) })] : [] };
  },
};

// Pak mods: <name>.pak (with .ucas/.utoc) in Pal/Content/Paks/~mods; every file there was put by WorldFoundry
const paksDir = (dir: string): string => path.join(binaryDir(dir), 'Pal', 'Content', 'Paks', '~mods');
const PAK = /\.(pak|ucas|utoc)$/i;
export const palworldCustomMods: CustomModSupport = {
  accept: '.zip,.tar.gz,.tgz',
  async list(_server, dir) {
    const mods: CustomMod[] = [];
    await assertInServer(dir, paksDir(dir));
    for (const name of await readdir(paksDir(dir)).catch(() => [])) {
      if (!/\.pak$/i.test(name)) continue;
      const base = name.replace(/\.pak$/i, '');
      let size = 0;
      for (const part of [name, `${base}.ucas`, `${base}.utoc`]) size += (await stat(path.join(paksDir(dir), part)).catch(() => null))?.size ?? 0;
      mods.push({ id: base, name: base, location: `server/Pal/Content/Paks/~mods/${name}`, sizeBytes: size, active: null });
    }
    return mods.sort((a, b) => a.name.localeCompare(b.name));
  },
  async install(_server, dir, staged) {
    const files = await findFiles(staged, (name) => PAK.test(name));
    if (!files.some((file) => /\.pak$/i.test(file))) throw invalidMod('Palworld', 'one or more .pak files (with their .ucas/.utoc), packed as .zip');
    const installed: CustomMod[] = [];
    for (const file of files) {
      const name = path.basename(file);
      if (!/^[A-Za-z0-9 _.+()-]{1,120}$/.test(name)) throw invalidMod('Palworld', 'file names without special characters');
      await copyServerFile(dir, file, path.join(paksDir(dir), name));
      if (/\.pak$/i.test(name)) installed.push({ id: name.replace(/\.pak$/i, ''), name: name.replace(/\.pak$/i, ''), location: `server/Pal/Content/Paks/~mods/${name}`, sizeBytes: await folderSize(path.join(paksDir(dir), name)), active: null });
    }
    return installed;
  },
  async remove(_server, dir, id) {
    for (const ext of ['pak', 'ucas', 'utoc']) await removeFromServer(dir, path.join(paksDir(dir), `${id}.${ext}`));
  },
};

export interface PalworldAdapterOptions {
  steam: SteamCmd;
  platform?: NodeJS.Platform;
  rest?: PalRest;
}

export class PalworldAdapter implements GameAdapter {
  readonly definition = gameDefinition('palworld');
  readonly sandbox = { steam: true };
  readonly programUpdate = steamProgramUpdate(PALWORLD_APP_ID, binaryDir, (dir) => [this.executable(dir)]);
  readonly playerCount = 'poll' as const;
  readonly worldImport: WorldImportSupport;
  readonly customMods = palworldCustomMods;
  // no console input: save and shutdown go through the REST API, SIGINT is the fallback
  readonly stopCommand = null;
  announce(text: string): string {
    return `broadcast ${text}`;
  }
  readonly stopSignal = 'SIGINT' as const;
  readonly playerActions = [
    { id: 'kick', label: 'Kick', confirm: false, command: (name: string) => `kick ${name}` },
    { id: 'ban', label: 'Ban', confirm: true, command: (name: string) => `ban ${name}` },
  ];
  private readonly platform: NodeJS.Platform;
  private readonly rest: PalRest;

  constructor(private readonly options: PalworldAdapterOptions) {
    this.platform = options.platform ?? process.platform;
    this.rest = options.rest ?? palRest;
    this.worldImport = { ...palworldWorldImport, after: (ctx) => this.pointAtImportedWorld(ctx.dir) };
  }

  private get platformDir(): string {
    return this.platform === 'win32' ? 'WindowsServer' : 'LinuxServer';
  }

  executable(dir: string): string {
    return path.join(binaryDir(dir), this.platform === 'win32' ? 'PalServer.exe' : 'PalServer.sh');
  }

  settingsFile(dir: string): string {
    return path.join(savedDir(dir), 'Config', this.platformDir, 'PalWorldSettings.ini');
  }

  gameUserSettings(dir: string): string {
    return path.join(savedDir(dir), 'Config', this.platformDir, 'GameUserSettings.ini');
  }

  classifyLine(): LineEvent | null {
    return null;
  }

  async playerList(server: Server): Promise<{ names: string[] | null; count: number | null }> {
    const answer = await this.rest(parsePalworldSettings(server), 'GET', 'players');
    const list = (answer as { players?: unknown } | null)?.players;
    // no list is not an empty one, and a player still joining has no name yet but counts
    if (!Array.isArray(list)) return { names: null, count: null };
    return { names: playersOf(answer).map((player) => player.name), count: list.length };
  }

  // "broadcast <text>", "save", "kick <name>", "ban <name>", "unban <user id>": the REST API has no free console
  async sendCommand(server: Server, _dir: string, command: string): Promise<string[]> {
    const settings = parsePalworldSettings(server);
    const [verb = '', ...rest] = command.trim().split(/\s+/);
    const argument = rest.join(' ');
    const userIdOf = async (name: string): Promise<string> => {
      const player = playersOf(await this.rest(settings, 'GET', 'players')).find((entry) => entry.name === name || entry.userId === name);
      if (player === undefined) throw new AppError(404, 'PLAYER_NOT_FOUND', `"${name}" is not online.`);
      return player.userId;
    };
    switch (verb.toLowerCase()) {
      case 'broadcast':
        await this.rest(settings, 'POST', 'announce', { message: argument });
        return [`Announced: ${argument}`];
      case 'save':
        await this.rest(settings, 'POST', 'save');
        return ['World saved.'];
      case 'kick':
        await this.rest(settings, 'POST', 'kick', { userid: await userIdOf(argument), message: 'Kicked by an admin.' });
        return [`Kicked ${argument}`];
      case 'ban':
        await this.rest(settings, 'POST', 'ban', { userid: await userIdOf(argument), message: 'Banned by an admin.' });
        return [`Banned ${argument}`];
      case 'unban':
        await this.rest(settings, 'POST', 'unban', { userid: argument });
        return [`Unbanned ${argument}`];
      default:
        throw new AppError(422, 'COMMAND_UNSUPPORTED', 'Palworld accepts these commands here: broadcast <text>, save, kick <name>, ban <name>, unban <user id>.');
    }
  }

  async stop(server: Server): Promise<void> {
    const settings = parsePalworldSettings(server);
    await this.rest(settings, 'POST', 'save');
    await this.rest(settings, 'POST', 'shutdown', { waittime: 1, message: 'The server is shutting down.' });
  }

  checkName(_server: Server, name: string): void {
    safeText(name, 'server name');
  }

  async createColumns(raw: unknown, others: Server[]): Promise<Partial<Server>> {
    const input = CreatePalworldSchema.parse(raw);
    safeText(input.name, 'server name');
    if (input.password !== '') safeText(input.password, 'password');
    const taken = takenPorts(others);
    const port = allocatePorts(input.port, DEFAULT_PORT, [0], taken);
    taken.add(port);
    const queryPort = allocateSingle(undefined, DEFAULT_QUERY_PORT, taken);
    const restPort = allocateSingle(undefined, DEFAULT_REST_PORT, taken);
    const settings: PalworldSettings = { maxPlayers: input.maxPlayers, password: input.password, adminPassword: randomBytes(12).toString('base64url'), public: input.public, queryPort, restPort };
    return { name: input.name, loader: 'vanilla', mcVersion: '', port, maxRamMb: 16_384, minRamMb: 1024, eulaAccepted: true, gameSettings: JSON.stringify(settings) };
  }

  async applySettings(server: Server, raw: unknown): Promise<Partial<Server>> {
    const next = { ...parsePalworldSettings(server), ...EditPalworldSchema.parse(raw) };
    if (next.password !== '') safeText(next.password, 'password');
    return { gameSettings: JSON.stringify(PalworldSettingsSchema.parse(next)) };
  }

  installTitle(): string {
    return 'Palworld';
  }

  async validateInstall(server: Server): Promise<void> {
    parsePalworldSettings(server);
    if (this.platform !== 'linux' && this.platform !== 'win32') throw new AppError(422, 'STEAMCMD_PLATFORM', 'SteamCMD servers are supported on Windows and Linux only.');
  }

  // server/ also holds the worlds, which may lie on another disk
  checkInstallFolder(_server: Server, dir: string): Promise<void> {
    return assertInstallFolder(dir, binaryDir(dir), [path.join(savedDir(dir), 'SaveGames')]);
  }

  async install(server: Server, ctx: InstallContext): Promise<Partial<Server>> {
    await steamInstall(ctx, { steam: this.options.steam, appId: PALWORLD_APP_ID, branch: 'public', title: 'Palworld', dir: binaryDir(ctx.dir), check: () => this.checkInstallFolder(server, ctx.dir) });
    await requireProgram(ctx.dir, this.executable(ctx.dir), 'install');
    return {};
  }

  // PalWorldSettings.ini starts from the template that ships with the server; the values WorldFoundry owns are
  // written on every start (the REST API is how WorldFoundry talks to the server), everything else is the user's
  private async writeSettings(server: Server, dir: string): Promise<void> {
    const settings = parsePalworldSettings(server);
    const file = this.settingsFile(dir);
    let current = await readConfigText(dir, file);
    if (current.text.trim() === '') current = await readConfigText(dir, path.join(binaryDir(dir), 'DefaultPalWorldSettings.ini'));
    const serverName = server.name.replace(/["\\\u0000-\u001f\u007f]/g, '').trim() || 'Server';
    // Unreal writes and reads UTF-16 as soon as a name holds a character outside of ASCII
    await writeConfigText(dir, file, {
      ...current,
      text: setOptions(current.text, {
        ServerName: serverName,
        ServerPassword: settings.password,
        AdminPassword: settings.adminPassword,
        ServerPlayerMaxNum: settings.maxPlayers,
        PublicPort: server.port,
        RESTAPIEnabled: true,
        RESTAPIPort: settings.restPort,
        RCONEnabled: false,
      }),
    });
  }

  async planStart(server: Server, dir: string): Promise<StartPlan> {
    const settings = parsePalworldSettings(server);
    const executable = this.executable(dir);
    await requireProgram(dir, executable, 'start');
    await this.writeSettings(server, dir);
    return {
      kind: 'launch',
      plan: {
        command: executable,
        args: [`-port=${server.port}`, `-queryport=${settings.queryPort}`, `-players=${settings.maxPlayers}`, ...(settings.public ? ['-publiclobby'] : []), '-useperfthreads', '-NoAsyncLoadingThread', '-UseMultithreadForDS'],
        cwd: binaryDir(dir),
        port: server.port,
        startLine: msg('SERVER_STARTING_GAME', { game: 'Palworld', port: server.port }),
        notes: [],
        beforeSpawn: async () => undefined,
        javaPath: null,
        redact: [settings.adminPassword, ...(settings.password === '' ? [] : [settings.password])],
        readiness: async () => {
          await this.rest(settings, 'GET', 'info');
          return true;
        },
      },
    };
  }

  // Ports and name of the copy. Without the world it also gets an id of its own: the game clients keep what a player
  // has explored by this id. A copied world keeps it, so the players find their map again.
  async afterClone(clone: Server, dir: string): Promise<void> {
    if (await exists(this.settingsFile(dir))) await this.writeSettings(clone, dir);
    if (await isDir(path.join(savedDir(dir), 'SaveGames'))) return;
    const file = this.gameUserSettings(dir);
    const { text, encoding } = await readConfigText(dir, file);
    const next = text.replace(/^DedicatedServerName=[^\r\n]*/m, () => `DedicatedServerName=${randomBytes(16).toString('hex').toUpperCase()}`);
    if (next !== text) await writeConfigText(dir, file, { text: next, encoding });
  }

  // after an import: DedicatedServerName points the server at the imported world
  private async pointAtImportedWorld(dir: string): Promise<ReturnType<typeof msg>[]> {
    const folder = path.join(savedDir(dir), 'SaveGames', '0');
    const worlds: string[] = [];
    for (const name of await readdir(folder).catch(() => [])) {
      if (CONTROL_CHARS.test(name)) continue;
      if (await isDir(path.join(folder, name))) worlds.push(name);
    }
    if (worlds.length !== 1 || worlds[0] === undefined) return [];
    const file = this.gameUserSettings(dir);
    const { text, encoding } = await readConfigText(dir, file);
    const line = `DedicatedServerName=${worlds[0]}`;
    const next = /^DedicatedServerName=[^\r\n]*/m.test(text) ? text.replace(/^DedicatedServerName=[^\r\n]*/m, () => line) : `${text.trimEnd()}${text.trim() === '' ? '[/Script/Pal.PalGameLocalSettings]' : ''}\n${line}\n`;
    await writeConfigText(dir, file, { text: next, encoding });
    return [];
  }

  async backupLayout(_server: Server, dir: string): Promise<BackupLayout> {
    return {
      root: savedDir(dir),
      levelName: 'SaveGames',
      worlds: () => ['SaveGames'],
      configFiles: [],
      configDirs: ['Config'],
      live: false,
      saveCommand: 'save',
      validateLevel: (level) => {
        if (level !== 'SaveGames') throw new AppError(422, 'BACKUP_INVALID', 'The backup does not belong to a Palworld server.');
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
    const display = `server/Pal/Saved/Config/${this.platformDir}`;
    return [
      { key: 'palworldsettings', label: 'PalWorldSettings.ini', description: 'Game rules in OptionSettings=(…): rates, death penalty, base camps, PvP. Name, passwords, player limit, port and the REST API are set by WorldFoundry on every start.', file: this.settingsFile(dir), display: `${display}/PalWorldSettings.ini`, format: 'ini' },
    ];
  }
}
