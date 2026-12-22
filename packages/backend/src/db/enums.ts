export const LOADERS = ['vanilla', 'fabric', 'neoforge', 'forge', 'paper'] as const;
export const INSTALL_STATES = ['pending', 'installing', 'installed', 'failed'] as const;
export const MOD_SOURCES = ['modrinth', 'curseforge', 'manual'] as const;
export const DEPENDENCY_TYPES = ['required', 'optional', 'incompatible', 'embedded'] as const;
export const UPDATE_STATUSES = ['success', 'failed', 'rolled_back'] as const;
export const BACKUP_KINDS = ['manual', 'auto', 'safety'] as const;
export const BACKUP_STATUSES = ['running', 'ok', 'failed'] as const;

export type Loader = (typeof LOADERS)[number];
export type InstallState = (typeof INSTALL_STATES)[number];
export type ModSource = (typeof MOD_SOURCES)[number];
export type DependencyType = (typeof DEPENDENCY_TYPES)[number];
export type UpdateStatus = (typeof UPDATE_STATUSES)[number];
export type BackupKind = (typeof BACKUP_KINDS)[number];
export type BackupStatus = (typeof BACKUP_STATUSES)[number];
// result of trying a backup out: broken = the archive itself is at fault, failed = the check could not be made
export const BACKUP_CHECK_STATES = ['ok', 'broken', 'failed'] as const;
export type BackupCheckState = (typeof BACKUP_CHECK_STATES)[number];

// outcome of an update of WorldFoundry itself
export const SELF_UPDATE_RESULTS = ['success', 'failed', 'rolled_back', 'cancelled'] as const;
// what an account of a friend may do: operators manage their servers, guests only start, stop and restart them
export const MEMBER_ROLES = ['operator', 'guest'] as const;
export type MemberRole = (typeof MEMBER_ROLES)[number];
export type SelfUpdateResult = (typeof SELF_UPDATE_RESULTS)[number];

// the copy of a backup on the backup target
export const OFFSITE_STATES = ['pending', 'copied', 'failed'] as const;
export type OffsiteState = (typeof OFFSITE_STATES)[number];
