import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { BackupLayout } from '../../backups/world.js';
import type { Server } from '../../db/schema.js';
import { AppError } from '../../http/errors.js';
import { telnetCommand, type TelnetTarget } from '../../lib/telnet.js';
import { assertInstallFolder, copyServerFile, keepOrMakeServerFolder, } from '../../lib/server-files.js';
import { msg } from '../../messages.js';
import type { LineEvent } from '../../process/patterns.js';
import { ServerNameSchema, stripControlChars } from '../../servers/schemas.js';
import type { SteamCmd } from '../../steam/steamcmd.js';
import { readConfigText, writePlainConfigText } from '../config-files.js';
import { takenPorts } from '../ports.js';
import { steamProgramUpdate } from '../program-update.js';
import { gameDefinition } from '../registry.js';
import { foldKey, splitLines, unreadableConfig } from '../setting-key.js';
import { allocatePorts, allocateSingle, exists, parseGameSettings, requireProgram, safeText, steamInstall } from '../steam-game.js';
import type { ConfigFile, GameAdapter, InstallContext, ModConfigSource, StartPlan } from '../types.js';
import { sevenDaysCustomMods } from './custom-mods.js';
import { sevenDaysWorldImport } from './world-import.js';

export const SEVENDAYS_APP_ID = 294420;
export const DEFAULT_PORT = 26900;
export const DEFAULT_TELNET_PORT = 8081;

export const binaryDir = (dir: string): string => path.join(dir, 'server');
// UserDataFolder: Saves/<world>/<game>, GeneratedWorlds/<world>, serveradmin.xml in Saves
export const dataDir = (dir: string): string => path.join(dir, 'data');
export const configPath = (dir: string): string => path.join(dataDir(dir), 'serverconfig.xml');

const NAME = /^[A-Za-z0-9 _-]{1,40}$/;

export const SevenDaysSettingsSchema = z
  .object({
    // Navezgane is the hand-made map; RWG generates one from the seed
    world: z.string().regex(NAME),
    gameName: z.string().regex(NAME),
    seed: z.string().regex(NAME),
    worldSize: z.number().int().min(4096).max(16384),
    maxPlayers: z.number().int().min(1).max(64),
    password: z.string().max(64),
    telnetPort: z.number().int(),
    telnetPassword: z.string().min(8).max(64),
    extraPorts: z.array(z.number().int()),
  })
  .strict();
export type SevenDaysSettings = z.infer<typeof SevenDaysSettingsSchema>;

export const CreateSevenDaysSchema = z
  .object({
    game: z.literal('sevendays'),
    name: ServerNameSchema,
    world: z.string().regex(NAME).default('Navezgane'),
    gameName: z.string().regex(NAME).default('MyGame'),
    seed: z.string().regex(NAME).default('WorldFoundry'),
    worldSize: z.number().int().min(4096).max(16384).default(6144),
    maxPlayers: z.number().int().min(1).max(64).default(8),
    password: z.string().max(64).default(''),
    port: z.number().int().min(1024).max(65533).optional(),
  })
  .strict();

export const EditSevenDaysSchema = z
  .object({ world: z.string().regex(NAME), gameName: z.string().regex(NAME), seed: z.string().regex(NAME), worldSize: z.number().int().min(4096).max(16384), maxPlayers: z.number().int().min(1).max(64), password: z.string().max(64) })
  .partial()
  .strict();

export const parseSevenDaysSettings = (server: Pick<Server, 'gameSettings'>): SevenDaysSettings => parseGameSettings(SevenDaysSettingsSchema, server);

const xmlEscape = (text: string): string =>
  stripControlChars(text).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

interface XmlAttribute {
  name: string;
  value: string;
  valueStart: number;
}

interface XmlElement {
  name: string;
  attributes: XmlAttribute[];
  // 0 is the root
  depth: number;
  start: number;
  // behind the start tag
  tagEnd: number;
  selfClosing: boolean;
  closeStart: number;
  // behind the whole element
  end: number;
}

const ENTITIES = new Map([['amp', '&'], ['lt', '<'], ['gt', '>'], ['quot', '"'], ['apos', "'"]]);
// The file is written as UTF-8 and must say so, whatever it was before. Any other name is left for xmlElements to refuse:
// some encodings could hide a tag that the game then sees.
const OLD_ENCODINGS = new Set(['utf-16', 'utf-16le', 'utf-16be', 'us-ascii', 'iso-8859-1', 'windows-1252']);
const declareUtf8 = (xml: string): string =>
  xml.replace(/^(\ufeff?<\?xml[^>]*?encoding\s*=\s*["'])([^"'>]*)(?=["'])/i, (all, before: string, name: string) => (OLD_ENCODINGS.has(name.toLowerCase()) ? `${before}utf-8` : all));

// Reads the elements of serverconfig.xml. Strict: what is not plain, complete XML is refused with the line.
function xmlElements(xml: string): XmlElement[] {
  const fail = (at: number, problem: string): AppError => unreadableConfig('serverconfig.xml', `line ${splitLines(xml.slice(0, at + 1)).length}: ${problem}`);
  const match = (pattern: RegExp, at: number): string => {
    pattern.lastIndex = at;
    return pattern.exec(xml)?.[0] ?? '';
  };
  const space = (at: number): number => at + match(/[ \t\r\n]*/y, at).length;
  const nameAt = (at: number): string => match(/[^\s"'<>/=&]+/y, at);
  const behind = (text: string, from: number, start: number): number => {
    const index = xml.indexOf(text, from);
    if (index === -1) throw fail(start, `"${text}" is missing`);
    return index + text.length;
  };

  const elements: XmlElement[] = [];
  const open: XmlElement[] = [];
  let at = xml.startsWith('\ufeff') ? 1 : 0;
  while (at < xml.length) {
    const start = xml.indexOf('<', at);
    if (open.length === 0 && xml.slice(at, start === -1 ? xml.length : start).trim() !== '') throw fail(space(at), 'text outside of <ServerSettings>');
    if (start === -1) break;
    if (xml.startsWith('<!--', start)) {
      at = behind('-->', start + 4, start);
    } else if (xml.startsWith('<![CDATA[', start)) {
      at = behind(']]>', start, start);
    } else if (xml.startsWith('<?', start)) {
      at = behind('?>', start, start);
      const head = xml.slice(start, at).toLowerCase();
      if (head.includes('encoding') && /encoding\s*=\s*["']([^"']*)["']/.exec(head)?.[1] !== 'utf-8') throw fail(start, 'the encoding must be UTF-8');
    } else if (xml.startsWith('</', start)) {
      const name = nameAt(start + 2);
      const element = open.pop();
      at = space(start + 2 + name.length);
      if (element === undefined || element.name !== name || xml[at] !== '>') throw fail(start, `</${name.slice(0, 40)}> does not fit here`);
      at++;
      element.closeStart = start;
      element.end = at;
    } else {
      const name = nameAt(start + 1);
      if (name === '' || name.startsWith('!')) throw fail(start, '"<" does not start a valid tag');
      if (open.length === 0 && (elements.length > 0 || name !== 'ServerSettings')) throw fail(start, 'the file must hold exactly one <ServerSettings>');
      const attributes: XmlAttribute[] = [];
      at = start + 1 + name.length;
      for (;;) {
        const next = space(at);
        const attribute = nameAt(next);
        if (attribute === '') {
          at = next;
          break;
        }
        const equals = space(next + attribute.length);
        const quoteAt = space(equals + 1);
        const quote = xml[quoteAt] ?? '';
        const close = quote === '"' || quote === "'" ? xml.indexOf(quote, quoteAt + 1) : -1;
        const value = xml.slice(quoteAt + 1, Math.max(close, 0));
        if (next === at || xml[equals] !== '=' || close === -1 || value.includes('<')) throw fail(next, `the attribute ${attribute.slice(0, 40)} is damaged`);
        attributes.push({ name: attribute, value, valueStart: quoteAt + 1 });
        at = close + 1;
      }
      const selfClosing = xml[at] === '/';
      if (selfClosing) at++;
      if (xml[at] !== '>') throw fail(start, `the tag <${name.slice(0, 40)}> is not closed`);
      at++;
      const element: XmlElement = { name, attributes, depth: open.length, start, tagEnd: at, selfClosing, closeStart: at, end: at };
      elements.push(element);
      if (!selfClosing) open.push(element);
    }
  }
  const unclosed = open.at(-1);
  if (unclosed !== undefined) throw fail(unclosed.start, `</${unclosed.name.slice(0, 40)}> is missing`);
  if (elements.length === 0) throw fail(0, '<ServerSettings> is missing');
  return elements;
}

// The setting an element names, folded. The game turns the name into a member of an enum, for which .NET also takes a
// number or a list with commas; such a name is no setting anybody writes by hand, so it is refused.
function settingName(element: XmlElement): string | null {
  const like = (name: string): XmlAttribute[] => element.attributes.filter((attribute) => foldKey(attribute.name).split(':').at(-1) === name);
  const names = like('name');
  const raw = names[0]?.value;
  if (raw === undefined) return null;
  // which one counts depends on the reader
  if (names.length > 1 || like('value').length > 1) throw unreadableConfig('serverconfig.xml', `the setting "${raw.slice(0, 40)}" has more than one name or value`);
  const name = foldKey(
    raw.replace(/&(?:#x([0-9a-f]{1,6})|#([0-9]{1,7})|([a-z]+));/gi, (all, hex: string | undefined, decimal: string | undefined, entity: string | undefined) => {
      if (entity !== undefined) return ENTITIES.get(entity) ?? all;
      const code = hex === undefined ? Number(decimal) : parseInt(hex, 16);
      return code > 0x10ffff ? all : String.fromCodePoint(code);
    }),
  );
  if (!/^[\p{L}_][\p{L}\p{N}_.-]*$/u.test(name)) throw unreadableConfig('serverconfig.xml', `"${raw.slice(0, 40)}" is not the name of a setting`);
  return name;
}

// the element, with its line when nothing else stands there
function withLine(xml: string, element: XmlElement): { start: number; end: number } {
  let { start, end } = element;
  while (xml[start - 1] === ' ' || xml[start - 1] === '\t') start--;
  while (xml[end] === ' ' || xml[end] === '\t') end++;
  const lineStart = start === 0 || xml[start - 1] === '\n' || xml[start - 1] === '\r';
  if (!lineStart || (xml[end] !== '\n' && xml[end] !== '\r')) return element;
  return { start, end: end + (xml.startsWith('\r\n', end) ? 2 : 1) };
}

// Sets <property name="X" value="..."/> in serverconfig.xml. Afterwards each setting stands in the file exactly once,
// directly below <ServerSettings>: repeated ones and other spellings are removed, a missing one is added at the end.
// Everything else stays as it is, also comments that hold a <property>. A file that is no valid XML is refused: the game
// could not read it either.
export function setProperties(current: string, values: Record<string, string>): string {
  const xml = declareUtf8(current);
  const own = new Map(Object.entries(values).map(([name, value]) => [foldKey(name), { name, value: xmlEscape(value) }]));
  const written = new Set<string>();
  const newline = xml.includes('\r\n') ? '\r\n' : '\n';
  let out = '';
  let copied = 0;
  const replace = (start: number, end: number, text: string): void => {
    out += xml.slice(copied, start) + text;
    copied = end;
  };
  const [root, ...elements] = xmlElements(xml) as [XmlElement, ...XmlElement[]];
  for (const element of elements) {
    // inside of an element that was replaced
    if (element.start < copied) continue;
    const folded = settingName(element) ?? '';
    const entry = own.get(folded);
    if (entry === undefined) continue;
    if (element.depth !== 1 || written.has(folded)) {
      const { start, end } = withLine(xml, element);
      replace(start, end, '');
      continue;
    }
    written.add(folded);
    const [name, value] = element.attributes;
    const tag = xml.slice(element.start, element.end);
    const opens = (attribute: XmlAttribute | undefined, text: string): boolean => attribute !== undefined && `${attribute.name}="` === text && xml.endsWith(text, attribute.valueStart);
    const usual = element.name === 'property' && element.selfClosing && element.attributes.length === 2 && opens(name, 'name="') && name?.value === entry.name && opens(value, 'value="');
    // the usual form keeps its spaces, which the file of the game uses to line up the values
    if (usual && value !== undefined && !/[\r\n]/.test(tag)) replace(value.valueStart, value.valueStart + value.value.length, entry.value);
    else replace(element.start, element.end, `<property name="${entry.name}" value="${entry.value}"/>`);
  }
  const missing = [...own].filter(([folded]) => !written.has(folded)).map(([, entry]) => `\t<property name="${entry.name}" value="${entry.value}"/>${newline}`);
  if (missing.length > 0) {
    if (root.selfClosing) replace(root.tagEnd - 2, root.tagEnd, `>${newline}${missing.join('')}</ServerSettings>`);
    else replace(root.closeStart, root.closeStart, missing.join(''));
  }
  return out + xml.slice(copied);
}

const READY = /GameServer\.Init successful|StartGame done/;
const SPAWNED = /PlayerSpawnedInWorld \(reason: (?:JoinMultiplayer|EnterMultiplayer)[^)]*\).*PlayerName='([^']{1,40})'/;
const LEFT = /Player disconnected: .*PlayerName='([^']{1,40})'/;

export function classifySevenDaysLine(line: string): LineEvent | null {
  if (line.length > 2000) return null;
  if (READY.test(line)) return { type: 'done' };
  const joined = SPAWNED.exec(line)?.[1];
  if (joined !== undefined) return { type: 'join', name: joined };
  const left = LEFT.exec(line)?.[1];
  if (left !== undefined) return { type: 'leave', name: left };
  return null;
}

export type Telnet = (target: TelnetTarget, command: string) => Promise<string>;

export interface SevenDaysAdapterOptions {
  steam: SteamCmd;
  platform?: NodeJS.Platform;
  telnet?: Telnet;
}

export class SevenDaysAdapter implements GameAdapter {
  readonly definition = gameDefinition('sevendays');
  readonly sandbox = { steam: true };
  readonly programUpdate = steamProgramUpdate(SEVENDAYS_APP_ID, binaryDir, (dir) => [this.executable(dir)]);
  readonly playerCount = 'poll' as const;
  readonly worldImport = sevenDaysWorldImport;
  readonly customMods = sevenDaysCustomMods;
  // the server reads no console input: commands, the player list and the clean stop go through telnet
  readonly stopCommand = null;
  announce(text: string): string {
    return `say "${text}"`;
  }
  readonly stopSignal = 'SIGINT' as const;
  readonly playerActions = [
    { id: 'kick', label: 'Kick', confirm: false, command: (name: string) => `kick "${name}"` },
    { id: 'ban', label: 'Ban', confirm: true, command: (name: string) => `ban add "${name}" 10 years` },
    { id: 'unban', label: 'Unban', confirm: false, command: (name: string) => `ban remove "${name}"` },
    { id: 'admin', label: 'Make admin', confirm: true, command: (name: string) => `admin add "${name}" 0` },
  ];
  private readonly platform: NodeJS.Platform;
  private readonly telnet: Telnet;

  constructor(private readonly options: SevenDaysAdapterOptions) {
    this.platform = options.platform ?? process.platform;
    this.telnet = options.telnet ?? telnetCommand;
  }

  executable(dir: string): string {
    return path.join(binaryDir(dir), this.platform === 'win32' ? '7DaysToDieServer.exe' : '7DaysToDieServer.x86_64');
  }

  classifyLine(line: string): LineEvent | null {
    return classifySevenDaysLine(line);
  }

  private target(server: Server): TelnetTarget {
    const settings = parseSevenDaysSettings(server);
    return { port: settings.telnetPort, password: settings.telnetPassword };
  }

  async sendCommand(server: Server, _dir: string, command: string): Promise<string[]> {
    const answer = await this.telnet(this.target(server), command);
    return answer.split('\n').filter((line) => line.trim() !== '');
  }

  async stop(server: Server): Promise<void> {
    await this.telnet(this.target(server), 'saveworld');
    await this.telnet({ ...this.target(server), quietMs: 200 }, 'shutdown');
  }

  // "lp": one line per player "0. id=171, Bob, pos=(...)", then "Total of N in the game"
  async playerList(server: Server): Promise<{ names: string[] | null; count: number | null }> {
    const answer = await this.telnet(this.target(server), 'lp');
    const names = [...answer.matchAll(/^\d+\. id=\d+, ([^,]{1,40}),/gm)].map((match) => match[1] ?? '').filter((name) => name !== '');
    const total = /Total of (\d+) in the game/.exec(answer)?.[1];
    // neither a player nor the total: the console was cut off or too slow, which does not mean nobody is there
    if (total === undefined && names.length === 0) return { names: null, count: null };
    return { names, count: total === undefined ? names.length : Number(total) };
  }

  checkName(_server: Server, name: string): void {
    safeText(name, 'server name');
  }

  async createColumns(raw: unknown, others: Server[]): Promise<Partial<Server>> {
    const input = CreateSevenDaysSchema.parse(raw);
    safeText(input.name, 'server name');
    if (input.password !== '') safeText(input.password, 'password');
    const taken = takenPorts(others);
    const port = allocatePorts(input.port, DEFAULT_PORT, [0, 1, 2], taken);
    for (const offset of [0, 1, 2]) taken.add(port + offset);
    const telnetPort = allocateSingle(undefined, DEFAULT_TELNET_PORT, taken);
    const settings: SevenDaysSettings = {
      world: input.world,
      gameName: input.gameName,
      seed: input.seed,
      worldSize: input.worldSize,
      maxPlayers: input.maxPlayers,
      password: input.password,
      telnetPort,
      telnetPassword: randomBytes(12).toString('base64url'),
      extraPorts: [port + 1, port + 2],
    };
    return { name: input.name, loader: 'vanilla', mcVersion: '', port, maxRamMb: 8192, minRamMb: 1024, eulaAccepted: true, gameSettings: JSON.stringify(settings) };
  }

  async applySettings(server: Server, raw: unknown): Promise<Partial<Server>> {
    const next = { ...parseSevenDaysSettings(server), ...EditSevenDaysSchema.parse(raw) };
    if (next.password !== '') safeText(next.password, 'password');
    return { gameSettings: JSON.stringify(SevenDaysSettingsSchema.parse(next)) };
  }

  installTitle(): string {
    return '7 Days to Die';
  }

  async validateInstall(server: Server): Promise<void> {
    parseSevenDaysSettings(server);
    if (this.platform !== 'linux' && this.platform !== 'win32') throw new AppError(422, 'STEAMCMD_PLATFORM', 'SteamCMD servers are supported on Windows and Linux only.');
  }

  checkInstallFolder(_server: Server, dir: string): Promise<void> {
    return assertInstallFolder(dir, binaryDir(dir));
  }

  async install(server: Server, ctx: InstallContext): Promise<Partial<Server>> {
    await steamInstall(ctx, { steam: this.options.steam, appId: SEVENDAYS_APP_ID, branch: 'public', title: '7 Days to Die', dir: binaryDir(ctx.dir), check: () => this.checkInstallFolder(server, ctx.dir) });
    await requireProgram(ctx.dir, this.executable(ctx.dir), 'install');
    await keepOrMakeServerFolder(ctx.dir, dataDir(ctx.dir));
    // the template that ships with the server, so every setting is documented in the file
    if (!(await exists(configPath(ctx.dir))) && (await exists(path.join(binaryDir(ctx.dir), 'serverconfig.xml')))) {
      await copyServerFile(ctx.dir, path.join(binaryDir(ctx.dir), 'serverconfig.xml'), configPath(ctx.dir), ctx.dir);
    }
    return {};
  }

  // The settings WorldFoundry owns are written into serverconfig.xml on every start; everything else in it is the user's
  private async writeConfig(server: Server, dir: string): Promise<void> {
    const settings = parseSevenDaysSettings(server);
    const { text: saved } = await readConfigText(dir, configPath(dir));
    const current = saved.trim() === '' ? '<?xml version="1.0"?>\n<ServerSettings>\n</ServerSettings>\n' : saved;
    const serverName = stripControlChars(server.name).trim() || 'Server';
    await writePlainConfigText(
      dir,
      configPath(dir),
      setProperties(current, {
        ServerName: serverName,
        ServerPort: String(server.port),
        ServerMaxPlayerCount: String(settings.maxPlayers),
        ServerPassword: settings.password,
        GameWorld: settings.world,
        WorldGenSeed: settings.seed,
        WorldGenSize: String(settings.worldSize),
        GameName: settings.gameName,
        UserDataFolder: dataDir(dir),
        TelnetEnabled: 'true',
        TelnetPort: String(settings.telnetPort),
        TelnetPassword: settings.telnetPassword,
        TelnetFailedLoginLimit: '10',
        WebDashboardEnabled: 'false',
      }),
    );
  }

  async planStart(server: Server, dir: string): Promise<StartPlan> {
    const settings = parseSevenDaysSettings(server);
    const executable = this.executable(dir);
    await requireProgram(dir, executable, 'start');
    await keepOrMakeServerFolder(dir, dataDir(dir));
    await this.writeConfig(server, dir);
    return {
      kind: 'launch',
      plan: {
        command: executable,
        // "-logfile -" sends the Unity log to the console WorldFoundry reads
        // -UserDataFolder: since 7 Days to Die 1.0 the save folder is a start parameter; the serverconfig.xml property is
        // ignored there (logged as UNUSED_UserDataFolder) and saves would land in the home folder of the service account
        args: ['-quit', '-batchmode', '-nographics', '-dedicated', `-configfile=${configPath(dir)}`, `-UserDataFolder=${dataDir(dir)}`, '-logfile', '-'],
        cwd: binaryDir(dir),
        port: server.port,
        startLine: msg('SERVER_STARTING_GAME', { game: '7 Days to Die', port: server.port }),
        notes: [],
        beforeSpawn: async () => undefined,
        javaPath: null,
        redact: [settings.telnetPassword, ...(settings.password === '' ? [] : [settings.password])],
        ...(this.platform === 'win32' ? {} : { env: { LD_LIBRARY_PATH: `${binaryDir(dir)}${process.env['LD_LIBRARY_PATH'] === undefined ? '' : `:${process.env['LD_LIBRARY_PATH']}`}` } }),
      },
    };
  }

  async afterClone(clone: Server, dir: string): Promise<void> {
    if (await exists(configPath(dir))) await this.writeConfig(clone, dir);
  }

  // The admins, the whitelist and the bans lie beside the saves. A map the settings name is needed to start: the game
  // only creates one by itself for "RWG"; what was played on it lies in Saves.
  withoutWorld(server: Server, dir: string): { leaveOut: string[]; keep: string[] } {
    const saves = path.join(dataDir(dir), 'Saves');
    const generated = path.join(dataDir(dir), 'GeneratedWorlds');
    const { world } = parseSevenDaysSettings(server);
    const map = path.join(generated, world);
    return { leaveOut: [saves, generated], keep: [path.join(saves, 'serveradmin.xml'), ...(world !== 'RWG' && existsSync(map) ? [map] : [])] };
  }

  // Saves holds the games and serveradmin.xml, GeneratedWorlds the random worlds; serverconfig.xml is the configuration
  async backupLayout(_server: Server, dir: string): Promise<BackupLayout> {
    return {
      root: dataDir(dir),
      levelName: 'Saves',
      worlds: () => ['Saves', 'GeneratedWorlds'],
      configFiles: ['serverconfig.xml'],
      configDirs: [],
      live: false,
      saveCommand: 'saveworld',
      validateLevel: (level) => {
        if (level !== 'Saves') throw new AppError(422, 'BACKUP_INVALID', 'The backup does not belong to a 7 Days to Die server.');
        return level;
      },
    };
  }

  // a mod has no folder of its own for settings: they are among its files, next to the description of the mod itself
  async modConfigs(): Promise<ModConfigSource[]> {
    return [{ folder: 'server/Mods', minDepth: 1, maxDepth: 4, skip: /^modinfo\.xml$/i, modOf: ([folder = null]) => folder }];
  }

  configFiles(_server: Server, dir: string): ConfigFile[] {
    return [
      { key: 'serverconfig', label: 'serverconfig.xml', description: 'All game rules (difficulty, loot, day length, blood moon …). Name, port, players, password, world and telnet are set by WorldFoundry on every start.', file: configPath(dir), display: 'data/serverconfig.xml', format: 'text' },
      { key: 'serveradmin', label: 'serveradmin.xml', description: 'Admins, whitelist and bans. Created on the first start.', file: path.join(dataDir(dir), 'Saves', 'serveradmin.xml'), display: 'data/Saves/serveradmin.xml', format: 'text' },
    ];
  }
}
