import { index, integer, primaryKey, real, sqliteTable, text, unique, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { GAME_IDS } from '../games/types.js';
import { BACKUP_CHECK_STATES, BACKUP_KINDS, SELF_UPDATE_RESULTS, BACKUP_STATUSES, DEPENDENCY_TYPES, INSTALL_STATES, LOADERS, MEMBER_ROLES, OFFSITE_STATES, MOD_SOURCES, UPDATE_STATUSES } from './enums.js';

export const servers = sqliteTable(
  'servers',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    // which game adapter owns this server; rows from before the column existed are Minecraft servers
    game: text('game', { enum: GAME_IDS }).notNull().default('minecraft'),
    // JSON of the settings only one game has (Project Zomboid: profile, Steam branch, second UDP port, ...)
    gameSettings: text('game_settings').notNull().default('{}'),
    loader: text('loader', { enum: LOADERS }).notNull(),
    mcVersion: text('mc_version').notNull(),
    loaderVersion: text('loader_version'),
    // JSON of ModpackRef (Modrinth project and version the server was created from); null for a server without a pack
    modpack: text('modpack'),
    installState: text('install_state', { enum: INSTALL_STATES }).notNull().default('pending'),
    installError: text('install_error'),
    // JSON of the MessageRef belonging to installError; null for rows written before references existed
    installErrorRef: text('install_error_ref'),
    launchSpec: text('launch_spec'),
    requiredJavaMajor: integer('required_java_major'),
    port: integer('port').notNull().default(25565),
    javaPath: text('java_path'),
    minRamMb: integer('min_ram_mb').notNull().default(1024),
    maxRamMb: integer('max_ram_mb').notNull().default(2048),
    useAikarFlags: integer('use_aikar_flags', { mode: 'boolean' }).notNull().default(false),
    extraJvmArgs: text('extra_jvm_args').notNull().default(''),
    eulaAccepted: integer('eula_accepted', { mode: 'boolean' }).notNull().default(false),
    autoStart: integer('auto_start', { mode: 'boolean' }).notNull().default(false),
    // start again after a crash (a few times, see process/manager.ts)
    restartOnCrash: integer('restart_on_crash', { mode: 'boolean' }).notNull().default(true),
    // JSON of RestartSchedule (times of day, time zone, minutes of warning); null: no planned restarts
    restartSchedule: text('restart_schedule'),
    // stop the server once it has been online with zero players for this many minutes; null: off
    idleStopMinutes: integer('idle_stop_minutes'),
    // Linux only (cgroup v2): hard limits for the server process; null: no limit
    memoryLimitMb: integer('memory_limit_mb'),
    // 100 = one full CPU core
    cpuLimitPercent: integer('cpu_limit_percent'),
    // isolation of the server process (process/sandbox.ts); null: as the general setting says
    sandbox: integer('sandbox', { mode: 'boolean' }),
    backupIntervalHours: integer('backup_interval_hours'),
    backupKeepLast: integer('backup_keep_last').notNull().default(7),
    backupIncludeConfig: integer('backup_include_config', { mode: 'boolean' }).notNull().default(false),
    backupScheduleSince: integer('backup_schedule_since', { mode: 'timestamp_ms' }),
    // JSON of BackupCalendar (times of day, every n days, time zone); null unless the schedule runs at set times
    backupCalendar: text('backup_calendar'),
    lastStartedAt: integer('last_started_at', { mode: 'timestamp_ms' }),
    lastExitCode: integer('last_exit_code'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [index('servers_port_idx').on(t.port)],
);

export const mods = sqliteTable(
  'mods',
  {
    id: text('id').primaryKey(),
    serverId: text('server_id')
      .notNull()
      .references(() => servers.id, { onDelete: 'cascade' }),
    source: text('source', { enum: MOD_SOURCES }).notNull(),
    projectId: text('project_id'),
    versionId: text('version_id'),
    versionNumber: text('version_number'),
    name: text('name').notNull(),
    fileName: text('file_name').notNull(),
    sha512: text('sha512').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    isDependency: integer('is_dependency', { mode: 'boolean' }).notNull().default(false),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    installedAt: integer('installed_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [
    unique('mods_server_file_name_uq').on(t.serverId, t.fileName),
    unique('mods_server_sha512_uq').on(t.serverId, t.sha512),
    unique('mods_server_project_uq').on(t.serverId, t.projectId),
  ],
);

export const modDependencies = sqliteTable(
  'mod_dependencies',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    modId: text('mod_id')
      .notNull()
      .references(() => mods.id, { onDelete: 'cascade' }),
    dependencyType: text('dependency_type', { enum: DEPENDENCY_TYPES }).notNull(),
    projectId: text('project_id'),
    versionId: text('version_id'),
    fileName: text('file_name'),
    dependsOnModId: text('depends_on_mod_id').references(() => mods.id, { onDelete: 'set null' }),
  },
  (t) => [
    index('mod_dependencies_mod_id_idx').on(t.modId),
    index('mod_dependencies_depends_on_mod_id_idx').on(t.dependsOnModId),
  ],
);

export const modUpdateLog = sqliteTable(
  'mod_update_log',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    serverId: text('server_id')
      .notNull()
      .references(() => servers.id, { onDelete: 'cascade' }),
    modId: text('mod_id').references(() => mods.id, { onDelete: 'set null' }),
    modName: text('mod_name').notNull(),
    fromVersionId: text('from_version_id'),
    toVersionId: text('to_version_id'),
    fromFileName: text('from_file_name'),
    toFileName: text('to_file_name'),
    backupPath: text('backup_path'),
    status: text('status', { enum: UPDATE_STATUSES }).notNull(),
    error: text('error'),
    errorRef: text('error_ref'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [index('mod_update_log_server_created_idx').on(t.serverId, t.createdAt)],
);

export const backups = sqliteTable(
  'backups',
  {
    id: text('id').primaryKey(),
    serverId: text('server_id')
      .notNull()
      .references(() => servers.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: BACKUP_KINDS }).notNull(),
    status: text('status', { enum: BACKUP_STATUSES }).notNull(),
    fileName: text('file_name').notNull(),
    sizeBytes: integer('size_bytes').notNull().default(0),
    rawBytes: integer('raw_bytes').notNull().default(0),
    includesConfig: integer('includes_config', { mode: 'boolean' }).notNull().default(false),
    levelName: text('level_name').notNull(),
    worlds: text('worlds').notNull().default('[]'),
    note: text('note'),
    noteRef: text('note_ref'),
    error: text('error'),
    errorRef: text('error_ref'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    finishedAt: integer('finished_at', { mode: 'timestamp_ms' }),
    // the copy on the backup target (a NAS folder or an rclone remote): null = none configured when it was made
    offsiteState: text('offsite_state', { enum: OFFSITE_STATES }),
    offsiteError: text('offsite_error'),
    offsiteAt: integer('offsite_at', { mode: 'timestamp_ms' }),
    // the last check of the archive (backups/check.ts): null = not checked
    checkState: text('check_state', { enum: BACKUP_CHECK_STATES }),
    checkError: text('check_error'),
    checkErrorRef: text('check_error_ref'),
    checkedAt: integer('checked_at', { mode: 'timestamp_ms' }),
  },
  (t) => [index('backups_server_created_idx').on(t.serverId, t.createdAt)],
);

// Small key/value store for settings of the application itself (self-update switches, the running update job, ...)
export const appSettings = sqliteTable('app_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
});

// One row per finished update of WorldFoundry itself
export const updateHistory = sqliteTable(
  'update_history',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    fromVersion: text('from_version').notNull(),
    toVersion: text('to_version').notNull(),
    result: text('result', { enum: SELF_UPDATE_RESULTS }).notNull(),
    message: text('message'),
    messageRef: text('message_ref'),
    stoppedServers: integer('stopped_servers').notNull().default(0),
    startedAt: integer('started_at', { mode: 'timestamp_ms' }).notNull(),
    finishedAt: integer('finished_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [index('update_history_finished_idx').on(t.finishedAt)],
);

// Signed-in browsers. The id is the SHA-256 of the cookie value, so the database never holds a usable cookie.
// `credential` names the password (or token) the session was opened with: a new password invalidates every older one.
export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    credential: text('credential').notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    lastSeenAt: integer('last_seen_at', { mode: 'timestamp_ms' }).notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    // where the browser signed in from: its User-Agent header (shortened) and address, for the list of devices
    userAgent: text('user_agent'),
    ip: text('ip'),
  },
  (t) => [index('sessions_expires_idx').on(t.expiresAt)],
);

// Accounts of friends: each signs in with a name and an own password. The owner (password or AUTH_TOKEN of the
// config file) is no row here. `servers` is a JSON list of server ids the account may see; null: all servers.
export const users = sqliteTable(
  'users',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    // lower-case name, unique: "Alex" and "alex" are one account
    nameKey: text('name_key').notNull(),
    passwordHash: text('password_hash').notNull(),
    role: text('role', { enum: MEMBER_ROLES }).notNull(),
    servers: text('servers'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
    lastLoginAt: integer('last_login_at', { mode: 'timestamp_ms' }),
  },
  (t) => [uniqueIndex('users_name_key_idx').on(t.nameKey)],
);

// Invitations for friends: whoever opens the link chooses a password and gets an account with this name, role and
// server list. The id of the link is stored as a hash only; a used invitation is deleted.
export const invites = sqliteTable(
  'invites',
  {
    id: text('id').primaryKey(),
    tokenHash: text('token_hash').notNull(),
    name: text('name').notNull(),
    nameKey: text('name_key').notNull(),
    role: text('role', { enum: MEMBER_ROLES }).notNull(),
    servers: text('servers'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [uniqueIndex('invites_token_hash_idx').on(t.tokenHash), uniqueIndex('invites_name_key_idx').on(t.nameKey)],
);

// Who did what: sign-ins and every change made through the API. Kept for ACTIVITY_KEEP_DAYS.
export const activity = sqliteTable(
  'activity',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    at: integer('at', { mode: 'timestamp_ms' }).notNull(),
    // 'owner', 'guest' (the shared guest password), 'member', 'system' or 'anonymous' (a failed sign-in)
    actorKind: text('actor_kind').notNull(),
    actorName: text('actor_name'),
    action: text('action').notNull(),
    serverId: text('server_id'),
    // JSON with what helps to read the entry (status code, the name tried at a failed sign-in, the address)
    detail: text('detail'),
  },
  (t) => [index('activity_at_idx').on(t.at), index('activity_server_id_idx').on(t.serverId, t.id)],
);

// One minute of load, for the history on the usage page (30 days). serverId '' is the machine itself.
export const usageHistory = sqliteTable(
  'usage_history',
  {
    serverId: text('server_id').notNull(),
    // start of the minute
    at: integer('at', { mode: 'timestamp_ms' }).notNull(),
    // percent of the whole machine: average and peak of the readings in the minute
    cpuAvg: real('cpu_avg'),
    cpuMax: real('cpu_max'),
    // average memory: used memory of the machine, or the memory of the server process
    memoryBytes: integer('memory_bytes'),
    // most players online at once in the minute (servers only)
    players: integer('players'),
    // the disk of the data folder at the end of the minute (the machine only; null: not measured)
    diskFreeBytes: integer('disk_free_bytes'),
    diskTotalBytes: integer('disk_total_bytes'),
  },
  (t) => [primaryKey({ columns: [t.serverId, t.at] }), index('usage_history_at_idx').on(t.at)],
);

export type Server = typeof servers.$inferSelect;
export type NewServer = typeof servers.$inferInsert;
export type Mod = typeof mods.$inferSelect;
export type NewMod = typeof mods.$inferInsert;
export type ModDependency = typeof modDependencies.$inferSelect;
export type NewModDependency = typeof modDependencies.$inferInsert;
export type ModUpdateLogEntry = typeof modUpdateLog.$inferSelect;
export type NewModUpdateLogEntry = typeof modUpdateLog.$inferInsert;
export type Backup = typeof backups.$inferSelect;
export type NewBackup = typeof backups.$inferInsert;
export type UserRow = typeof users.$inferSelect;
export type InviteRow = typeof invites.$inferSelect;
export type ActivityRow = typeof activity.$inferSelect;
export type UpdateHistoryRow = typeof updateHistory.$inferSelect;
export type NewUpdateHistoryRow = typeof updateHistory.$inferInsert;
