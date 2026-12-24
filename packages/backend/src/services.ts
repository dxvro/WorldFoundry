import { CgroupLimiter, NoLimiter, type ResourceLimiter } from './process/limits.js';
import path from 'node:path';
import { AutostartService } from './autostart/service.js';
import { BackupScheduler } from './backups/scheduler.js';
import { IdleStopService } from './restarts/idle-stop.js';
import { RestartScheduler } from './restarts/schedule.js';
import { BackupService } from './backups/service.js';
import type { SaveTimings } from './backups/save.js';
import { DEFAULT_IMPORT_MAX_MB, type AppConfig } from './config/env.js';
import type { Db } from './db/client.js';
import { GuestPasswordStore, PasswordStore, SessionStore } from './auth/store.js';
import { TotpStore } from './auth/totp.js';
import { SecretBox } from './settings/secrets.js';
import { EventBus } from './events/bus.js';
import { AppError } from './http/errors.js';
import { Auth } from './http/auth.js';
import type { LoginLimiter } from './http/login-limiter.js';
import type { ScryptCost } from './auth/password.js';
import { LoaderCatalog } from './installer/catalog.js';
import { CloneService } from './servers/clone.js';
import { VersionChangeService } from './servers/version-change.js';
import { ModUpdateWatch } from './mods/update-watch.js';
import { createInstallerRunner, type InstallerRunner } from './installer/runner.js';
import { InstallService } from './installer/service.js';
import { GameAdapters } from './games/adapters.js';
import { ConfigFilesService } from './games/config-files.js';
import { ModConfigsService } from './games/mod-configs.js';
import { LogFilesService } from './logs/service.js';
import { GamePlayersService } from './games/players.js';
import { SteamWorkshopClient, ZomboidWorkshopService, type WorkshopApi } from './games/zomboid/workshop.js';
import { CurseForgeClient, type CurseForgeApi } from './curseforge/client.js';
import { CurseForgeService } from './curseforge/service.js';
import { MinecraftAdapter } from './games/minecraft/adapter.js';
import { ZomboidAdapter } from './games/zomboid/adapter.js';
import { SatisfactoryAdapter } from './games/satisfactory/adapter.js';
import { ArkAdapter, type Rcon } from './games/ark/adapter.js';
import { ArkModsService } from './games/ark/mods.js';
import { SatisfactoryAccessService } from './games/satisfactory/access.js';
import { FicsitClient, FicsitService, type FicsitApi } from './games/satisfactory/ficsit.js';
import { VRisingAdapter } from './games/vrising/adapter.js';
import { AstroneerAdapter } from './games/astroneer/adapter.js';
import { InviteStore } from './auth/invites.js';
import { findTailscaleHelper, type TailscaleHelper } from './network/tailscale-helper.js';
import { TailscaleService, realTailscale, tailscaleCandidates, type TailscaleRunner } from './network/tailscale.js';
import { UsageMonitor, defaultSources } from './system/usage.js';
import { UsageHistory } from './system/usage-history.js';
import { StorageUsage, type StorageUsageOptions } from './system/storage.js';
import { ThunderstoreClient, ThunderstoreService, type ThunderstoreApi } from './games/thunderstore.js';
import { TerrariaModsService } from './games/terraria/mods.js';
import { SteamCmd } from './steam/steamcmd.js';
import { SteamWorkshopPages, type WorkshopPagesApi } from './steam/workshop-page.js';
import { JavaDetector, type JavaProbe } from './java/detect.js';
import { ManagedRuntimes } from './java/managed.js';
import { JavaService } from './java/service.js';
import { freeBytes, type FreeSpaceReader } from './lib/disk.js';
import type { Interfaces } from './lib/network.js';
import { KeyedLock } from './lib/keyed-lock.js';
import { Leftovers } from './lib/leftovers.js';
import { silentLogger, type Logger } from './lib/logger.js';
import { readVersion } from './lib/version.js';
import { msg } from './messages.js';
import type { DownloaderOptions } from './mods/downloader.js';
import { ModService } from './mods/service.js';
import type { ServerRuntimeGuard } from './mods/runtime-guard.js';
import type { ModrinthApi } from './modrinth/types.js';
import { NetworkService } from './network/service.js';
import { NotifyService } from './notify/service.js';
import { DiscordBotService, type DiscordBotOptions } from './discord/service.js';
import { ModpackService } from './modpacks/service.js';
import { ModpackUpdateService } from './modpacks/update.js';
import { defaultDownloaderOptions } from './mods/downloader.js';
import type { NetworkDefaults } from './network/settings.js';
import { RestartService } from './system/restart.js';
import { ProcessManager } from './process/manager.js';
import type { SampleReader } from './process/metrics.js';
import { probePort as realProbePort, type PortProbe } from './process/ports.js';
import { SandboxService, type SandboxOptions } from './process/sandbox.js';
import { realSpawner, type ProcessSpawner } from './process/spawner.js';
import { PlayersService, type PlayersOverrides } from './players/service.js';
import { PropertiesService } from './properties/service.js';
import { ServerService } from './servers/service.js';
import { installRootOf } from './update/environment.js';
import { UpdateService, type UpdateServiceOptions } from './update/service.js';
import { backups as backupsTable, servers as serversTable } from './db/schema.js';
import { eq } from 'drizzle-orm';
import { ExportService } from './worldio/export-service.js';
import { ImportService } from './worldio/import-service.js';
import { GameWorldService } from './worldio/game-world.js';
import { WorldResetService } from './worldio/reset-service.js';
import { CustomModsService } from './games/custom-mods.js';
import { AsaAdapter } from './games/asa/adapter.js';
import { ValheimAdapter } from './games/valheim/adapter.js';
import { ActivityLog } from './activity/log.js';
import { SettingsStore } from './settings/store.js';
import { RemoteCopiesService } from './backups/copies.js';
import { OffsiteService, type OffsiteOptions } from './backups/offsite.js';
import { UserStore } from './auth/users.js';
import { SevenDaysAdapter, type Telnet } from './games/sevendays/adapter.js';
import { PalworldAdapter, type PalRest } from './games/palworld/adapter.js';
import { TerrariaAdapter, type TerrariaAdapterOptions } from './games/terraria/adapter.js';

export interface ServiceOptions {
  db: Db;
  config: AppConfig;
  modrinth: ModrinthApi;
  // tests pass a fake; the real client talks to api.curseforge.com with the user's own key
  curseforgeApi?: CurseForgeApi;
  // tests pass a SteamCMD that runs a fake program, and a UDP check that needs no free port
  steamCmd?: SteamCmd;
  // stand-ins for the channels of the newer games (tests)
  valheimPlayers?: (queryPort: number) => Promise<number | null>;
  vrisingPlayers?: (queryPort: number) => Promise<number | null>;
  telnet?: Telnet;
  palRest?: PalRest;
  udpProbe?: (port: number) => Promise<boolean>;
  workshopApi?: WorkshopApi;
  workshopPages?: WorkshopPagesApi;
  satisfactoryHealth?: (port: number) => Promise<boolean>;
  satisfactoryPlayers?: (port: number) => Promise<number | null>;
  rcon?: Rcon;
  ficsitApi?: FicsitApi;
  // tests pass a fake Thunderstore and the fetch its downloads come from
  thunderstoreApi?: ThunderstoreApi;
  thunderstoreFetch?: typeof fetch;
  // downloads of ficsit.app files in tests
  ficsitFetch?: typeof fetch;
  // the webhook calls of the notifications (tests)
  notifyFetch?: typeof fetch;
  // a fake Discord for the bot (tests)
  discord?: Pick<DiscordBotOptions, 'fetch' | 'connect' | 'timings' | 'now' | 'random'>;
  // the processor and the ICU folders tModLoader is checked against (tests)
  terrariaHost?: Pick<TerrariaAdapterOptions, 'arch' | 'icuDirs'>;
  readinessIntervalMs?: number;
  logger?: Logger;
  // tests: replaces the process manager as the "is the server running" guard of the mod and config services
  runtimeGuard?: ServerRuntimeGuard;
  downloader?: DownloaderOptions;
  catalog?: LoaderCatalog;
  fetch?: typeof fetch;
  // replaces the default Java service (which detects installed runtimes and installs Eclipse Temurin on demand)
  java?: JavaService;
  javaProbe?: JavaProbe;
  // tests: replaces the standard JDK install directories the default detector scans (production keeps the per-platform defaults)
  javaStandardRoots?: string[];
  freeSpace?: FreeSpaceReader;
  saveTimings?: SaveTimings;
  spawner?: ProcessSpawner;
  installerRunner?: InstallerRunner;
  portProbe?: PortProbe;
  readSamples?: SampleReader;
  limiter?: ResourceLimiter;
  // replaces the check whether servers can be isolated here
  sandbox?: Pick<SandboxOptions, 'probe' | 'platform' | 'now'>;
  platform?: NodeJS.Platform;
  // tests: replaces the Mojang lookup (fetch), the wait for a live change and the clock of the player lists
  players?: PlayersOverrides;
  // tests: replaces parts of the self-update service (keys, API address, timings, install mode)
  update?: Partial<Omit<UpdateServiceOptions, 'db' | 'config' | 'bus' | 'manager' | 'logger'>>;
  // network settings: the config-file values (defaults) and replacements for tests
  network?: { defaults?: NetworkDefaults; interfaces?: () => Interfaces; hostname?: () => string };
  // tests: a fake tailscale program and helper
  tailscale?: { run?: TailscaleRunner; helper?: TailscaleHelper | null; username?: () => string };
  // ends the process for a deliberate restart (absent for embedders and tests: no restart from the UI)
  restart?: { exit?: (code: number) => void; delayMs?: number };
  authOptions?: { cost?: ScryptCost; refreshMs?: number; now?: () => number; limiter?: LoginLimiter };
  // tests: a fake backup target, rclone or secret box
  offsite?: Pick<OffsiteOptions, 'driverFor' | 'runRclone' | 'now' | 'secrets'>;
  // tests: clock for the idle-stop service
  idleNow?: () => number;
  storage?: Pick<StorageUsageOptions, 'cacheMs' | 'now' | 'reader'>;
  totalMemoryMb?: () => number;
  timings?: {
    startWarningMs?: number;
    closeGraceMs?: number;
    metricsIntervalMs?: number;
    // how often the usage page samples the machine
    usageIntervalMs?: number;
    installerTimeoutMs?: number;
    // waits before the restarts after a crash; their count is the limit
    crashRestartDelaysMs?: number[];
    loginFailureDelayMs?: number;
    // 0 switches the periodic backup check off (tests call it directly)
    backupCheckMs?: number;
    // how often a waiting check of a backup looks whether the backups being made are done
    backupVerifyPollMs?: number;
    // how often the daily copy of the database is looked at; 0: never, also no copies queued at start (tests)
    offsiteCheckMs?: number;
    // how often planned restarts are checked; 0: never (tests call tick())
    restartCheckMs?: number;
    // how often empty servers are checked for auto-stop; 0: never (tests call tick())
    idleCheckMs?: number;
    // how long a console player-count query waits for an answer before giving up
    countQueryTimeoutMs?: number;
    // how often Tailscale is looked at; 0: never (tests call check())
    tailscaleCheckMs?: number;
    leftoverRetryMs?: number;
    // time between two automatic searches for mod updates; 0: never (tests call checkAll())
    modUpdateCheckMs?: number;
    // WebSocket heartbeat interval (tests use a shorter interval to check session expiry)
    wsHeartbeatMs?: number;
  };
}

export interface Services {
  lock: KeyedLock;
  leftovers: Leftovers;
  bus: EventBus;
  secrets: SecretBox;
  catalog: LoaderCatalog;
  games: GameAdapters;
  curseforge: CurseForgeService;
  configFiles: ConfigFilesService;
  modConfigs: ModConfigsService;
  logFiles: LogFilesService;
  workshop: ZomboidWorkshopService;
  ficsit: FicsitService;
  satisfactoryAccess: SatisfactoryAccessService;
  thunderstore: ThunderstoreService;
  usage: UsageMonitor;
  usageHistory: UsageHistory;
  storage: StorageUsage;
  notify: NotifyService;
  discord: DiscordBotService;
  gamePlayers: GamePlayersService;
  arkMods: ArkModsService;
  terrariaMods: TerrariaModsService;
  java: JavaService;
  manager: ProcessManager;
  sandbox: SandboxService;
  install: InstallService;
  servers: ServerService;
  versions: VersionChangeService;
  clones: CloneService;
  modWatch: ModUpdateWatch;
  properties: PropertiesService;
  players: PlayersService;
  mods: ModService;
  modpacks: ModpackService;
  modpackUpdates: ModpackUpdateService;
  backups: BackupService;
  // copies of the backups on a NAS folder or an rclone remote, and the daily copy of the database
  offsite: OffsiteService;
  remoteCopies: RemoteCopiesService;
  backupScheduler: BackupScheduler;
  restartScheduler: RestartScheduler;
  idleStop: IdleStopService;
  autostart: AutostartService;
  update: UpdateService;
  network: NetworkService;
  tailscale: TailscaleService;
  restart: RestartService;
  auth: Auth;
  // accounts of friends and the log of who did what
  users: UserStore;
  invites: InviteStore;
  activity: ActivityLog;
  // world export and import
  exports: ExportService;
  imports: ImportService;
  gameWorlds: GameWorldService;
  worldResets: WorldResetService;
  customMods: CustomModsService;
}

export function createServices(options: ServiceOptions): Services {
  const { db, config } = options;
  const logger = options.logger ?? silentLogger;
  const timings = options.timings ?? {};
  const lock = new KeyedLock();
  const leftovers = new Leftovers(logger, options.timings?.leftoverRetryMs);
  const bus = new EventBus();
  const userAgent = config.modrinthUserAgent ?? `WorldFoundry/${readVersion()}`;
  const catalog = options.catalog ?? new LoaderCatalog({ fetch: options.fetch ?? fetch, userAgent });
  const managed = new ManagedRuntimes({
    dir: path.join(config.dataDir, 'runtimes'),
    fetch: options.fetch ?? fetch,
    userAgent,
    lock,
    logger,
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.javaProbe === undefined ? {} : { probe: options.javaProbe }),
    ...(options.freeSpace === undefined ? {} : { freeSpace: options.freeSpace }),
  });
  const javaDetector = new JavaDetector({
    managed: { list: () => managed.sources() },
    ...(options.javaProbe === undefined ? {} : { probe: options.javaProbe }),
    ...(options.javaStandardRoots === undefined ? {} : { standardRoots: options.javaStandardRoots }),
  });
  const java = options.java ?? new JavaService(javaDetector, managed, config.javaAutoInstall);
  java.onInstallEvent((event) => bus.emit(event));
  const spawner = options.spawner ?? realSpawner;
  const runner = options.installerRunner ?? createInstallerRunner(spawner);

  const modpacks = new ModpackService({ db, modrinth: options.modrinth, downloader: options.downloader ?? defaultDownloaderOptions(), logger });
  const minecraft = new MinecraftAdapter({
    modpacks,
    catalog,
    java,
    runner,
    logger,
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(timings.installerTimeoutMs === undefined ? {} : { installerTimeoutMs: timings.installerTimeoutMs }),
    savePort: async (serverId, port) => {
      await db.transaction((tx) => tx.update(serversTable).set({ port, updatedAt: new Date() }).where(eq(serversTable.id, serverId)));
    },
  });
  const steam =
    options.steamCmd ??
    new SteamCmd({
      dir: path.join(config.dataDir, 'steamcmd'),
      runner,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.platform === undefined ? {} : { platform: options.platform }),
      ...(config.steamcmdPath === undefined ? {} : { configuredPath: config.steamcmdPath }),
    });
  const zomboid = new ZomboidAdapter({
    steam,
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.udpProbe === undefined ? {} : { probeUdp: options.udpProbe }),
  });
  const satisfactory = new SatisfactoryAdapter({
    steam,
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.satisfactoryHealth === undefined ? {} : { health: options.satisfactoryHealth }),
    ...(options.satisfactoryPlayers === undefined ? {} : { playerCount: options.satisfactoryPlayers }),
  });
  const ark = new ArkAdapter({
    steam,
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.rcon === undefined ? {} : { rcon: options.rcon }),
  });
  const plat = options.platform === undefined ? {} : { platform: options.platform };
  const asa = new AsaAdapter({
    steam,
    protonRoot: path.join(config.dataDir, 'runtimes', 'proton'),
    ...plat,
    ...(options.rcon === undefined ? {} : { rcon: options.rcon }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const valheim = new ValheimAdapter({ steam, ...plat, ...(options.valheimPlayers === undefined ? {} : { playerCount: options.valheimPlayers }) });
  const sevendays = new SevenDaysAdapter({ steam, ...plat, ...(options.telnet === undefined ? {} : { telnet: options.telnet }) });
  const palworld = new PalworldAdapter({ steam, ...plat, ...(options.palRest === undefined ? {} : { rest: options.palRest }) });
  const terraria = new TerrariaAdapter({ tmpDir: path.join(config.dataDir, 'tmp', 'terraria'), ...plat, ...options.terrariaHost, ...(options.fetch === undefined ? {} : { fetch: options.fetch }) });
  const vrising = new VRisingAdapter({
    steam,
    protonRoot: path.join(config.dataDir, 'runtimes', 'proton'),
    ...plat,
    ...(options.rcon === undefined ? {} : { rcon: options.rcon }),
    ...(options.vrisingPlayers === undefined ? {} : { playerCount: options.vrisingPlayers }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const astroneer = new AstroneerAdapter({
    steam,
    protonRoot: path.join(config.dataDir, 'runtimes', 'proton'),
    ...plat,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const games = new GameAdapters([minecraft, zomboid, satisfactory, ark, asa, valheim, sevendays, palworld, terraria, vrising, astroneer]);

  // the hook is wired after the mod service exists; the manager only calls it once a server has started
  const hooks: { modService?: ModService } = {};
  const backupsDir = config.backupsDir ?? path.join(config.dataDir, 'backups');
  const sandbox = new SandboxService({
    settings: new SettingsStore(db),
    forbidden: [config.dataDir, config.serversDir, backupsDir, '/etc/worldfoundry', ...(config.configFile === undefined ? [] : [config.configFile])],
    steamDir: steam.directory,
    protonRoot: path.join(config.dataDir, 'runtimes', 'proton'),
    ...options.sandbox,
  });
  const manager = new ProcessManager({
    db,
    serversDir: config.serversDir,
    lock,
    spawner,
    games,
    bus,
    logger,
    stopTimeoutMs: config.stopTimeoutMs,
    sandbox,
    limiter: options.limiter ?? (config.resourceLimits ? new CgroupLimiter() : new NoLimiter()),
    ...(options.readinessIntervalMs === undefined ? {} : { readinessIntervalMs: options.readinessIntervalMs }),
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.portProbe === undefined ? {} : { probePort: options.portProbe }),
    ...(options.readSamples === undefined ? {} : { readSamples: options.readSamples }),
    ...(timings.startWarningMs === undefined ? {} : { startWarningMs: timings.startWarningMs }),
    ...(timings.closeGraceMs === undefined ? {} : { closeGraceMs: timings.closeGraceMs }),
    ...(timings.countQueryTimeoutMs === undefined ? {} : { countQueryTimeoutMs: timings.countQueryTimeoutMs }),
    ...(timings.metricsIntervalMs === undefined ? {} : { metricsIntervalMs: timings.metricsIntervalMs }),
    ...(timings.crashRestartDelaysMs === undefined ? {} : { crashRestartDelaysMs: timings.crashRestartDelaysMs }),
    onStarted: (server) => {
      if (server.loader === 'vanilla' || hooks.modService === undefined) return;
      hooks.modService
        .checkUpdates(server.id)
        .then(({ updates }) =>
          bus.emit({
            type: 'mods.updates',
            serverId: server.id,
            ok: true,
            count: updates.length,
            projects: updates.map((update) => update.name),
            error: null,
            errorRef: null,
          }),
        )
        .catch((error: unknown) => {
          logger.error({ err: error, serverId: server.id }, 'Update check after the server start failed');
          bus.emit({
            type: 'mods.updates',
            serverId: server.id,
            ok: false,
            count: 0,
            projects: [],
            error: msg('MODS_UPDATE_CHECK_FAILED').text,
            errorRef: msg('MODS_UPDATE_CHECK_FAILED').ref,
          });
        });
    },
  });

  const guard = options.runtimeGuard ?? manager;
  const mods = new ModService({
    db,
    modrinth: options.modrinth,
    guard,
    serversDir: config.serversDir,
    lock,
    logger,
    backupKeep: config.modBackupKeep,
    // read at use: the CurseForge service is created further down
    curseforgeAccess: async () => {
      const apiKey = await curseforge.optionalKey();
      return apiKey === null ? null : { api: curseforge.api, apiKey };
    },
    ...(options.downloader === undefined ? {} : { downloader: options.downloader }),
  });
  hooks.modService = mods;
  const modWatch = new ModUpdateWatch({
    db,
    bus,
    mods,
    logger,
    intervalMs: timings.modUpdateCheckMs ?? config.modUpdateCheckHours * 60 * 60 * 1000,
  });
  // secrets in the database (CurseForge key, webhook address, key of two-step login, game passwords in database copies) are encrypted with a key file
  const secrets = SecretBox.inDataDir(config.dataDir);
  const curseforge = new CurseForgeService(db, options.curseforgeApi ?? new CurseForgeClient({ userAgent, ...(options.fetch === undefined ? {} : { fetch: options.fetch }) }), secrets);

  const otherTask = (id: string): AppError | null => {
    if (backups.isBusy(id)) return new AppError(409, 'BACKUP_IN_PROGRESS', 'A backup is currently running for this server.');
    if (clones.isBusy(id) || imports.isBusy(id) || gameWorlds.isBusy(id) || versions.isBusy(id) || modpackUpdates.isBusy(id)) return serverBusy();
    return null;
  };
  const serverBusy = (): AppError => new AppError(409, 'SERVER_BUSY', 'Another task is changing this server right now. Please try again when it has ended.');
  const install = new InstallService({
    db,
    serversDir: config.serversDir,
    lock,
    bus,
    games,
    guard: manager,
    safetyBackup: (serverId, note) => backups.safetyBackupLocked(serverId, note, true),
    busy: otherTask,
    logger,
  });
  const offsite = new OffsiteService({
    db,
    settings: new SettingsStore(db),
    backupsDir,
    bus,
    logger,
    secrets,
    ...(config.rclonePath === undefined ? {} : { rclonePath: config.rclonePath }),
    ...(timings.offsiteCheckMs === undefined ? {} : { checkMs: timings.offsiteCheckMs }),
    ...options.offsite,
  });
  const backups = new BackupService({
    db,
    serversDir: config.serversDir,
    backupsDir,
    checksDir: path.join(config.dataDir, 'tmp', 'backup-checks'),
    onArchived: (row) => offsite.archived(row),
    onBroken: (row, reason) => activity.record({ actorKind: 'system', action: 'backup.broken', serverId: row.serverId, detail: { name: row.fileName, reason } }),
    lock,
    leftovers,
    bus,
    manager,
    logger,
    layoutOf: (server, dir) => games.forServer(server).backupLayout(server, dir),
    ...(options.freeSpace === undefined ? {} : { freeSpace: options.freeSpace }),
    ...(options.saveTimings === undefined ? {} : { saveTimings: options.saveTimings }),
    ...(timings.backupVerifyPollMs === undefined ? {} : { checkPollMs: timings.backupVerifyPollMs }),
  });
  // for everything below that needs room on the disk: a running check of a backup gives its space back first
  const freeSpace: FreeSpaceReader = async (dir) => {
    await backups.makeWay();
    return (options.freeSpace ?? freeBytes)(dir);
  };
  const remoteCopies = new RemoteCopiesService({ db, offsite, backups, backupsDir, logger, freeSpace });
  const backupScheduler = new BackupScheduler(backups, timings.backupCheckMs, logger);
  const restartScheduler = new RestartScheduler({ db, manager, logger, ...(timings.restartCheckMs === undefined ? {} : { checkMs: timings.restartCheckMs }) });
  const autostart = new AutostartService({ db, manager, logger });
  const servers = new ServerService({
    db,
    serversDir: config.serversDir,
    lock,
    leftovers,
    bus,
    catalog,
    java,
    install,
    manager,
    backups,
    games,
    modpacks,
    modUpdates: (id) => modWatch.summary(id),
    ...(options.totalMemoryMb === undefined ? {} : { totalMemoryMb: options.totalMemoryMb }),
  });
  const tmpDir = path.join(config.dataDir, 'tmp');
  // mutual exclusion hook: version change and modpack update never run at once on one server
  const busyHooks: { modpackUpdates?: ModpackUpdateService } = {};
  const versions = new VersionChangeService({
    db,
    serversDir: config.serversDir,
    lock,
    bus,
    catalog,
    install,
    manager,
    backups,
    mods,
    servers,
    logger,
    isModpackUpdateBusy: (id) => busyHooks.modpackUpdates?.isBusy(id) ?? false,
    freeSpace,
  });
  const modpackUpdates = new ModpackUpdateService({
    db,
    serversDir: config.serversDir,
    tmpDir: path.join(tmpDir, 'modpack'),
    lock,
    bus,
    catalog,
    install,
    manager,
    backups,
    modpacks,
    modrinth: options.modrinth,
    downloader: options.downloader ?? defaultDownloaderOptions(),
    isVersionChangeBusy: (id) => versions.isBusy(id),
    logger,
  });
  busyHooks.modpackUpdates = modpackUpdates;
  const properties = new PropertiesService({ db, serversDir: config.serversDir, lock, guard: manager });
  const players = new PlayersService({
    db,
    serversDir: config.serversDir,
    lock,
    runtime: manager,
    userAgent,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...options.players,
  });
  const users = new UserStore(db, options.authOptions?.cost);
  const invites = new InviteStore(db, options.authOptions?.cost);
  const activity = new ActivityLog(db, logger);
  const auth = new Auth({
    token: config.authToken,
    users,
    store: new PasswordStore(db),
    sessions: new SessionStore(db),
    guestStore: new GuestPasswordStore(db),
    totp: new TotpStore(db, secrets),
    ...options.authOptions,
    ...(timings.loginFailureDelayMs === undefined ? {} : { failureDelayMs: timings.loginFailureDelayMs }),
  });
  const exportsService = new ExportService({
    db,
    serversDir: config.serversDir,
    tmpDir: path.join(tmpDir, 'exports'),
    lock,
    leftovers,
    manager,
    backups,
    version: readVersion(),
    logger,
    layoutOf: (server, dir) => games.forServer(server).backupLayout(server, dir),
    freeSpace,
    ...(options.saveTimings === undefined ? {} : { saveTimings: options.saveTimings }),
  });
  const gameWorlds = new GameWorldService({
    db,
    serversDir: config.serversDir,
    tmpDir: path.join(tmpDir, 'game-imports'),
    lock,
    leftovers,
    games,
    backups,
    manager,
    maxUploadBytes: (config.importMaxMb ?? DEFAULT_IMPORT_MAX_MB) * 1024 * 1024,
    freeSpace,
  });
  const customMods = new CustomModsService({
    db,
    serversDir: config.serversDir,
    tmpDir: path.join(tmpDir, 'custom-mods'),
    lock,
    guard,
    games,
    maxUploadBytes: (config.importMaxMb ?? DEFAULT_IMPORT_MAX_MB) * 1024 * 1024,
    scanMinecraft: (serverId) => mods.scan(serverId),
    freeSpace,
  });
  const imports = new ImportService({
    db,
    serversDir: config.serversDir,
    tmpDir: path.join(tmpDir, 'imports'),
    lock,
    leftovers,
    catalog,
    modrinth: options.modrinth,
    servers,
    mods,
    backups,
    manager,
    logger,
    maxUploadBytes: (config.importMaxMb ?? DEFAULT_IMPORT_MAX_MB) * 1024 * 1024,
    freeSpace,
  });
  const clones = new CloneService({
    db,
    serversDir: config.serversDir,
    lock,
    leftovers,
    bus,
    games,
    install,
    manager,
    backups,
    isBusy: (id) => versions.isBusy(id) || modpackUpdates.isBusy(id) || imports.isBusy(id) || gameWorlds.isBusy(id),
    logger,
    freeSpace,
  });
  const worldResets = new WorldResetService({
    db,
    serversDir: config.serversDir,
    lock,
    leftovers,
    games,
    backups,
    manager,
    busy: (id) => otherTask(id) ?? (install.isBusy(id) ? new AppError(409, 'INSTALL_IN_PROGRESS', 'The installation is already running.') : null),
    logger,
  });
  const idleStop = new IdleStopService({
    db,
    manager,
    bus,
    isBlocked: (serverId, now) =>
      backups.isBusy(serverId) || restartScheduler.isCountingDown(serverId, now) || exportsService.isBusy(serverId) || imports.isBusy(serverId) || gameWorlds.isBusy(serverId),
    ...(timings.idleCheckMs === undefined ? {} : { checkMs: timings.idleCheckMs }),
    ...(options.idleNow === undefined ? {} : { now: options.idleNow }),
    logger,
  });
  const update = new UpdateService({
    db,
    config,
    bus,
    manager,
    logger,
    currentVersion: readVersion(),
    preflight: async () => {
      const installing = await db.select({ id: serversTable.id }).from(serversTable).where(eq(serversTable.installState, 'installing')).limit(1);
      if (installing.length > 0 || modpackUpdates.isAnyBusy()) return msg('UPDATE_WAIT_INSTALL');
      const running = await db.select({ id: backupsTable.id }).from(backupsTable).where(eq(backupsTable.status, 'running')).limit(1);
      if (running.length > 0) return msg('UPDATE_WAIT_BACKUP');
      if (java.activeInstalls().length > 0) return msg('UPDATE_WAIT_JAVA');
      if (exportsService.busy) return msg('UPDATE_WAIT_EXPORT');
      if (imports.busy || gameWorlds.busy) return msg('UPDATE_WAIT_IMPORT');
      if (worldResets.busy) return msg('UPDATE_WAIT_RESET');
      return null;
    },
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...options.update,
  });
  manager.setStartGuard(() => update.startGuard());
  const network = new NetworkService({
    db,
    active: { host: config.host, port: config.port, allowedHosts: config.allowedHosts },
    defaults: options.network?.defaults ?? { host: config.host, port: config.port, allowedHosts: config.allowedHosts },
    probePort: options.portProbe ?? realProbePort,
    lock,
    logger,
    restartInfo: () =>
      update.mode === 'service'
        ? { automatic: true, note: msg('NETWORK_RESTART_AUTOMATIC') }
        : { automatic: false, note: msg('NETWORK_RESTART_MANUAL') },
    ...(options.network?.interfaces === undefined ? {} : { interfaces: options.network.interfaces }),
    ...(options.network?.hostname === undefined ? {} : { hostname: options.network.hostname }),
  });
  const tailscale = new TailscaleService({
    settings: new SettingsStore(db),
    run: options.tailscale?.run ?? realTailscale(tailscaleCandidates(config.tailscalePath, options.platform)),
    lock,
    listening: () => ({ host: network.activeHost, port: network.activePort }),
    helper: options.tailscale?.helper ?? findTailscaleHelper(config.updateDir, installRootOf(), options.platform),
    login: () => ({ password: auth.credential === 'password', twoStep: auth.totpEnabled }),
    refreshLogin: () => auth.refreshIfStale(),
    activity,
    logger,
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.tailscale?.username === undefined ? {} : { username: options.tailscale.username }),
    ...(timings.tailscaleCheckMs === undefined ? {} : { checkMs: timings.tailscaleCheckMs }),
  });
  auth.isFromInternet = (request) => tailscale.isPublicRequest(request);
  const restart = new RestartService({
    db,
    manager,
    bus,
    network,
    update,
    autostart,
    logger,
    ...(options.restart?.exit === undefined ? {} : { exit: options.restart.exit }),
    ...(options.restart?.delayMs === undefined ? {} : { delayMs: options.restart.delayMs }),
  });
  const configFiles = new ConfigFilesService({ db, serversDir: config.serversDir, lock, bus, games, guard });
  const modConfigs = new ModConfigsService({ db, serversDir: config.serversDir, lock, games, guard });
  const logFiles = new LogFilesService({ db, serversDir: config.serversDir, games });
  const workshopClient = options.workshopApi ?? new SteamWorkshopClient(options.fetch ?? fetch);
  const workshop = new ZomboidWorkshopService({ db, serversDir: config.serversDir, lock, guard, api: workshopClient });
  const arkMods = new ArkModsService({ db, serversDir: config.serversDir, lock, guard, api: workshopClient, adapter: ark });
  const terrariaMods = new TerrariaModsService({
    db,
    serversDir: config.serversDir,
    tmpDir: path.join(tmpDir, 'terraria-mods'),
    lock,
    leftovers,
    guard,
    api: workshopClient,
    pages: options.workshopPages ?? new SteamWorkshopPages(options.fetch ?? fetch),
    steam,
    freeSpace,
    logger,
  });
  const ficsit = new FicsitService({
    db,
    serversDir: config.serversDir,
    lock,
    guard,
    api: options.ficsitApi ?? new FicsitClient(options.fetch ?? fetch, userAgent),
    ...(options.ficsitFetch === undefined ? {} : { fetch: options.ficsitFetch }),
    ...(options.platform === undefined ? {} : { platform: options.platform }),
  });
  const satisfactoryAccess = new SatisfactoryAccessService({ db, lock, bus, manager, clients: satisfactory.clients });
  const thunderstore = new ThunderstoreService({
    db,
    serversDir: config.serversDir,
    lock,
    guard,
    api: options.thunderstoreApi ?? new ThunderstoreClient(options.fetch ?? fetch, userAgent),
    ...(options.thunderstoreFetch === undefined ? {} : { fetch: options.thunderstoreFetch }),
  });
  const usageHistory = new UsageHistory(db, Date.now, logger);
  const storage = new StorageUsage({ db, serversDir: config.serversDir, backupsDir, ...options.storage });
  const usage = new UsageMonitor(
    defaultSources(config.dataDir, () =>
      manager.statuses().map(({ serverId, status }) => ({
        serverId,
        cpuPercent: status.cpuPercent,
        rssBytes: status.rssBytes,
        players: status.state === 'online' ? (status.playerCount ?? status.players.length) : null,
      })),
    ),
    timings.usageIntervalMs,
    undefined,
    usageHistory,
    (disk) => bus.emit({ type: 'system.disk-low', freeBytes: disk.freeBytes, totalBytes: disk.totalBytes }),
  );
  const gamePlayers = new GamePlayersService({ db, games, manager });
  const notify = new NotifyService({ db, bus, logger, secrets, ...(options.notifyFetch === undefined ? {} : { fetch: options.notifyFetch }) });
  const discord = new DiscordBotService({ db, bus, manager, activity, secrets, logger, ...options.discord });
  return { lock, leftovers, bus, secrets, catalog, games, curseforge, configFiles, modConfigs, logFiles, workshop, ficsit, satisfactoryAccess, thunderstore, usage, usageHistory, storage, notify, discord, gamePlayers, arkMods, terrariaMods, java, manager, sandbox, install, servers, versions, clones, modWatch, properties, players, mods, modpacks, modpackUpdates, backups, backupScheduler, restartScheduler, idleStop, autostart, update, network, tailscale, restart, auth, users, invites, activity, offsite, remoteCopies, exports: exportsService, imports, gameWorlds, worldResets, customMods };
}
