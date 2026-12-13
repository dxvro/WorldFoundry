// Types of the modpack API. Free of Node imports: the frontend reads them through contract.ts.
import type { Loader } from '../db/enums.js';
import type { MessageRef } from '../messages.js';

// What a server remembers about the pack it was created from (servers.modpack, as JSON)
export interface ModpackRef {
  projectId: string;
  versionId: string;
  title: string;
  versionNumber: string;
  iconUrl: string | null;
}

export interface ModpackHit {
  projectId: string;
  slug: string;
  title: string;
  description: string;
  author: string;
  downloads: number;
  iconUrl: string | null;
  categories: string[];
}

export interface ModpackSearchResponse {
  hits: ModpackHit[];
  totalHits: number;
}

export interface ModpackVersionDto {
  id: string;
  name: string;
  versionNumber: string;
  versionType: string;
  datePublished: string;
  gameVersions: string[];
  loaders: string[];
  // false when WorldFoundry cannot run the loader of this version (Quilt)
  supported: boolean;
}

export interface ServerModpackVersionsResponse {
  modpack: ModpackRef;
  installedVersionId: string;
  versions: ModpackVersionDto[];
  hasNewer: boolean;
  latestVersion: ModpackVersionDto | null;
}

export interface ModpackModChange {
  name: string;
  fileName: string;
  oldFileName: string | null;
  // true when the mod is disabled on disk and stays disabled in its new version
  disabled: boolean;
}

export interface ModpackKeptFilePreview {
  path: string;
  // true when the new pack ships a different file and <path>.new will be written next to the user's file
  writesNew: boolean;
}

export interface ModpackUpdatePreview {
  projectId: string;
  title: string;
  fromVersionId: string;
  fromVersionNumber: string;
  toVersionId: string;
  toVersionNumber: string;
  currentMcVersion: string;
  targetMcVersion: string;
  currentLoader: Loader;
  targetLoader: Loader;
  currentLoaderVersion: string | null;
  targetLoaderVersion: string | null;
  loaderChanged: boolean;
  worldVersion: string | null;
  worldOrder: 'older' | 'same' | 'newer' | 'unknown';
  modsAdded: ModpackModChange[];
  modsUpdated: ModpackModChange[];
  modsRemoved: ModpackModChange[];
  modsSkippedRemovedByUser: ModpackModChange[];
  filesToReplace: number;
  filesToAdd: number;
  filesToRemove: number;
  keptUserFiles: ModpackKeptFilePreview[];
  rebuiltManifest: boolean;
}

export type ModpackUpdatePhase = 'prepare' | 'download' | 'backup' | 'apply' | 'install';

export interface ModpackUpdateProgress {
  done: number;
  total: number;
}

export interface ModpackUpdateResult {
  serverId: string;
  fromVersionId: string;
  fromVersionNumber: string;
  toVersionId: string;
  toVersionNumber: string;
  loaderChanged: boolean;
  safetyBackupId: string | null;
  modsAdded: ModpackModChange[];
  modsUpdated: ModpackModChange[];
  modsRemoved: ModpackModChange[];
  modsSkippedRemovedByUser: ModpackModChange[];
  keptUserFiles: string[];
  newFiles: string[];
  warnings: string[];
  warningRefs: MessageRef[];
}

export interface ModpackUpdateJob {
  serverId: string;
  status: 'running' | 'done' | 'failed';
  phase: ModpackUpdatePhase;
  progress: ModpackUpdateProgress | null;
  result: ModpackUpdateResult | null;
  error: string | null;
  errorRef: MessageRef | null;
  rolledBack: boolean;
}
