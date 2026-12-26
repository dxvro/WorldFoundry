import type { CommandWrap } from '../process/sandbox.js';
import type { BackupLayout } from '../backups/world.js';
import type { ModConfigFormat } from '../contract.js';
import type { Server } from '../db/schema.js';
import type { AppError } from '../http/errors.js';
import type { Msg, Text } from '../messages.js';
import type { LineEvent } from '../process/patterns.js';

// Every game WorldFoundry knows. A game with availability 'planned' is listed with its disclaimer and facts, but no
// server can be created for it yet.
export const GAME_IDS = ['minecraft', 'zomboid', 'satisfactory', 'ark', 'asa', 'valheim', 'sevendays', 'palworld', 'terraria', 'vrising', 'astroneer'] as const;
export type GameId = (typeof GAME_IDS)[number];

export type GameAvailability = 'available' | 'planned';
export type HostPlatform = 'win32' | 'linux';

// Where a game takes its mods from. `requiresKey` means the user has to enter an own API key for that source:
// WorldFoundry is open source and never ships one.
export interface ModSourceInfo {
  id: string;
  name: string;
  url: string;
  requiresKey: boolean;
  // true while the source is being built: listed, but not usable in the interface yet
  inProgress?: boolean;
  // what works without a key, when `requiresKey` only limits the source instead of blocking it
  note?: string;
}

export interface GamePort {
  purpose: string;
  port: number;
  protocol: 'tcp' | 'udp' | 'tcp+udp';
}

// The static facts of a game: what the interface shows before a server exists, and what the legal pages print.
// Parts of the server API that only some games have; the name is the path part after /api/servers/:id/
export const GAME_FEATURES = ['properties', 'players', 'world', 'mods', 'curseforge', 'icon', 'version', 'modpack'] as const;
export type GameFeature = (typeof GAME_FEATURES)[number];

export interface GameDefinition {
  id: GameId;
  name: string;
  availability: GameAvailability;
  // true once a release has run the game against its real dedicated server and it works there (docs/REAL-SERVER-TESTS.md
  // says how far each one was checked); false: built and tested only against a simulated server, so the interface asks first
  tested: boolean;
  // the optional parts of the server API this game has
  features: GameFeature[];
  // owners of the game and its trademarks, as named in the disclaimer
  rightsHolders: string[];
  // The sentence shown wherever the game appears. WorldFoundry is not a product of any of the rights holders.
  disclaimer: string;
  // the license or EULA a user accepts for the server software, and who accepts it (always the user, never WorldFoundry)
  eula: { name: string; url: string } | null;
  // how the server files get onto the machine; WorldFoundry never ships game files
  delivery: { kind: 'vendor-download' } | { kind: 'steamcmd'; appId: number; anonymous: boolean };
  platforms: HostPlatform[];
  ports: GamePort[];
  modSources: ModSourceInfo[];
  // one line on what the game is, shown where a game is chosen; written by WorldFoundry, not the publisher's text
  summary: string;
  // rough size of the server files after installation and the memory a small server should get, to plan the machine
  diskGb: number;
  ramGb: number;
  // true when the server runs on a JVM whose heap maximum is configured by server.maxRamMb (-Xmx)
  hasHeapLimit: boolean;
}

// ---- The adapter: everything the core needs from a game ----
//
// The core owns what is the same for every game: the install queue, its state and log, the process (spawn, console,
// metrics, clean stop), ports, locks and the HTTP API. A game adapter supplies what differs: install, launch, ready
// and player detection, the backup layout and save command, the chat command for announcements and its settings
// (stored as JSON in servers.game_settings and checked with the adapter's own schema). server.properties, the
// Minecraft player lists, the Minecraft world import and Modrinth mods are Minecraft only (GameDefinition.features).


export type { LineEvent };

export interface InstallContext {
  dir: string;
  signal: AbortSignal;
  // one line of install.log
  log: (line: string) => void;
  // live progress for the interface
  progress: (phase: string, percent: number | null, message: Text) => void;
  // true during a modpack update that already applied the pack files and only needs the loader reinstalled
  skipModpack?: boolean;
}

// Work that has to finish before the process can be started (Minecraft: a missing Java runtime is downloaded).
// It runs in the background without the server lock; the core then asks for the start plan again.
export interface PreparationTask {
  // the Java major for the Java runtime list ("in use by"), null for other kinds of preparation
  javaMajor: number | null;
  // console line when the preparation begins, and status text while it runs
  notice: Msg;
  status: (percent: number | null) => Msg;
  run: (signal: AbortSignal, onProgress: (step: { phase: string; percent: number | null; text: Text }) => void) => Promise<void>;
  done: Msg;
  cancelled: Msg;
  failed: Msg;
  // when the start plan asks for the same preparation again right after it succeeded
  stillMissing: () => AppError;
}

export interface LaunchPlan {
  command: string;
  args: string[];
  port: number;
  // the first console line of the run
  startLine: Msg;
  // console notes shown after it, and returned as warnings of the start request
  notes: Msg[];
  // runs after the port check, right before the process is spawned (Minecraft: eula.txt)
  // `wrap` puts a command into the sandbox of this server; programs that run code or files of the server go through it
  beforeSpawn: (wrap: CommandWrap) => Promise<void>;
  // remembered while the process runs, for the Java runtime list
  javaPath: string | null;
  // working folder of the process; the server folder when absent
  cwd?: string;
  // secrets in the command line that must never show up in the console
  redact?: string[];
  // extra environment variables (a separate home folder, so the save games of two servers stay apart)
  env?: Record<string, string>;
  // asked every few seconds while the server starts; true means players can join (for games whose log has no clear line)
  readiness?: () => Promise<boolean>;
  // Windows servers through Wine: the started process is Wine's start.exe, and the game runs beside it as a process of
  // its own. The processes that carry this WINEPREFIX count for memory and CPU, and `afterKill` ends them all when
  // the server has to be killed.
  winePrefix?: string;
  afterKill?: () => Promise<void>;
}

export type StartPlan =
  | { kind: 'prepare'; task: PreparationTask; port: number; notes: Msg[] }
  | { kind: 'launch'; plan: LaunchPlan };

// How a game adapter determines the number of online players (used for "stop when empty"):
// - 'console': classifyLine emits both 'join' and 'leave', and countQuery confirms the count before stopping
// - 'poll': playerList() reports the count (null or a failed poll means unknown)
// - 'none': the adapter cannot reliably tell when the server is empty
export type PlayerCountMode = 'console' | 'poll' | 'none';

// Console command used to confirm the number of online players before an idle auto-stop.
export interface PlayerCountQuery {
  command: string;
  parse(line: string): number | null;
}

export type LogKind = 'log' | 'crash';

// A folder in which a game writes logs or crash reports
export interface LogSource {
  dir: string;
  // file names inside it
  match: RegExp;
  kind: LogKind;
  // levels of subfolders that are read as well; default: none
  depth?: number;
  // links must not lead out of this folder; default: the server folder
  root?: string;
}

// Updating the installed program of a game in its folder. The adapter's install() runs again over the existing files.
export interface ProgramUpdateSupport {
  // what is installed, for display; null when it cannot be told
  installed(server: Server, dir: string): Promise<{ version: string | null; updatedAt: Date | null }>;
  // after a failed update: whether the program of one version is complete, so the server can still be started
  usable(dir: string, server: Server): Promise<boolean>;
  // the newest version the publisher offers; absent when asking is not cheap (Steam)
  latest?(signal: AbortSignal, server: Server): Promise<string>;
}

export interface GameAdapter {
  readonly definition: GameDefinition;
  // How this game reports the number of online players; absent falls back to 'poll' if playerList exists, else 'none'.
  readonly playerCount?: PlayerCountMode;
  // For playerCount: 'console', the command and line parser used to confirm the count before stopping.
  readonly countQuery?: PlayerCountQuery;
  // Optional per-server check when a game setting prevents reading the player count (e.g. Valheim crossplay disables A2S).
  canCountPlayers?(server: Server): boolean;

  // Columns of a new server row from the create request. Minecraft keeps its own create path (loader catalog) and has none.
  createColumns?(input: unknown, others: Server[]): Promise<Partial<Server>>;
  // What the game needs when its servers are isolated (process/sandbox.ts): the Steam client library of SteamCMD, and
  // Java options through JAVA_TOOL_OPTIONS for a game that starts Java itself
  readonly sandbox?: { steam?: boolean; javaEnv?: boolean };
  // Checks a new server name on rename; throws AppError when the game does not allow it.
  checkName?(server: Server, name: string): void;

  // First line of install.log
  installTitle(server: Server): string;
  // Checks before an installation is queued; throws AppError when it cannot work.
  validateInstall(server: Server, options: { checkJava: boolean }): Promise<void>;
  // Throws SERVER_FILE_OUTSIDE when something install() writes to leads out of the server folder through a link. Called
  // before anything changes; install() calls it again after a program that is not part of WorldFoundry has run.
  checkInstallFolder(server: Server, dir: string): Promise<void>;
  // Puts the server files into ctx.dir. Returns the columns of the server row that the installation sets.
  install(server: Server, ctx: InstallContext): Promise<Partial<Server>>;

  // Absent: the game has no update in place (Minecraft changes its version instead)
  readonly programUpdate?: ProgramUpdateSupport;

  // Everything the start needs, or the preparation that has to run first. `resumed` is true right after a preparation.
  planStart(server: Server, dir: string, options: { resumed: boolean }): Promise<StartPlan>;
  // Readiness and players from one console line
  classifyLine(line: string): LineEvent | null;
  // The console line that saves and exits; null when the game has none and the process gets `stopSignal`
  readonly stopCommand: string | null;
  // The console command that shows a message to everyone in the game (a warning before a planned restart); absent
  // when the game has none
  announce?(text: string): string;
  // SIGTERM when absent; on Windows a signal ends the process at once
  readonly stopSignal?: NodeJS.Signals;

  // The folders a backup holds
  backupLayout(server: Server, dir: string): Promise<BackupLayout>;
  // What a copy without the world leaves out and a reset of the world removes, and the files or folders inside it that
  // stay anyway, as absolute paths (games/world-paths.ts). Absent: the worlds of the backup layout
  withoutWorld?(server: Server, dir: string): { leaveOut: string[]; keep: string[] };
  // Worlds the server has but does not play at the moment (Terraria: those of the other server program). Backups and a
  // reset leave them alone; a copy without the world leaves them out.
  unusedWorlds?(server: Server, dir: string): string[];
  // After the files of a copied server are in place: what depends on its ports or must be its own
  afterClone?(clone: Server, dir: string, source: { server: Server; dir: string }): Promise<void>;
  // After the world of a server was removed: what else the new one needs, so the game clients do not take it for the old
  afterReset?(server: Server, dir: string): Promise<void>;
  // Taking over a world from an uploaded file (worldio/game-world.ts); absent: the game has no world import of its own
  readonly worldImport?: WorldImportSupport;
  // Mods the user uploads as files (games/custom-mods.ts); absent: the game takes none
  readonly customMods?: CustomModSupport;
  // Game settings that can change after creation (world, password, player limit …), checked and merged by the
  // adapter; the core saves the result while the server is stopped. An installState of 'pending' among the columns means
  // that the server has to be installed again before its next start. Absent: settings only change in the config files.
  applySettings?(server: Server, input: unknown, others: Server[]): Promise<Partial<Server>>;

  // For games that read no console input (ARK: RCON): sends one command and returns the answer as lines
  sendCommand?(server: Server, dir: string, command: string): Promise<string[]>;
  // A clean stop through the game's own channel; when it fails the core falls back to stopCommand / stopSignal
  stop?(server: Server, dir: string): Promise<void>;
  // Asked every few seconds while the server is online, for games whose log does not show players
  playerList?(server: Server, dir: string): Promise<{ names: string[] | null; count: number | null }>;
  // What the Players tab offers for one player; the core sends the command
  readonly playerActions?: readonly PlayerAction[];
  // turns what the user typed into what the commands need (ARK: the Steam id of a player)
  resolvePlayer?(serverId: string, nameOrId: string): string;

  // Settings files the interface offers as text; none for Minecraft, which has its own editors
  configFiles?(server: Server, dir: string): ConfigFile[];
  // Where the mods of this server keep their settings files (games/mod-configs.ts); absent: the game has no such files
  modConfigs?(server: Server, dir: string): Promise<ModConfigSource[]>;
  // Where the game writes log files and crash reports; absent: only the installation log is offered
  logSources?(server: Server, dir: string): LogSource[];
  // Checks a new text of a file before it is written; returns columns of the server row that change with it
  checkConfig?(server: Server, file: ConfigFile, text: string, others: Server[]): Promise<Partial<Server>>;
}

export function playerCountMode(adapter: Pick<GameAdapter, 'playerCount' | 'playerList'>): PlayerCountMode {
  if (adapter.playerCount !== undefined) return adapter.playerCount;
  return adapter.playerList !== undefined ? 'poll' : 'none';
}

export function supportsPlayerCount(
  adapter: Pick<GameAdapter, 'playerCount' | 'playerList' | 'countQuery' | 'canCountPlayers'>,
  server: Server,
): boolean {
  const mode = playerCountMode(adapter);
  if (mode === 'none') return false;
  if (mode === 'console' && adapter.countQuery === undefined) return false;
  return adapter.canCountPlayers?.(server) ?? true;
}

export interface ConfigFile {
  key: string;
  label: string;
  description: string;
  // absolute path
  file: string;
  // links must not lead out of this folder; default: the server folder
  root?: string;
  // relative to the server folder, for display
  display: string;
  format: 'ini' | 'lua' | 'json' | 'text';
}

// A folder with settings files of mods. The same rule finds the files and decides which paths a request may name.
export interface ModConfigSource {
  // relative to the server folder, with "/" on every system
  folder: string;
  // only these files directly in the folder, whether or not a mod is installed; absent: every settings file in it
  files?: readonly string[];
  // how many folders may lie between `folder` and a file: at least (default 0) and at most (default 0)
  minDepth?: number;
  maxDepth?: number;
  // names of files that are no settings
  skip?: RegExp;
  // where an ending means another format than usual (mod-configs.ts)
  formats?: Readonly<Record<string, ModConfigFormat>>;
  // the sections that belong to the game (ModConfigFile.gameSections)
  gameSections?: readonly string[];
  // The mod a file belongs to; `parts` is its path inside `folder`. Absent: it cannot be told
  modOf?(parts: readonly string[], help: ModConfigHelp): string | null | Promise<string | null>;
}

export interface ModConfigHelp {
  // the first lines of the file
  head(): Promise<string>;
  // the name of the installed mod (table `mods`) that a file or folder of this name belongs to
  installed(name: string): string | null;
}

export interface PlayerAction {
  id: string;
  label: string;
  // asked again before the command is sent
  confirm: boolean;
  // the console command; `name` is already checked against `nameRule`
  command: (name: string) => string;
}

// ---- world import of a game other than Minecraft ----

export interface WorldImportContext {
  server: Server;
  // the server folder
  dir: string;
  layout: BackupLayout;
}

// A world laid out like a backup of this server: `worlds` and `configItems` are names directly in the output folder
export interface PreparedWorld {
  worlds: string[];
  configItems: string[];
  warnings: Msg[];
}

export interface WorldImportSupport {
  // an uploaded file that is a save game itself rather than an archive (a Satisfactory .sav)
  singleFile?: (fileName: string) => boolean;
  // a WorldFoundry export or backup of another server of this game: renames what carries that server's names
  adopt?: (out: string, sourceLevel: string, ctx: WorldImportContext) => Promise<void>;
  // a world in the game's own format, wherever it sits in the upload; moves it into `out`
  native: (staged: string, out: string, ctx: WorldImportContext) => Promise<PreparedWorld>;
  // after the world is in place; what the server row decides (ports) is written again
  after?: (ctx: WorldImportContext) => Promise<Msg[]>;
}

// ---- mods uploaded as a file (games/custom-mods.ts) ----

// A mod the user brought as a file: made by themselves, or from a site WorldFoundry does not search.
export interface CustomMod {
  id: string;
  name: string;
  // where it lives, relative to the server folder
  location: string;
  sizeBytes: number;
  // whether the game loads it (Zomboid: in Mods=, ARK: in ActiveMods); null when the game loads every mod it finds
  active: boolean | null;
}

export interface CustomModsView {
  supported: boolean;
  // what an upload may be, for the file picker
  accept: string;
  mods: CustomMod[];
}

// Per game: where uploaded mods go and how the game is told to load them. `staged` is the unpacked upload.
export interface CustomModSupport {
  accept: string;
  list(server: Server, dir: string): Promise<CustomMod[]>;
  install(server: Server, dir: string, staged: string): Promise<CustomMod[]>;
  remove(server: Server, dir: string, id: string): Promise<void>;
}
