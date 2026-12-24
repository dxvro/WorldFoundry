import type { GamesInfo, ModConfigList, ModConfigText } from '@worldfoundry/backend/contract';
import { request } from './api';
import type {
  LogFileInfo,
  SatisfactoryAccess,
  SatisfactoryClaimResult,
  LogFileText,
  AccountView,
  InviteCreated,
  InvitePreview,
  InviteView,
  TailscaleState,
  SessionView,
  BackupTargetView,
  DatabaseBackupInfo,
  ActivityPage,
  ProgramUpdateInfo,
  RemoteCopies,
  RemoteFetchJob,
  VersionChangeMode,
  VersionChangePreview,
  CloneJob,
  SandboxStatus,
  ClonePreview,
  VersionJob,
  AuthStatus,
  GuestServerView,
  BackupCheckSettings,
  BackupListView,
  BackupSchedule,
  BackupView,
  Category,
  CurseForgeSearch,
  CurseForgeStatus,
  ChangePasswordInput,
  CreateServerInput,
  DiskInfo,
  HealthInfo,
  InstallLogView,
  InstallResultView,
  JavaInstallResponse,
  Loader,
  LoaderInfo,
  LoaderVersion,
  McVersion,
  ModBackupListView,
  ModLogEntry,
  ModView,
  ModpackSearchResponse,
  ModpackUpdateJob,
  ModpackUpdatePreview,
  ModpackVersionDto,
  ServerModpackVersionsResponse,
  NetworkInput,
  NetworkState,
  DiscordBotUpdate,
  DiscordBotView,
  DiscordTestResult,
  NotificationLastResult,
  NotificationTargetInput,
  NotificationTargetUpdate,
  NotificationTargetView,
  OpInput,
  PlayersView,
  PropertiesEntriesPatch,
  PropertiesEntriesResult,
  PropertiesPatch,
  PropertiesView,
  PropertyCatalogEntry,
  RemoveResultView,
  RestartPlan,
  RestoreView,
  RuntimeStatus,
  ScanAndUpdates,
  ScanReport,
  SearchIndex,
  SearchResponse,
  ServerView,
  StorageResponse,
  SystemInfo,
  SystemUpdateState,
  ToggleView,
  UpdateResult,
  UpdateServerInput,
  UsageHistoryResponse,
  UsageRange,
  UsageResponse,
} from './types';

const enc = encodeURIComponent;
const server = (id: string): string => `/api/servers/${enc(id)}`;

export interface TotpState {
  enabled: boolean;
  // false without a login (no password and no token)
  available: boolean;
}

export const authApi = {
  status: (): Promise<AuthStatus> => request('/api/auth/status'),
  // with a name: the account of a friend; without: the owner's password (or token) or the shared guest password
  // code: the code of the owner's authenticator app, when two-step login is on
  login: (token: string, username?: string, code?: string): Promise<AuthStatus> =>
    request('/api/auth/login', {
      method: 'POST',
      body: {
        ...(username === undefined || username.trim() === '' ? { token } : { password: token, username: username.trim() }),
        ...(code === undefined || code.trim() === '' ? {} : { code: code.trim() }),
      },
      ignoreUnauthorized: true,
    }),
  logout: (): Promise<{ authenticated: false }> => request('/api/auth/logout', { method: 'POST', ignoreUnauthorized: true }),
  // every browser, this one included, has to sign in again
  logoutAll: (): Promise<{ authenticated: false }> => request('/api/auth/logout-all', { method: 'POST' }),
  // a wrong current password answers 403 (not 401), so this never looks like a lost session
  changePassword: (input: ChangePasswordInput): Promise<AuthStatus> => request('/api/auth/password', { method: 'POST', body: input }),
  // the signed-in browsers (owner)
  sessions: async (signal?: AbortSignal): Promise<SessionView[]> => (await request<{ sessions: SessionView[] }>('/api/auth/sessions', signal === undefined ? {} : { signal })).sessions,
  endSession: (id: string): Promise<void> => request(`/api/auth/sessions/${enc(id)}`, { method: 'DELETE' }),
  // two-step login of the owner
  totp: (signal?: AbortSignal): Promise<TotpState> => request('/api/auth/totp', signal === undefined ? {} : { signal }),
  totpSetup: (currentPassword: string): Promise<{ secret: string; uri: string }> => request('/api/auth/totp/setup', { method: 'POST', body: { currentPassword } }),
  totpEnable: (code: string): Promise<TotpState> => request('/api/auth/totp/enable', { method: 'POST', body: { code } }),
  totpDisable: (currentPassword: string, code: string): Promise<TotpState> => request('/api/auth/totp/disable', { method: 'POST', body: { currentPassword, code } }),
  // the guest password: friends who may only start, stop and restart servers
  guest: (signal?: AbortSignal): Promise<GuestAccess> => request('/api/auth/guest', signal === undefined ? {} : { signal }),
  setGuest: (password: string | null): Promise<GuestAccess> => request('/api/auth/guest', { method: 'PUT', body: { password } }),
  // accounts of friends (owner only)
  users: (signal?: AbortSignal): Promise<AccountView[]> => request('/api/auth/users', signal === undefined ? {} : { signal }),
  createUser: (input: AccountInput): Promise<AccountView> => request('/api/auth/users', { method: 'POST', body: input }),
  updateUser: (id: string, input: Partial<AccountInput>): Promise<AccountView> => request(`/api/auth/users/${enc(id)}`, { method: 'PATCH', body: input }),
  deleteUser: (id: string): Promise<void> => request(`/api/auth/users/${enc(id)}`, { method: 'DELETE' }),
  // ends every session of an account
  signOutUser: (id: string): Promise<{ ended: number }> => request(`/api/auth/users/${enc(id)}/logout`, { method: 'POST' }),
  // invitation links for friends (owner only); the link is in the answer to creating one and nowhere else
  invites: (signal?: AbortSignal): Promise<InviteView[]> => request('/api/auth/invites', signal === undefined ? {} : { signal }),
  createInvite: (input: InviteInput): Promise<InviteCreated> => request('/api/auth/invites', { method: 'POST', body: input }),
  removeInvite: (id: string): Promise<void> => request(`/api/auth/invites/${enc(id)}`, { method: 'DELETE' }),
  // the page behind the link, without a sign-in
  checkInvite: (token: string, signal?: AbortSignal): Promise<InvitePreview> => request('/api/auth/invites/check', { method: 'POST', body: { token }, ...(signal === undefined ? {} : { signal }) }),
  acceptInvite: (token: string, password: string): Promise<AuthStatus> => request('/api/auth/invites/accept', { method: 'POST', body: { token, password } }),
  // the signed-in account changes its own password
  changeOwnPassword: (input: { currentPassword: string; newPassword: string }): Promise<AuthStatus> => request('/api/auth/me/password', { method: 'POST', body: input }),
  guestServers: (signal?: AbortSignal): Promise<{ servers: GuestServerView[] }> => request('/api/guest/servers', signal === undefined ? {} : { signal }),
};

export interface AccountInput {
  name: string;
  password: string;
  role: 'operator' | 'guest';
  servers: string[] | null;
}

export const activityApi = {
  list: (query: { serverId?: string; before?: number; limit?: number } = {}, signal?: AbortSignal): Promise<ActivityPage> =>
    request('/api/activity', { query, ...(signal === undefined ? {} : { signal }) }),
};

export interface GuestAccess {
  enabled: boolean;
  // false without a login: guests need a password of the owner first
  available: boolean;
}

export interface InviteInput {
  name: string;
  role: 'operator' | 'guest';
  servers: string[] | null;
  hours: number;
}

export const tailscaleApi = {
  state: (signal?: AbortSignal): Promise<TailscaleState> => request('/api/system/tailscale', signal === undefined ? {} : { signal }),
  setPublicLink: (enabled: boolean): Promise<TailscaleState> => request('/api/system/tailscale/public-link', { method: 'PUT', body: { enabled } }),
};

export const networkApi = {
  state: (signal?: AbortSignal): Promise<NetworkState> => request('/api/system/network', signal === undefined ? {} : { signal }),
  save: (input: NetworkInput): Promise<NetworkState> => request('/api/system/network', { method: 'PUT', body: input }),
  restart: (): Promise<RestartPlan> => request('/api/system/restart', { method: 'POST', body: { confirm: true } }),
};

export const gamesApi = {
  list: (signal?: AbortSignal): Promise<GamesInfo> => request('/api/games', signal === undefined ? {} : { signal }),
};

export const notificationsApi = {
  list: async (signal?: AbortSignal): Promise<NotificationTargetView[]> =>
    (await request<{ targets: NotificationTargetView[] }>('/api/system/notifications', signal === undefined ? {} : { signal })).targets,
  create: async (input: NotificationTargetInput): Promise<NotificationTargetView> =>
    (await request<{ target: NotificationTargetView }>('/api/system/notifications/targets', { method: 'POST', body: input })).target,
  update: async (id: string, input: NotificationTargetUpdate): Promise<NotificationTargetView> =>
    (await request<{ target: NotificationTargetView }>(`/api/system/notifications/targets/${enc(id)}`, { method: 'PATCH', body: input })).target,
  remove: (id: string): Promise<void> => request(`/api/system/notifications/targets/${enc(id)}`, { method: 'DELETE' }),
  test: (id: string): Promise<{ sent: true; lastResult: NotificationLastResult }> =>
    request(`/api/system/notifications/targets/${enc(id)}/test`, { method: 'POST' }),
};

export const discordApi = {
  view: async (signal?: AbortSignal): Promise<DiscordBotView> => (await request<{ discord: DiscordBotView }>('/api/system/discord', signal === undefined ? {} : { signal })).discord,
  update: async (input: DiscordBotUpdate): Promise<DiscordBotView> => (await request<{ discord: DiscordBotView }>('/api/system/discord', { method: 'PATCH', body: input })).discord,
  remove: async (): Promise<DiscordBotView> => (await request<{ discord: DiscordBotView }>('/api/system/discord', { method: 'DELETE' })).discord,
  test: async (): Promise<DiscordTestResult> => (await request<{ result: DiscordTestResult }>('/api/system/discord/test', { method: 'POST' })).result,
};

export const systemApi = {
  setSandbox: async (enabled: boolean): Promise<SandboxStatus> => (await request<{ sandbox: SandboxStatus }>('/api/system/sandbox', { method: 'PUT', body: { enabled } })).sandbox,
  health: (): Promise<HealthInfo> => request('/api/health'),
  system: (rescan = false, signal?: AbortSignal): Promise<SystemInfo> =>
    request('/api/system', { query: rescan ? { rescan: true } : {}, ...(signal === undefined ? {} : { signal }) }),
  disk: (signal?: AbortSignal): Promise<DiskInfo> => request('/api/system/disk', signal === undefined ? {} : { signal }),
  storage: (signal?: AbortSignal): Promise<StorageResponse> => request('/api/system/storage', signal === undefined ? {} : { signal }),
  usage: (signal?: AbortSignal): Promise<UsageResponse> => request('/api/system/usage', signal === undefined ? {} : { signal }),
  usageHistory: (range: UsageRange, signal?: AbortSignal): Promise<UsageHistoryResponse> => request('/api/system/usage/history', { query: { range }, ...(signal === undefined ? {} : { signal }) }),
  loaders: async (): Promise<LoaderInfo[]> => (await request<{ loaders: LoaderInfo[] }>('/api/loaders')).loaders,
  mcVersions: async (loader: Loader, snapshots: boolean, signal?: AbortSignal): Promise<McVersion[]> =>
    (await request<{ mcVersions: McVersion[] }>(`/api/loaders/${enc(loader)}/mc-versions`, { query: { snapshots }, ...(signal === undefined ? {} : { signal }) }))
      .mcVersions,
  installJava: (major: number): Promise<JavaInstallResponse> => request(`/api/java/runtimes/${major}/install`, { method: 'POST' }),
  removeJava: (major: number): Promise<{ removed: true }> => request(`/api/java/runtimes/${major}`, { method: 'DELETE' }),
  loaderVersions: async (loader: Loader, mcVersion: string, signal?: AbortSignal): Promise<LoaderVersion[]> =>
    (await request<{ versions: LoaderVersion[] }>(`/api/loaders/${enc(loader)}/versions`, { query: { mcVersion }, ...(signal === undefined ? {} : { signal }) }))
      .versions,
};

export const backupTargetApi = {
  get: (signal?: AbortSignal): Promise<BackupTargetView> => request('/api/system/backup-target', signal === undefined ? {} : { signal }),
  set: (input: { kind: 'directory' | 'rclone'; target: string; keepLast: number; database: boolean }): Promise<BackupTargetView> =>
    request('/api/system/backup-target', { method: 'PUT', body: input }),
  remove: (): Promise<BackupTargetView> => request('/api/system/backup-target', { method: 'DELETE' }),
  sync: (): Promise<{ queued: number }> => request('/api/system/backup-target/sync', { method: 'POST' }),
  copies: (serverId: string | undefined, signal?: AbortSignal): Promise<RemoteCopies> =>
    request('/api/system/backup-target/copies', { ...(serverId === undefined ? {} : { query: { serverId } }), ...(signal === undefined ? {} : { signal }) }),
  fetchJobs: async (): Promise<RemoteFetchJob[]> => (await request<{ jobs: RemoteFetchJob[] }>('/api/system/backup-target/copies/jobs')).jobs,
  fetchCopy: async (serverId: string, name: string, targetServerId?: string): Promise<RemoteFetchJob> =>
    (await request<{ job: RemoteFetchJob }>('/api/system/backup-target/copies/fetch', { method: 'POST', body: { serverId, name, ...(targetServerId === undefined ? {} : { targetServerId }) } })).job,
  fetchDatabase: async (name: string): Promise<RemoteFetchJob> => (await request<{ job: RemoteFetchJob }>('/api/system/backup-target/copies/database', { method: 'POST', body: { name } })).job,
  databaseNow: (): Promise<DatabaseBackupInfo> => request('/api/system/database-backup', { method: 'POST' }),
};

export const backupCheckApi = {
  get: (signal?: AbortSignal): Promise<BackupCheckSettings> => request('/api/system/backup-check', signal === undefined ? {} : { signal }),
  set: (settings: BackupCheckSettings): Promise<BackupCheckSettings> => request('/api/system/backup-check', { method: 'PUT', body: settings }),
};

export const updateApi = {
  state: (signal?: AbortSignal): Promise<SystemUpdateState> => request('/api/system/update', signal === undefined ? {} : { signal }),
  check: (): Promise<SystemUpdateState> => request('/api/system/update/check', { method: 'POST' }),
  apply: (countdownSeconds?: number): Promise<SystemUpdateState> =>
    request('/api/system/update/apply', { method: 'POST', body: countdownSeconds === undefined ? { confirm: true } : { confirm: true, countdownSeconds } }),
  plan: (plan: { mode: 'at'; at: string } | { mode: 'when-empty' }): Promise<SystemUpdateState> => request('/api/system/update/plan', { method: 'PUT', body: plan }),
  clearPlan: (): Promise<SystemUpdateState> => request('/api/system/update/plan', { method: 'DELETE' }),
  cancel: (): Promise<SystemUpdateState> => request('/api/system/update/cancel', { method: 'POST' }),
  dismiss: (): Promise<SystemUpdateState> => request('/api/system/update/dismiss', { method: 'POST' }),
  setAutoCheck: (autoCheck: boolean): Promise<SystemUpdateState> => request('/api/system/update/settings', { method: 'PATCH', body: { autoCheck } }),
};

export const serversApi = {
  list: async (signal?: AbortSignal): Promise<ServerView[]> =>
    (await request<{ servers: ServerView[] }>('/api/servers', signal === undefined ? {} : { signal })).servers,
  get: async (id: string, signal?: AbortSignal): Promise<ServerView> =>
    (await request<{ server: ServerView }>(server(id), signal === undefined ? {} : { signal })).server,
  create: async (input: CreateServerInput): Promise<ServerView> =>
    (await request<{ server: ServerView }>('/api/servers', { method: 'POST', body: input })).server,
  // a server of another game than Minecraft; the adapter of the game checks the fields
  createForGame: async (input: Record<string, unknown> & { game: string }): Promise<ServerView> =>
    (await request<{ server: ServerView }>('/api/servers', { method: 'POST', body: input })).server,
  // game settings that may change later (world, password, player limit …); only while the server is stopped
  updateGameSettings: async (id: string, input: Record<string, unknown>): Promise<ServerView> =>
    (await request<{ server: ServerView }>(`${server(id)}/game-settings`, { method: 'PATCH', body: input })).server,
  update: (id: string, input: UpdateServerInput): Promise<{ server: ServerView; restartRequired: boolean }> =>
    request(server(id), { method: 'PATCH', body: input }),
  remove: (id: string, backups?: 'delete' | 'keep'): Promise<{ deleted: true }> =>
    request(server(id), { method: 'DELETE', query: backups === undefined ? { confirm: true } : { confirm: true, backups } }),
  installLog: (id: string, tail = 500, signal?: AbortSignal): Promise<InstallLogView> =>
    request(`${server(id)}/install-log`, { query: { tail }, ...(signal === undefined ? {} : { signal }) }),
  programUpdate: async (id: string, check: boolean, signal?: AbortSignal): Promise<ProgramUpdateInfo> =>
    (await request<{ update: ProgramUpdateInfo }>(`${server(id)}/update`, { query: { check }, ...(signal === undefined ? {} : { signal }) })).update,
  updateProgram: async (id: string, backup: boolean): Promise<ServerView> => (await request<{ server: ServerView }>(`${server(id)}/update`, { method: 'POST', body: { backup } })).server,
  install: async (id: string): Promise<ServerView> => (await request<{ server: ServerView }>(`${server(id)}/install`, { method: 'POST' })).server,
  start: (id: string): Promise<{ status: RuntimeStatus; warnings: string[] }> => request(`${server(id)}/start`, { method: 'POST' }),
  stop: (id: string): Promise<{ status: RuntimeStatus }> => request(`${server(id)}/stop`, { method: 'POST' }),
  restart: (id: string): Promise<{ status: RuntimeStatus; warnings: string[] }> => request(`${server(id)}/restart`, { method: 'POST' }),
  kill: (id: string): Promise<{ status: RuntimeStatus }> => request(`${server(id)}/kill`, { method: 'POST' }),
  properties: (id: string, signal?: AbortSignal): Promise<PropertiesView> =>
    request(`${server(id)}/properties`, signal === undefined ? {} : { signal }),
  patchProperties: (id: string, patch: PropertiesPatch): Promise<PropertiesView & { restartRequired: boolean }> =>
    request(`${server(id)}/properties`, { method: 'PATCH', body: patch }),
  // server-icon.png; `version` changes the address after an upload so the browser does not show the old picture
  iconUrl: (id: string, version: number | string = 0): string => `${server(id)}/icon?v=${enc(String(version))}`,
  setIcon: (id: string, png: Blob): Promise<{ restartRequired: boolean }> => request(`${server(id)}/icon`, { method: 'PUT', raw: { data: png, type: 'image/png' } }),
  removeIcon: (id: string): Promise<{ restartRequired: boolean }> => request(`${server(id)}/icon`, { method: 'DELETE' }),
  clonePreview: async (id: string, signal?: AbortSignal): Promise<ClonePreview> =>
    (await request<{ preview: ClonePreview }>(`${server(id)}/clone/preview`, signal === undefined ? {} : { signal })).preview,
  clone: async (id: string, input: { name: string; world: boolean }): Promise<CloneJob> =>
    (await request<{ job: CloneJob }>(`${server(id)}/clone`, { method: 'POST', body: input })).job,
  cloneJob: async (id: string, signal?: AbortSignal): Promise<CloneJob | null> =>
    (await request<{ job: CloneJob | null }>(`${server(id)}/clone/job`, signal === undefined ? {} : { signal })).job,
  versionPreview: async (id: string, mcVersion: string, signal?: AbortSignal): Promise<VersionChangePreview> =>
    (await request<{ preview: VersionChangePreview }>(`${server(id)}/version/preview`, { query: { mcVersion }, ...(signal === undefined ? {} : { signal }) })).preview,
  changeVersion: async (id: string, input: { mcVersion: string; mode: VersionChangeMode; name?: string }): Promise<VersionJob> =>
    (await request<{ job: VersionJob }>(`${server(id)}/version`, { method: 'POST', body: input })).job,
  versionJob: async (id: string, signal?: AbortSignal): Promise<VersionJob | null> =>
    (await request<{ job: VersionJob | null }>(`${server(id)}/version/job`, signal === undefined ? {} : { signal })).job,
  modpackVersions: (id: string, signal?: AbortSignal): Promise<ServerModpackVersionsResponse> =>
    request(`${server(id)}/modpack/versions`, signal === undefined ? {} : { signal }),
  modpackPreview: async (id: string, versionId: string, signal?: AbortSignal): Promise<ModpackUpdatePreview> =>
    (await request<{ preview: ModpackUpdatePreview }>(`${server(id)}/modpack/preview`, { method: 'POST', body: { versionId }, ...(signal === undefined ? {} : { signal }) })).preview,
  modpackUpdate: async (id: string, versionId: string): Promise<ModpackUpdateJob> =>
    (await request<{ job: ModpackUpdateJob }>(`${server(id)}/modpack/update`, { method: 'POST', body: { versionId } })).job,
  modpackJob: async (id: string, signal?: AbortSignal): Promise<ModpackUpdateJob | null> =>
    (await request<{ job: ModpackUpdateJob | null }>(`${server(id)}/modpack/job`, signal === undefined ? {} : { signal })).job,
};

export const modpacksApi = {
  search: (query: string, offset = 0, signal?: AbortSignal): Promise<ModpackSearchResponse> =>
    request('/api/modpacks/search', { query: { query, offset, limit: 20 }, ...(signal === undefined ? {} : { signal }) }),
  versions: async (projectId: string, signal?: AbortSignal): Promise<ModpackVersionDto[]> =>
    (await request<{ versions: ModpackVersionDto[] }>(`/api/modpacks/${enc(projectId)}/versions`, signal === undefined ? {} : { signal })).versions,
};

export interface SearchParams {
  query: string;
  categories: string[];
  index: SearchIndex;
  limit: number;
  offset: number;
}

// CurseForge (Minecraft): the key is write-only, status says only whether one is set
export const curseforgeApi = {
  status: (signal?: AbortSignal): Promise<CurseForgeStatus> => request('/api/system/curseforge', signal === undefined ? {} : { signal }),
  setKey: (apiKey: string): Promise<CurseForgeStatus> => request('/api/system/curseforge', { method: 'PUT', body: { apiKey } }),
  clearKey: (): Promise<CurseForgeStatus> => request('/api/system/curseforge', { method: 'DELETE' }),
  search: (id: string, query: string, offset: number, signal?: AbortSignal): Promise<CurseForgeSearch> =>
    request(`${server(id)}/curseforge/search`, { query: { query, offset }, ...(signal === undefined ? {} : { signal }) }),
  install: (id: string, modId: number): Promise<{ installed: ModView[] }> => request(`${server(id)}/curseforge/install`, { method: 'POST', body: { modId } }),
};

export const modsApi = {
  list: async (id: string, signal?: AbortSignal): Promise<ModView[]> =>
    (await request<{ mods: ModView[] }>(`${server(id)}/mods`, signal === undefined ? {} : { signal })).mods,
  search: (id: string, params: SearchParams, signal?: AbortSignal): Promise<SearchResponse> =>
    request(`${server(id)}/mods/search`, {
      query: { query: params.query, categories: params.categories, index: params.index, limit: params.limit, offset: params.offset },
      ...(signal === undefined ? {} : { signal }),
    }),
  install: (id: string, projectId: string): Promise<InstallResultView> => request(`${server(id)}/mods`, { method: 'POST', body: { projectId } }),
  remove: (id: string, modId: string, force: boolean): Promise<RemoveResultView> =>
    request(`${server(id)}/mods/${enc(modId)}`, { method: 'DELETE', query: force ? { force: true } : {} }),
  setEnabled: (id: string, modId: string, enabled: boolean, force = false): Promise<ToggleView> =>
    request(`${server(id)}/mods/${enc(modId)}`, { method: 'PATCH', body: force ? { enabled, force } : { enabled } }),
  backups: (id: string, signal?: AbortSignal): Promise<ModBackupListView> => request(`${server(id)}/mods/backups`, signal === undefined ? {} : { signal }),
  cleanBackups: (id: string): Promise<{ removed: number; freedBytes: number }> => request(`${server(id)}/mods/backups/cleanup`, { method: 'POST' }),
  scan: (id: string): Promise<ScanReport> => request(`${server(id)}/mods/scan`, { method: 'POST' }),
  checkUpdates: (id: string): Promise<ScanAndUpdates> => request(`${server(id)}/mods/updates/check`, { method: 'POST' }),
  applyUpdates: (id: string, projectIds?: string[]): Promise<{ results: UpdateResult[] }> =>
    request(`${server(id)}/mods/updates/apply`, { method: 'POST', body: projectIds === undefined ? {} : { projectIds } }),
  updateLog: async (id: string, limit = 50, signal?: AbortSignal): Promise<ModLogEntry[]> =>
    (await request<{ entries: ModLogEntry[] }>(`${server(id)}/mods/update-log`, { query: { limit }, ...(signal === undefined ? {} : { signal }) }))
      .entries,
  categories: async (signal?: AbortSignal): Promise<Category[]> =>
    (await request<{ categories: Category[] }>('/api/modrinth/categories', signal === undefined ? {} : { signal })).categories,
};

export interface ConfigFileInfo {
  key: string;
  label: string;
  description: string;
  path: string;
  format: 'ini' | 'lua' | 'json' | 'text';
  exists: boolean;
  sizeBytes: number;
}

export const configFilesApi = {
  list: async (id: string, signal?: AbortSignal): Promise<ConfigFileInfo[]> =>
    (await request<{ files: ConfigFileInfo[] }>(`${server(id)}/config-files`, signal === undefined ? {} : { signal })).files,
  read: (id: string, key: string, signal?: AbortSignal): Promise<{ file: ConfigFileInfo; text: string }> =>
    request(`${server(id)}/config-files/${enc(key)}`, signal === undefined ? {} : { signal }),
  write: (id: string, key: string, text: string): Promise<{ file: ConfigFileInfo; text: string }> =>
    request(`${server(id)}/config-files/${enc(key)}`, { method: 'PUT', body: { text } }),
};

// the settings files of the installed mods; `path` identifies a file
export const modConfigsApi = {
  list: (id: string, signal?: AbortSignal): Promise<ModConfigList> => request(`${server(id)}/mod-configs`, signal === undefined ? {} : { signal }),
  read: (id: string, path: string, signal?: AbortSignal): Promise<ModConfigText> => request(`${server(id)}/mod-configs/file`, { query: { path }, ...(signal === undefined ? {} : { signal }) }),
  write: (id: string, input: { path: string; text: string; version: string }): Promise<ModConfigText> => request(`${server(id)}/mod-configs/file`, { method: 'PUT', body: input }),
};

export const logsApi = {
  maxTailKb: 2048,
  list: async (id: string, signal?: AbortSignal): Promise<LogFileInfo[]> =>
    (await request<{ files: LogFileInfo[] }>(`${server(id)}/logs`, signal === undefined ? {} : { signal })).files,
  // without a size the API returns the last 256 KB
  read: (id: string, logId: string, tailKb?: number, signal?: AbortSignal): Promise<LogFileText> =>
    request(`${server(id)}/logs/${enc(logId)}`, { ...(tailKb === undefined ? {} : { query: { tailKb } }), ...(signal === undefined ? {} : { signal }) }),
  downloadUrl: (id: string, logId: string): string => `${server(id)}/logs/${enc(logId)}/download`,
};

export interface WorkshopItem {
  id: string;
  found: boolean;
  title: string | null;
  previewUrl: string | null;
  sizeBytes: number | null;
  updatedAt: number | null;
  modIds: string[];
  mapFolders: string[];
  forZomboid: boolean;
  appId: number | null;
}

export interface WorkshopView {
  items: WorkshopItem[];
  mods: string[];
  maps: string[];
  detailsError: string | null;
}

export const workshopApi = {
  get: (id: string, signal?: AbortSignal): Promise<WorkshopView> => request(`${server(id)}/workshop`, signal === undefined ? {} : { signal }),
  save: (id: string, input: { items: string[]; mods: string[]; maps: string[] }): Promise<WorkshopView> =>
    request(`${server(id)}/workshop`, { method: 'PUT', body: input }),
  lookup: async (query: string): Promise<WorkshopItem> => (await request<{ item: WorkshopItem }>('/api/workshop/lookup', { query: { q: query } })).item,
};

export interface FicsitMod {
  reference: string;
  name: string;
  version: string;
  dependency: boolean;
  requires: Record<string, string>;
}

export interface FicsitHit {
  reference: string;
  name: string;
  summary: string;
  logo: string | null;
  downloads: number;
  installed: boolean;
}

export interface ThunderstoreMod {
  fullName: string;
  name: string;
  version: string;
  dependency: boolean;
  requires: Record<string, string>;
  // its installation did not end: not all of its files are there
  incomplete?: boolean;
}

export interface ThunderstoreHit {
  fullName: string;
  name: string;
  owner: string;
  summary: string;
  icon: string | null;
  downloads: number;
  serverSide: boolean;
  clientSide: boolean;
  installed: boolean;
}

export type ThunderstoreOrdering = 'most-downloaded' | 'last-updated' | 'newest' | 'top-rated';

export const thunderstoreApi = {
  list: (id: string, signal?: AbortSignal): Promise<{ mods: ThunderstoreMod[]; bepinex: boolean }> => request(`${server(id)}/thunderstore/mods`, signal === undefined ? {} : { signal }),
  search: (id: string, query: string, ordering: ThunderstoreOrdering, offset: number, signal?: AbortSignal): Promise<{ hits: ThunderstoreHit[]; total: number; offset: number; limit: number }> =>
    request(`${server(id)}/thunderstore/search`, { query: { query, ordering, offset }, ...(signal === undefined ? {} : { signal }) }),
  install: (id: string, fullName: string): Promise<{ installed: ThunderstoreMod[] }> => request(`${server(id)}/thunderstore/mods`, { method: 'POST', body: { fullName } }),
  remove: (id: string, fullName: string): Promise<{ removed: string }> => request(`${server(id)}/thunderstore/mods/${enc(fullName)}`, { method: 'DELETE' }),
};

export interface TerrariaMod {
  // the internal name, which tModLoader uses
  name: string;
  displayName: string;
  version: string;
  side: 'both' | 'client' | 'server' | 'nosync';
  workshopId: string;
  enabled: boolean;
  updatedAt: number | null;
  // its installation did not end, or its file is gone
  incomplete?: boolean;
  neededBy: string[];
}

export interface TerrariaModsView {
  tmodloader: boolean;
  version: string | null;
  programUpdated: boolean;
  mods: TerrariaMod[];
  own: Array<{ file: string; name: string | null; version: string | null; enabled: boolean }>;
  task: { step: 'check' | 'download' | 'install'; names: string[] } | null;
}

export interface TerrariaModsChange {
  mods: Array<{ name: string; displayName: string; version: string }>;
  unchecked: string[];
}

export const terrariaModsApi = {
  list: (id: string, signal?: AbortSignal): Promise<TerrariaModsView> => request(`${server(id)}/terraria-mods`, signal === undefined ? {} : { signal }),
  install: (id: string, item: string): Promise<TerrariaModsChange> => request(`${server(id)}/terraria-mods`, { method: 'POST', body: { item } }),
  updates: (id: string): Promise<{ updates: string[]; gone: string[] }> => request(`${server(id)}/terraria-mods/updates`),
  // without a name: every mod that has an update
  update: (id: string, name?: string): Promise<TerrariaModsChange> => request(`${server(id)}/terraria-mods/update`, { method: 'POST', body: name === undefined ? {} : { name } }),
  setEnabled: (id: string, name: string, enabled: boolean): Promise<{ changed: string[] }> => request(`${server(id)}/terraria-mods/${enc(name)}`, { method: 'PATCH', body: { enabled } }),
  remove: (id: string, name: string): Promise<{ removed: string }> => request(`${server(id)}/terraria-mods/${enc(name)}`, { method: 'DELETE' }),
};

export interface ConsoleLineView {
  seq: number;
  time: number;
  text: string;
  stream: string;
}

export const consoleApi = {
  history: (id: string, limit: number, signal?: AbortSignal): Promise<{ lines: ConsoleLineView[] }> =>
    request(`${server(id)}/console/history`, { query: { limit }, ...(signal === undefined ? {} : { signal }) }),
};

export interface CustomModView {
  id: string;
  name: string;
  location: string;
  sizeBytes: number;
  active: boolean | null;
}

export interface CustomModsList {
  supported: boolean;
  accept: string;
  mods: CustomModView[];
}

export const customModsApi = {
  list: (id: string, signal?: AbortSignal): Promise<CustomModsList> => request(`${server(id)}/custom-mods`, signal === undefined ? {} : { signal }),
  remove: (id: string, modId: string): Promise<CustomModsList> => request(`${server(id)}/custom-mods/${enc(modId)}`, { method: 'DELETE' }),
};

export const ficsitApi = {
  list: (id: string, signal?: AbortSignal): Promise<{ mods: FicsitMod[]; gameBuild: number | null }> => request(`${server(id)}/ficsit/mods`, signal === undefined ? {} : { signal }),
  search: (id: string, query: string, offset: number, signal?: AbortSignal): Promise<{ hits: FicsitHit[]; total: number; offset: number; limit: number }> =>
    request(`${server(id)}/ficsit/search`, { query: { query, offset }, ...(signal === undefined ? {} : { signal }) }),
  install: (id: string, reference: string): Promise<{ installed: FicsitMod[] }> => request(`${server(id)}/ficsit/mods`, { method: 'POST', body: { reference } }),
  remove: (id: string, reference: string): Promise<{ removed: string }> => request(`${server(id)}/ficsit/mods/${enc(reference)}`, { method: 'DELETE' }),
};

export const satisfactoryApi = {
  access: (id: string, signal?: AbortSignal): Promise<SatisfactoryAccess> => request(`${server(id)}/satisfactory/access`, signal === undefined ? {} : { signal }),
  claim: (id: string, input: { adminPassword: string; password?: string }): Promise<SatisfactoryClaimResult> => request(`${server(id)}/satisfactory/claim`, { method: 'POST', body: input }),
  // null removes the player password
  setPassword: (id: string, input: { adminPassword: string; password: string | null }): Promise<SatisfactoryAccess> => request(`${server(id)}/satisfactory/password`, { method: 'PUT', body: input }),
  checkPassword: (id: string, password: string): Promise<SatisfactoryAccess> => request(`${server(id)}/satisfactory/password/check`, { method: 'POST', body: { password } }),
};

export interface GamePlayersView {
  online: string[];
  count: number | null;
  actions: Array<{ id: string; label: string; confirm: boolean }>;
  running: boolean;
}

export const gamePlayersApi = {
  get: (id: string, signal?: AbortSignal): Promise<GamePlayersView> => request(`${server(id)}/game-players`, signal === undefined ? {} : { signal }),
  act: (id: string, action: string, name: string): Promise<{ sent: string }> => request(`${server(id)}/game-players/${enc(action)}`, { method: 'POST', body: { name } }),
};

export const arkModsApi = {
  get: (id: string, signal?: AbortSignal): Promise<{ mods: WorkshopItem[]; detailsError: string | null }> => request(`${server(id)}/ark-mods`, signal === undefined ? {} : { signal }),
  save: (id: string, mods: string[]): Promise<{ mods: WorkshopItem[]; detailsError: string | null }> => request(`${server(id)}/ark-mods`, { method: 'PUT', body: { mods } }),
  lookup: async (query: string): Promise<WorkshopItem> => (await request<{ item: WorkshopItem }>('/api/ark/workshop/lookup', { query: { q: query } })).item,
};

export const backupsApi = {
  list: (id: string, signal?: AbortSignal): Promise<BackupListView> => request(`${server(id)}/backups`, signal === undefined ? {} : { signal }),
  // restart: a running server of a game without a save command may be stopped for the backup and started again
  create: async (id: string, includeConfig?: boolean, restart?: boolean, note?: string): Promise<BackupView> =>
    (
      await request<{ backup: BackupView }>(`${server(id)}/backups`, {
        method: 'POST',
        body: {
          ...(includeConfig === undefined ? {} : { includeConfig }),
          ...(restart === true ? { restart } : {}),
          ...(note === undefined || note.trim() === '' ? {} : { note: note.trim() }),
        },
      })
    ).backup,
  updateNote: async (id: string, backupId: string, note: string | null): Promise<BackupView> =>
    (await request<{ backup: BackupView }>(`${server(id)}/backups/${enc(backupId)}`, { method: 'PATCH', body: { note } })).backup,
  remove: (id: string, backupId: string): Promise<{ deleted: true }> => request(`${server(id)}/backups/${enc(backupId)}`, { method: 'DELETE' }),
  restore: (id: string, backupId: string): Promise<RestoreView> => request(`${server(id)}/backups/${enc(backupId)}/restore`, { method: 'POST' }),
  setSchedule: async (id: string, schedule: Partial<BackupSchedule>): Promise<BackupSchedule> =>
    (await request<{ schedule: BackupSchedule }>(`${server(id)}/backups/schedule`, { method: 'PATCH', body: schedule })).schedule,
  // runs in the background; the list shows how it goes
  check: async (id: string, backupId: string): Promise<BackupView> => (await request<{ backup: BackupView }>(`${server(id)}/backups/${enc(backupId)}/verify`, { method: 'POST' })).backup,
  // a plain link: the browser sends the session cookie, so the download works with and without a login
  downloadUrl: (id: string, backupId: string): string => `${server(id)}/backups/${enc(backupId)}/download`,
};

const players = (id: string): string => `${server(id)}/players`;

// Every change answers the whole PlayersView after the change
export const playersApi = {
  get: (id: string, signal?: AbortSignal): Promise<PlayersView> => request(players(id), signal === undefined ? {} : { signal }),
  addWhitelist: (id: string, name: string): Promise<PlayersView> => request(`${players(id)}/whitelist`, { method: 'POST', body: { name } }),
  removeWhitelist: (id: string, name: string): Promise<PlayersView> => request(`${players(id)}/whitelist/${enc(name)}`, { method: 'DELETE' }),
  addOp: (id: string, input: OpInput): Promise<PlayersView> => request(`${players(id)}/ops`, { method: 'POST', body: input }),
  removeOp: (id: string, name: string): Promise<PlayersView> => request(`${players(id)}/ops/${enc(name)}`, { method: 'DELETE' }),
  ban: (id: string, name: string, reason?: string): Promise<PlayersView> =>
    request(`${players(id)}/banned-players`, { method: 'POST', body: reason === undefined || reason === '' ? { name } : { name, reason } }),
  unban: (id: string, name: string): Promise<PlayersView> => request(`${players(id)}/banned-players/${enc(name)}`, { method: 'DELETE' }),
  banIp: (id: string, ip: string, reason?: string): Promise<PlayersView> =>
    request(`${players(id)}/banned-ips`, { method: 'POST', body: reason === undefined || reason === '' ? { ip } : { ip, reason } }),
  unbanIp: (id: string, ip: string): Promise<PlayersView> => request(`${players(id)}/banned-ips/${enc(ip)}`, { method: 'DELETE' }),
  setWhitelistEnabled: (id: string, enabled: boolean): Promise<PlayersView> => request(`${players(id)}/whitelist-enabled`, { method: 'POST', body: { enabled } }),
};

export const propertiesApi = {
  catalog: async (signal?: AbortSignal): Promise<PropertyCatalogEntry[]> =>
    (await request<{ catalog: PropertyCatalogEntry[] }>('/api/properties/catalog', signal === undefined ? {} : { signal })).catalog,
  setEntries: (id: string, patch: PropertiesEntriesPatch): Promise<PropertiesEntriesResult> => request(`${server(id)}/properties/entries`, { method: 'PUT', body: patch }),
};
