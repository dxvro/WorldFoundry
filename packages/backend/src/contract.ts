// Wire types of the HTTP and WebSocket API. The frontend imports this file with `import type` only, so it
// must stay free of runtime dependencies on Node: every import below is type-only or reaches a pure module.
//
// Translatable texts. Every human-readable text outside an AppError carries its English wording in the text field
// and, next to it, a reference { key, params? } (MessageRef) that a client can render in its own language:
//   - for a text field `x` the reference is `xRef` (`message`/`messageRef`, `error`/`errorRef`, `note`/`noteRef`,
//     `text`/`textRef` on console lines); for a list `xs` it is the parallel list `xRefs` (same order and length)
//   - a reference is null (or absent) where the text has no key: rows stored before references existed, output of
//     other programs (the update service's status text, the Minecraft server's console), text of the user
//   - a key is one of MessageKey (params in MessageParamsMap), the AppError code of an error (params in
//     ErrorParamsMap, the same as `error.params` of the HTTP error body), or MESSAGE_LIST (several messages in a row)
//   - a param is a string, a number or a nested MessageRef (the `reason` of a failure); unknown keys and missing
//     params fall back to the English text
//   - import notices have `code` (their key, unless `key` is set), `params` and `text`
import type { BackupCheckState, BackupKind, BackupStatus, DependencyType, InstallState, Loader, ModSource, UpdateStatus } from './db/enums.js';
import type { Backup, Mod, ModDependency, ModUpdateLogEntry as ModUpdateLogRow, Server } from './db/schema.js';
import type { GameDefinition, LogKind } from './games/types.js';
import type { LogFileInfo, LogFileText } from './logs/service.js';
import type { AppEvent } from './events/bus.js';
import type { MessageParams, MessageRef } from './messages.js';
import type { InstallLogLine, InstallLogView } from './installer/install-log.js';
import type { LaunchSpec } from './installer/launch-spec.js';
import type { JavaRuntime } from './java/select.js';
import type { Category, SearchIndex, VersionType } from './modrinth/types.js';
import type { ResourceLimitsStatus } from './process/limits.js';
import type { ConsoleLine, RuntimeStatus } from './process/types.js';
import type { PropertiesPatch, TypedProperties } from './properties/typed.js';
import type { CreateServerInput, UpdateServerInput } from './servers/schemas.js';
import type { RestartSchedule } from './restarts/types.js';
import type {
  ModpackHit,
  ModpackKeptFilePreview,
  ModpackModChange,
  ModpackRef,
  ModpackSearchResponse,
  ModpackUpdateJob,
  ModpackUpdatePhase,
  ModpackUpdatePreview,
  ModpackUpdateProgress,
  ModpackUpdateResult,
  ModpackVersionDto,
  ServerModpackVersionsResponse,
} from './modpacks/types.js';
import type { InstallMode, LatestRelease, SystemUpdateState, UpdateHistoryEntry, UpdatePhase, UpdatePlan, UpdateProgress } from './update/types.js';

export type {
  ModpackHit,
  ModpackKeptFilePreview,
  ModpackModChange,
  ModpackRef,
  ModpackSearchResponse,
  ModpackUpdateJob,
  ModpackUpdatePhase,
  ModpackUpdatePreview,
  ModpackUpdateProgress,
  ModpackUpdateResult,
  ModpackVersionDto,
  ServerModpackVersionsResponse,
};
export type { LogFileInfo, LogFileText, LogKind };
export type {
  AppEvent,
  BackupCheckState,
  BackupKind,
  BackupStatus,
  InstallLogLine,
  InstallLogView,
  Category,
  ConsoleLine,
  CreateServerInput,
  DependencyType,
  InstallState,
  JavaRuntime,
  LaunchSpec,
  Loader,
  Mod,
  ModDependency,
  ModSource,
  PropertiesPatch,
  RuntimeStatus,
  SearchIndex,
  TypedProperties,
  UpdateServerInput,
  UpdateStatus,
  VersionType,
};
export type { ErrorParamsMap, MessageKey, MessageParams, MessageParamsMap, MessageRef } from './messages.js';
export type { InstallMode, LatestRelease, SystemUpdateState, UpdateHistoryEntry, UpdatePhase, UpdatePlan, UpdateProgress };
export type { SelfUpdateResult } from './db/enums.js';
export type { RestartSchedule };
export type { Diagnosis, DiagnosisAction, DiagnosisActionCode, DiagnosisCause, DiagnosisCode, DiagnosisParams } from './diagnosis/types.js';
export type { ConsoleStream, ServerState } from './process/types.js';
export type { GameAvailability, GameDefinition, GameId, GamePort, HostPlatform, ModSourceInfo } from './games/types.js';
export type * from './worldio/dto.js';

// How the interface reads a settings file of a mod; 'forge' is the format of Forge up to Minecraft 1.12
export type ModConfigFormat = 'ini' | 'toml' | 'json' | 'yaml' | 'properties' | 'forge' | 'lua' | 'text';

export interface ModConfigFile {
  // relative to the server folder, with "/"; identifies the file in the API
  path: string;
  // for display: the path inside the settings folder it was found in
  name: string;
  // name of the mod it belongs to; null when that cannot be told
  mod: string | null;
  format: ModConfigFormat;
  sizeBytes: number;
  // ISO time
  modifiedAt: string;
  // Sections of the file that belong to the game and not to a mod, [] for a file of a mod. Compared without upper/lower
  // case with the section path joined by "."; "" is the top level; "*" at the end matches any rest
  gameSections: string[];
}

export interface ModConfigList {
  files: ModConfigFile[];
  // there are more files than the list shows
  truncated: boolean;
}

export interface ModConfigText {
  file: ModConfigFile;
  // without a byte order mark
  text: string;
  // hash of the bytes on the disk; saving needs it, so nobody overwrites what somebody else changed meanwhile
  version: string;
}

export interface ErrorBody {
  // params: the dynamic parts of the message (host, name, number, ...); details repeats them when nothing else is in there
  error: { code: string; message: string; details?: unknown; params?: MessageParams };
}

// One row of the mod update log; errorRef belongs to `error`
export type ModUpdateLogEntry = Omit<ModUpdateLogRow, 'errorRef'> & { errorRef: MessageRef | null };

export interface ServerDto extends Omit<Server, 'launchSpec' | 'installErrorRef' | 'modpack' | 'restartSchedule'> {
  launchSpec: LaunchSpec | null;
  // restarts at set times of day with a warning in the game; null: none
  restartSchedule: RestartSchedule | null;
  // when the next planned restart happens (ISO time); null without a schedule
  nextRestartAt: Date | null;
  // whether this server can report its player count for "stop when empty" (derived from the game adapter)
  idleStopAvailable: boolean;
  // the Modrinth modpack the server was created from
  modpack: ModpackRef | null;
  // key and params for `installError`; null for errors stored before references existed
  installErrorRef: MessageRef | null;
  status: RuntimeStatus;
  // the last search for mod updates (scheduled, after a start, or on the Mods page); null: not searched yet
  modUpdates: ModUpdateSummary | null;
}

// the installed program of a game server (Steam games: the build id) and its update in place
export interface ProgramUpdateInfo {
  supported: boolean;
  version: string | null;
  // ISO time of the last installation or update
  updatedAt: string | null;
  // whether the newest version can be asked for, and the answer
  canCheck: boolean;
  latest: string | null;
}

export interface ModUpdateSummary {
  count: number;
  projects: string[];
  checkedAt: string;
}

export interface GamesInfo {
  games: GameDefinition[];
}

export interface HealthInfo {
  status: 'ok';
  database: 'ok';
  version?: string;
  uptimeSeconds?: number;
  lanUrls?: string[];
  // preferred host players join at (configured publicAddress host; for owner/operator else first LAN address; else null)
  joinHost?: string | null;
}

export type { LimitsUnavailableReason, ResourceLimitsStatus } from './process/limits.js';

export type SandboxUnavailableReason = 'platform' | 'perl-missing' | 'kernel';

// Isolation of the game servers (Linux, Landlock)
export interface SandboxStatus {
  // the general setting; a server can have its own (ServerDto.sandbox)
  enabled: boolean;
  available: boolean;
  reason: SandboxUnavailableReason | null;
  // whether the kernel also keeps a server from ending processes outside its sandbox
  signals: boolean;
}

export interface SystemInfo {
  totalMemoryMb: number;
  freeMemoryMb: number;
  cpuCount: number;
  platform: string;
  arch: string;
  javaRuntimes: JavaRuntime[];
  // whether a missing Java is installed automatically (JAVA_AUTO_INSTALL)
  javaAutoInstall: boolean;
  managedJava: ManagedJavaDto[];
  javaInstalls: JavaInstallState[];
  // per-server memory and CPU limits (Linux cgroup v2); reason says why they cannot be used
  resourceLimits: ResourceLimitsStatus;
  sandbox: SandboxStatus;
}

// GET /api/system/usage: the load of the machine and of every running server over the last minutes
export interface UsagePoint {
  at: number;
  // busy share of all cores, 0 to 100; null for the very first reading
  cpuPercent: number | null;
  memoryUsedBytes: number;
}

export interface ServerUsagePoint {
  at: number;
  // percent of the whole machine, like status.cpuPercent
  cpuPercent: number | null;
  rssBytes: number | null;
}

export interface UsageResponse {
  intervalMs: number;
  host: {
    cpuCount: number;
    cpuModel: string | null;
    // 1, 5 and 15 minutes; null on Windows, which has none
    loadAverage: number[] | null;
    uptimeSeconds: number;
    totalMemoryBytes: number;
    // the volume of the data folder
    disk: { totalBytes: number; freeBytes: number } | null;
    // WorldFoundry itself
    appMemoryBytes: number;
  };
  samples: UsagePoint[];
  servers: Array<{ serverId: string; samples: ServerUsagePoint[] }>;
}

export type UsageRange = 'day' | 'week' | 'month';

// one point of the stored history: a bucket of bucketMs; null where nothing was measured (WorldFoundry or the server off)
export interface UsageHistoryPoint {
  at: number;
  cpuAvg: number | null;
  cpuMax: number | null;
  memoryBytes: number | null;
  // most players online at once (servers only)
  players: number | null;
}

export interface HostHistoryPoint extends UsageHistoryPoint {
  // the disk of the data folder at the end of the bucket
  diskFreeBytes: number | null;
  diskTotalBytes: number | null;
}

export interface UsageHistoryResponse {
  range: UsageRange;
  bucketMs: number;
  from: number;
  to: number;
  host: HostHistoryPoint[];
  // in about how many days the disk of the data folder is full, from the growth of the last days whatever the range is;
  // null: not within 60 days, or too little data
  diskFullInDays: number | null;
  servers: Array<{ serverId: string; points: UsageHistoryPoint[] }>;
}

// GET /api/system/disk: the volume that holds the data folder, and what the backups of each server take on it
export interface DiskInfo {
  // null when the platform cannot tell
  totalBytes: number | null;
  freeBytes: number | null;
  // finished and failed backups per server, largest first; servers without backups are left out
  backups: Array<{ serverId: string; bytes: number; count: number }>;
}

// GET /api/system/storage: disk usage of every server folder and its backups, plus the volume of serversDir
export interface StorageResponse {
  measuredAt: number;
  // the volume of config.serversDir; null when the platform cannot tell
  disk: { totalBytes: number; freeBytes: number } | null;
  backupsOnSameDisk: boolean;
  // filesBytes is null when the folder could not be read; a missing folder counts as 0
  servers: Array<{ serverId: string; filesBytes: number | null; backupsBytes: number }>;
}

export interface ManagedJavaDto {
  major: number;
  version: string;
  release: string;
  image: 'jre' | 'jdk';
  sha256: string;
  installedAt: number;
  sizeBytes: number;
  javaPath: string;
  origin: string;
  originRef: MessageRef;
  // names of running or starting servers that use it; a runtime in use cannot be removed
  inUseBy: string[];
}

export interface JavaInstallState {
  major: number;
  phase: string | null;
  percent: number | null;
  message: string | null;
  messageRef: MessageRef | null;
}

export interface JavaInstallResponse {
  runtime: JavaRuntime;
  alreadyInstalled: boolean;
}

export interface AuthStatus {
  authRequired: boolean;
  authenticated: boolean;
  // what the login asks for: the access token of the config file (until a password is set) or the password chosen in the UI
  credential: 'none' | 'token' | 'password';
  // who is signed in: the owner (password or token) or a guest who may only start, stop and restart servers; null:
  // not signed in. Without a login (no token and no password) everyone is the owner.
  role: AuthRole | null;
  // the account name of a friend signed in with an account of their own; null for the owner and the shared guest password
  name: string | null;
  // the servers the signed-in account may see; null: all
  servers: string[] | null;
}

// a signed-in browser in the list of the owner
export interface SessionView {
  id: string;
  kind: 'owner' | 'guest' | 'member';
  role: AuthRole;
  // the account name of a friend; null for the owner and the shared guest password
  name: string | null;
  createdAt: number;
  lastSeenAt: number;
  userAgent: string | null;
  ip: string | null;
  // the browser that asks
  current: boolean;
}

// operator: an account of a friend that manages its servers but not WorldFoundry itself
export type AuthRole = 'owner' | 'operator' | 'guest';

// GET /api/auth/users: an account of a friend (never the password)
export interface AccountView {
  id: string;
  name: string;
  role: 'operator' | 'guest';
  // null: every server, also ones created later
  servers: string[] | null;
  createdAt: number;
  lastLoginAt: number | null;
}

// GET /api/auth/invites: an invitation that was not used yet. The link itself is shown only once, when it is made.
export interface InviteView {
  id: string;
  name: string;
  role: 'operator' | 'guest';
  servers: string[] | null;
  createdAt: number;
  expiresAt: number;
}

// POST /api/auth/invites: the token belongs behind <address>/invite#
export interface InviteCreated {
  invite: InviteView;
  token: string;
}

// POST /api/auth/invites/check: what the invited friend sees before choosing a password
export interface InvitePreview {
  name: string;
  role: 'operator' | 'guest';
  expiresAt: number;
}

// GET /api/system/tailscale: the connection for friends
export interface TailscaleState {
  // missing: no program found; stopped: its service does not answer; signed-out, needs-approval, off (tailscale down),
  // starting; running: connected
  status: 'missing' | 'stopped' | 'signed-out' | 'needs-approval' | 'off' | 'starting' | 'running';
  version: string | null;
  // name of this machine in the tailnet, without a dot at the end; null: not known (yet)
  dnsName: string | null;
  // how friends this machine was shared with open WorldFoundry: by name first, then by address. Empty while
  // Tailscale does not run or WorldFoundry does not listen there.
  urls: string[];
  // the user account that needs the right to change Tailscale (Linux); null: not needed here
  operatorUser: string | null;
  // the port of the web interface, for limiting what shared friends reach
  port: number;
  // installing Tailscale and connecting this machine, which only the owner can do in a terminal
  setup: {
    // the command for it (Linux, installed with install.sh); null: the owner follows the steps by hand
    command: string | null;
  };
  publicLink: {
    on: boolean;
    url: string | null;
    // what has to be set up before the link can be switched on
    missing: Array<'password' | 'two-step'>;
    // Tailscale asks the owner to allow Funnel on this page first; only in the answer to switching it on
    approvalUrl: string | null;
  };
}

// GET /api/activity: who did what and when
export interface ActivityEntry {
  id: number;
  at: number;
  // owner, guest (shared guest password), member (own account), discord (somebody using the Discord bot),
  // anonymous (failed sign-in), system
  actorKind: 'owner' | 'guest' | 'member' | 'discord' | 'anonymous' | 'system';
  actorName: string | null;
  action: string;
  serverId: string | null;
  detail: string | null;
}

export interface ActivityPage {
  entries: ActivityEntry[];
  // pass as before= for older entries; null: no more
  nextBefore: number | null;
}

// GET /api/guest/servers: what a guest sees of a server, without settings or secrets
export interface GuestServerView {
  id: string;
  name: string;
  game: string;
  gameName: string;
  port: number;
  installed: boolean;
  state: RuntimeStatus['state'];
  players: number;
  startedAt: number | null;
}

export interface ChangePasswordInput {
  currentPassword?: string;
  newPassword: string;
}

export interface NetworkAddress {
  address: string;
  interfaceName: string;
  url: string;
  // 10/8, 172.16/12 or 192.168/16
  private: boolean;
}

// Values chosen in the UI (null = not set, the config file decides)
export interface NetworkSettings {
  bindHost: string | null;
  port: number | null;
  // additional host names on top of ALLOWED_HOSTS
  allowedHosts: string[];
  publicAddress: string | null;
}

export interface NetworkValues {
  host: string;
  port: number;
  allowedHosts: string[];
}

export interface NetworkState {
  hostname: string;
  hostnameUrl: string;
  // physical adapters, the best candidate first
  lan: NetworkAddress[];
  // VPN and virtual adapters (WSL, Hyper-V, Docker, VirtualBox, Tailscale, ...)
  virtual: NetworkAddress[];
  // what the running process listens on right now
  active: NetworkValues & { urls: string[] };
  settings: NetworkSettings;
  // from the config file / environment
  defaults: NetworkValues;
  // what the next start will use
  pending: NetworkValues & { urls: string[] };
  publicUrl: string | null;
  restartRequired: boolean;
  // fallbacks that happened at the last start (address missing, port taken)
  warnings: string[];
  warningRefs: Array<MessageRef | null>;
  restart: { automatic: boolean; note: string; noteRef: MessageRef | null };
}

export interface NetworkInput {
  bindHost?: string | null;
  port?: number | null;
  allowedHosts?: string[];
  publicAddress?: string | null;
}

export interface RestartPlan {
  restarting: true;
  // the address(es) to open after the restart
  urls: string[];
  automatic: boolean;
  note: string;
  noteRef: MessageRef | null;
}

export interface LoaderInfo {
  id: Loader;
  name: string;
  supportsMods: boolean;
  requiresInstallerJava: boolean;
}

export interface McVersion {
  id: string;
  type: 'release' | 'snapshot';
}

export interface LoaderVersion {
  version: string;
  stable: boolean;
  recommended: boolean;
}

export interface PropertiesView {
  exists: boolean;
  properties: TypedProperties;
  // untyped keys, kept for compatibility; `entries` lists every key of the file
  extra: Record<string, string>;
  entries: PropertyEntry[];
}

// one definition of server.properties in file order; known is true when the key is in the catalog
export interface PropertyEntry {
  key: string;
  value: string;
  known: boolean;
}

export type PropertyType = 'boolean' | 'integer' | 'enum' | 'string';
export type PropertyCategory = 'world' | 'gameplay' | 'players' | 'network' | 'advanced';

// GET /api/properties/catalog returns { catalog: PropertyCatalogEntry[] }; values are always written as text
export interface PropertyCatalogEntry {
  key: string;
  type: PropertyType;
  category: PropertyCategory;
  default: string;
  min?: number;
  max?: number;
  options?: string[];
  suggestions?: string[];
  secret?: boolean;
}

// PUT /api/servers/:serverId/properties/entries; keys in `remove` are dropped from the file
export interface PropertiesEntriesPatch {
  set?: Record<string, string>;
  remove?: string[];
}

// Response of PUT /api/servers/:serverId/properties/entries: the new PropertiesView plus
// - restartRequired: the server is running, so changes only apply after a restart
// - levelNameChanged: the world folder the server uses is now a different one
// - liveOverwriteRisk: same condition as restartRequired (the server is starting, online or stopping). A running
//   server keeps some settings in memory and rewrites server.properties itself (for example on /whitelist on|off),
//   which can overwrite the edit just saved. The UI should warn about this.
export interface PropertiesEntriesResponse extends PropertiesView {
  restartRequired: boolean;
  levelNameChanged: boolean;
  liveOverwriteRisk: boolean;
}

export interface SearchHitDto {
  projectId: string;
  slug: string;
  title: string;
  description: string;
  author: string;
  categories: string[];
  downloads: number;
  follows: number;
  iconUrl: string | null;
  serverSide: string | null;
  installed: boolean;
  // set when installed: the mod's id and whether it is switched on
  modId: string | null;
  enabled: boolean;
}

export interface SearchResponse {
  hits: SearchHitDto[];
  totalHits: number;
  offset: number;
  limit: number;
}

export interface RemoveResult {
  removed: Mod;
  orphaned: Mod[];
}

export interface ToggleResult {
  mod: Mod;
  // every mod whose state changed, the requested one first
  changed: Mod[];
  // dependencies that were switched on together with the requested mod
  dependencies: Mod[];
  warnings: string[];
  // parallel to `warnings`; the dependency warning has the key MOD_DEPENDENCY_ENABLED
  warningRefs: MessageRef[];
}

export interface ModBackupEntry {
  fileName: string;
  sizeBytes: number;
  createdAt: number;
  modName: string | null;
  logId: number | null;
  // would be deleted by the cleanup (older than the newest N of its mod)
  removable: boolean;
}

export interface ModBackupList {
  backups: ModBackupEntry[];
  totalBytes: number;
  keep: number;
}

export interface BackupDto extends Omit<Backup, 'worlds' | 'noteRef' | 'errorRef' | 'checkState' | 'checkError' | 'checkErrorRef' | 'checkedAt'> {
  worlds: string[];
  // key and params for `note` and `error`; null for rows written before references existed (or text without a key)
  noteRef: MessageRef | null;
  errorRef: MessageRef | null;
  check: BackupCheck;
}

// Whether a backup was tried out, and how that went
export interface BackupCheck {
  // waiting for its turn, being checked right now, or neither
  progress: 'waiting' | 'running' | null;
  // The last result; null: not checked. broken: the archive is at fault. failed: the check could not be made (no space,
  // ended early); it never replaces an earlier ok or broken.
  state: BackupCheckState | null;
  at: Date | null;
  // why it is broken or could not be checked
  error: string | null;
  errorRef: MessageRef | null;
}

// GET and PUT /api/system/backup-check, for all servers
export interface BackupCheckSettings {
  // every scheduled backup is checked after it was made
  automatic: boolean;
}

// GET /api/system/backup-target: where copies of the backups go (a folder or an rclone remote) and how that goes
export interface BackupTargetView {
  target: { kind: 'directory' | 'rclone'; target: string; keepLast: number; database: boolean } | null;
  // reachable: null without a target
  status: BackupTargetStatus;
  // finished backups by the state of their copy
  copies: { pending: number; failed: number; copied: number };
  // the last copy since WorldFoundry started
  lastCopy: { at: number; error: string | null } | null;
  // version of the rclone program, null when it is not installed
  rclone: string | null;
  database: DatabaseBackupInfo;
}

export interface BackupTargetStatus {
  reachable: boolean | null;
  error: string | null;
}

// the daily copy of the WorldFoundry database
// one archive on the backup target
export interface RemoteArchive {
  name: string;
  createdAt: string;
  // from the file name; null for a kind this version does not know
  kind: BackupKind | null;
  sizeBytes: number;
  // the backup is also here, with its file
  local: boolean;
}

export interface RemoteServerCopies {
  // the folder on the target: the id of the server
  id: string;
  // null when nobody remembers the server
  name: string | null;
  game: string | null;
  // whether the server still exists here
  exists: boolean;
  archives: RemoteArchive[];
}

export interface RemoteDatabaseCopy {
  name: string;
  createdAt: string;
  sizeBytes: number;
  // where it lies locally; null when it only is on the target
  localFile: string | null;
}

export interface RemoteCopies {
  servers: RemoteServerCopies[];
  databases: RemoteDatabaseCopy[];
}

// Bringing one file back from the target. `serverId` is the server that gets it; null for a copy of the database.
export interface RemoteFetchJob {
  id: string;
  serverId: string | null;
  folder: string;
  name: string;
  status: 'running' | 'done' | 'failed';
  phase: 'download' | 'check';
  sizeBytes: number;
  // only known while a folder target is read
  doneBytes: number | null;
  backupId: string | null;
  // a copy of the database: where it was put
  localFile: string | null;
  error: string | null;
  errorRef: MessageRef | null;
}

export interface DatabaseBackupInfo {
  lastAt: number | null;
  lastError: string | null;
  // copied to the backup target too: null when there is none or it does not take database copies
  lastCopied: boolean | null;
  directory: string;
  files: Array<{ name: string; sizeBytes: number }>;
}

export interface BackupSchedule {
  // off; every intervalHours hours; at `times` (HH:MM in timeZone) every day or every `everyDays` days
  mode: 'off' | 'hours' | 'times';
  intervalHours: number | null;
  times: string[];
  everyDays: number;
  timeZone: string;
  // automatic backups to keep; older ones are deleted
  keepLast: number;
  includeConfig: boolean;
  // ISO time of the next automatic backup; null when the schedule is off
  nextRunAt: string | null;
}

// PATCH body of the schedule: every field is optional
export type BackupScheduleUpdate = Partial<Omit<BackupSchedule, 'nextRunAt'>>;

// How a backup works while the server runs: 'pause' stops automatic saving for the moment of the copy (Minecraft),
// 'save' sends the game's save command and copies once the save files are quiet, 'restart' stops the server for the
// backup and starts it again afterwards (games without a save command).
export type BackupWhileRunning = 'pause' | 'save' | 'restart';

export interface BackupListResponse {
  backups: BackupDto[];
  schedule: BackupSchedule;
  totalBytes: number;
  freeBytes: number | null;
  // a backup of this server is being written right now
  running: boolean;
  whileRunning: BackupWhileRunning;
}

export interface RestoreResponse {
  backup: BackupDto;
  safety: BackupDto | null;
  warnings: string[];
  warningRefs: Array<MessageRef | null>;
}

export interface WorldResetResponse {
  // the backup made first; null when none was asked for
  safety: BackupDto | null;
}

export interface ScanReport {
  scanned: number;
  added: number;
  renamed: number;
  // files whose state changed by a hand-made rename between .jar and .jar.disabled
  toggled: number;
  replaced: number;
  removed: number;
  identified: number;
  modrinthAvailable: boolean;
  warnings: string[];
  // parallel to `warnings`
  warningRefs: MessageRef[];
}

export interface UpdateCandidate {
  modId: string;
  projectId: string;
  name: string;
  currentVersionId: string;
  currentVersionNumber: string;
  newVersionId: string;
  newVersionNumber: string;
  versionType: VersionType;
  newFileName: string;
}

// How an installed mod fares on another Minecraft version (preview of a version change)
export type ModCompatibilityStatus = 'ok' | 'update' | 'missing' | 'dependent' | 'unknown';

export interface ModCompatibility {
  modId: string;
  name: string;
  fileName: string;
  // ok: the installed file supports the version; update: Modrinth has another version of the mod for it;
  // missing: Modrinth has none; dependent: it works itself but needs a mod that is missing; unknown: not from
  // Modrinth (CurseForge, own files), so it cannot be checked
  status: ModCompatibilityStatus;
  newVersionNumber: string | null;
  enabled: boolean;
  // dependent: the names of the missing mods it needs
  requires: string[];
}

// What a version change did to the mods: updated to a version for the new Minecraft version, or switched off
// because there is none (or because they need such a mod)
export interface ModVersionAdjustment {
  updated: string[];
  disabled: { name: string; reason: 'incompatible' | 'dependent'; requires: string[] }[];
}

// What changing a Minecraft server to another version means, before anything is changed
export interface VersionChangePreview {
  mcVersion: string;
  loader: string;
  loaderVersion: string | null;
  currentMcVersion: string;
  // the version that last saved the world, as level.dat records it; null when there is no world yet
  worldVersion: string | null;
  // newer: the world was saved by a newer version than the target (a downgrade, which Minecraft cannot load safely)
  worldOrder: 'older' | 'same' | 'newer' | 'unknown';
  mods: ModCompatibility[];
  // Modrinth could not be asked; the mod statuses are then all unknown
  modrinthAvailable: boolean;
}

export type VersionChangeMode = 'in-place' | 'copy';

// A running or finished copy of a whole server; `serverId` is the original
export interface CloneJob {
  serverId: string;
  cloneId: string;
  cloneName: string;
  status: 'running' | 'done' | 'failed';
  copiedBytes: number;
  totalBytes: number;
  warnings: string[];
  warningRefs: MessageRef[];
  error: string | null;
  errorRef: MessageRef | null;
}

// What a copy would take: everything, the share of the world in it, and the free space (null: unknown)
export interface ClonePreview {
  totalBytes: number;
  worldBytes: number;
  freeBytes: number | null;
}

// A running or finished version change of a server (the server that was changed or copied)
export interface VersionJob {
  serverId: string;
  mode: VersionChangeMode;
  status: 'running' | 'done' | 'failed';
  phase: 'backup' | 'copy' | 'mods' | 'install';
  result: VersionChangeResult | null;
  error: string | null;
  errorRef: MessageRef | null;
}

export interface VersionChangeResult {
  mode: VersionChangeMode;
  // the server that is being installed with the new version: the same one, or the new copy
  serverId: string;
  safetyBackupId: string | null;
  mods: ModVersionAdjustment;
  // files the copy could not take over
  warnings: string[];
  warningRefs: MessageRef[];
}

export interface UpdateResult {
  modId: string;
  name: string;
  status: UpdateStatus;
  error?: string;
  // key and params for `error` (set together with it)
  errorRef?: MessageRef;
}

export interface InstallResult {
  installed: Mod[];
  // switched-off mods that were needed and are active again
  reenabled: Mod[];
  warnings: string[];
  // parallel to `warnings`
  warningRefs: MessageRef[];
}

// ---- WebSocket messages ---------------------------------------------------------------------

export type ConsoleServerMessage =
  | { type: 'status'; status: RuntimeStatus }
  | { type: 'history'; lines: ConsoleLine[] }
  | { type: 'line'; line: ConsoleLine }
  | { type: 'ack'; id?: string }
  | { type: 'error'; code: string; message: string; id?: string }
  | { type: 'pong' };

export interface ConsoleClientCommand {
  type: 'command';
  command: string;
  id?: string;
}

export type EventsServerMessage =
  | { type: 'snapshot'; serverTime: number; servers: Array<{ serverId: string; status: RuntimeStatus }> }
  | AppEvent
  | { type: 'error'; code: string; message: string }
  | { type: 'pong' };


// ---- player lists (whitelist, operators, bans) ----

export type PlayerListKey = 'whitelist' | 'ops' | 'bannedPlayers' | 'bannedIps';

export interface WhitelistEntry {
  uuid: string;
  name: string;
}

export interface OpEntry {
  uuid: string;
  name: string;
  level: number;
  bypassesPlayerLimit: boolean;
}

// created: "yyyy-MM-dd HH:mm:ss Z"; expires: the same format or "forever"
export interface BanEntry {
  uuid: string;
  name: string;
  created: string;
  source: string;
  expires: string;
  reason: string;
}

export interface IpBanEntry {
  ip: string;
  created: string;
  source: string;
  expires: string;
  reason: string;
}

// Error details (AppError.details) of the player endpoints, for translating the messages:
// PLAYER_NOT_FOUND and PLAYER_NOT_LISTED: { name } (for IP bans: { name: <ip> }); OP_LEVEL_LIVE: { level } (the server's level)
// POST /api/servers/:serverId/players/whitelist-enabled { enabled: boolean } -> PlayersView
export interface PlayersView {
  // false for Minecraft versions before 1.7.6 (no JSON lists); the lists are then empty and cannot be changed
  supported: boolean;
  // live: the server is online and changes go through console commands; file: the files are edited directly
  mode: 'live' | 'file';
  // the server is starting or stopping: the lists can be read but not changed
  busy: boolean;
  online: string[];
  // white-list in server.properties
  whitelistEnabled: boolean;
  onlineMode: boolean;
  // op-permission-level in server.properties (0 to 4, vanilla default 4): the level `/op` assigns. A running server
  // uses the value it was started with, so after an edit of the file this can differ until the next restart.
  opPermissionLevel: number;
  whitelist: WhitelistEntry[];
  ops: OpEntry[];
  bannedPlayers: BanEntry[];
  bannedIps: IpBanEntry[];
  // lists whose file is damaged (shown as empty, never overwritten)
  corrupt: PlayerListKey[];
  // live change sent, but the file did not show it within the wait time (the server may still be working on it)
  pending: boolean;
  notice: string | null;
  // key (PLAYERS_PENDING) for `notice`
  noticeRef: MessageRef | null;
}

// ---- notifications (System > Notifications) ----

export type NotificationEvent =
  | 'crash'
  | 'crashGaveUp'
  | 'backupFailed'
  | 'backupCopyFailed'
  | 'backupBroken'
  | 'diskLow'
  | 'loginBlocked'
  | 'update'
  | 'modUpdates'
  | 'serverStarted'
  | 'serverStopped'
  | 'playerJoined'
  | 'playerLeft';

// discord: a Discord webhook; ntfy: a ntfy topic address (plain text); json: any address that takes a JSON POST
export type NotificationFormat = 'discord' | 'ntfy' | 'json';

export interface NotificationLastResult {
  at: number;
  ok: boolean;
  // short reason without the webhook address; null on success
  error: string | null;
}

export interface NotificationTargetView {
  id: string;
  name: string;
  format: NotificationFormat;
  // host and masked hint of the stored webhook address; the full URL is never returned
  urlHost: string;
  urlHint: string;
  enabled: boolean;
  events: Record<NotificationEvent, boolean>;
  // server ids this target watches; null: all servers (an empty list watches no server)
  servers: string[] | null;
  // last delivery attempt since WorldFoundry started; null: none yet
  lastResult: NotificationLastResult | null;
}

export interface NotificationTargetInput {
  name: string;
  format?: NotificationFormat;
  url: string;
  enabled?: boolean;
  events?: Partial<Record<NotificationEvent, boolean>>;
  servers?: string[] | null;
}

export interface NotificationTargetUpdate {
  name?: string;
  format?: NotificationFormat;
  // omit to keep the stored address
  url?: string;
  enabled?: boolean;
  events?: Partial<Record<NotificationEvent, boolean>>;
  servers?: string[] | null;
}

// ---- Discord bot (System > Integrations) ----

// view: only see the state; start: also start; manage: also stop and restart
export type DiscordAccess = 'view' | 'start' | 'manage';

export interface DiscordPerson {
  // numeric Discord user id, as a string (it does not fit into a JavaScript number)
  userId: string;
  // the owner's own name for this person, shown in the activity log
  name: string;
  access: DiscordAccess;
  // ids of the servers this person sees; servers that no longer exist are left out
  servers: string[];
}

// token: Discord refuses the token; application: the application id belongs to another bot; endpoint: the application
// has an interactions endpoint URL, so Discord sends nothing to the bot; intents: refused intents; guild: the bot is
// not on the Discord server; gateway: any other refusal of the connection; secret: the stored token cannot be decrypted
export type DiscordProblem = 'token' | 'application' | 'endpoint' | 'intents' | 'guild' | 'unreachable' | 'rateLimited' | 'gateway' | 'secret';

export interface DiscordBotState {
  phase: 'off' | 'connecting' | 'connected' | 'error';
  botName: string | null;
  problem: DiscordProblem | null;
  // when the next attempt starts; null: no attempt planned (connected, off, or a problem the owner has to solve)
  retryAt: number | null;
}

export interface DiscordBotView {
  // the token itself is never returned, only its last four characters
  tokenSet: boolean;
  tokenHint: string | null;
  applicationId: string | null;
  guildId: string | null;
  enabled: boolean;
  announceStarts: boolean;
  people: DiscordPerson[];
  // address that adds the bot to a Discord server; null without an application id
  inviteUrl: string | null;
  state: DiscordBotState;
}

export interface DiscordBotUpdate {
  // omit to keep the stored token
  token?: string;
  applicationId?: string;
  guildId?: string;
  enabled?: boolean;
  announceStarts?: boolean;
  // replaces the whole list
  people?: DiscordPerson[];
}

export interface DiscordTestResult {
  ok: boolean;
  botName: string | null;
  problem: DiscordProblem | null;
}

// Satisfactory: what the running game says about its passwords; null: not known (the server is not online, or no password)
export interface SatisfactoryAccess {
  online: boolean;
  // has an admin password
  claimed: boolean | null;
  hasPassword: boolean | null;
  // whether the stored player password is the one that is set
  passwordKnown: boolean | null;
}

export interface SatisfactoryClaimResult {
  access: SatisfactoryAccess;
  // the server is claimed, but the player password could not be set
  passwordError: ErrorBody['error'] | null;
}

// CurseForge (Minecraft): the API key is write-only, the interface only learns whether one is set
export interface CurseForgeStatus {
  configured: boolean;
}

export interface CurseForgeHit {
  id: number;
  name: string;
  summary: string;
  author: string | null;
  downloads: number;
  iconUrl: string | null;
  websiteUrl: string | null;
  // false: only the CurseForge website and app may download it
  downloadable: boolean;
  installed: boolean;
}

export interface CurseForgeSearch {
  hits: CurseForgeHit[];
  total: number;
  offset: number;
  limit: number;
}
