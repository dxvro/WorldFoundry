import type { BackupKind, BackupStatus, InstallState } from '../db/enums.js';
import type { Diagnosis } from '../diagnosis/types.js';
import type { MessageRef } from '../messages.js';
import type { RuntimeStatus } from '../process/types.js';
import type { SystemUpdateState } from '../update/types.js';

export type AppEvent =
  | { type: 'server.status'; serverId: string; status: RuntimeStatus }
  | { type: 'server.metrics'; serverId: string; cpuPercent: number | null; rssBytes: number | null }
  | { type: 'server.changed'; serverId: string; reason: 'created' | 'updated' | 'deleted' }
  | { type: 'server.crashed'; serverId: string; exitCode: number | null; lastLines: string[]; lastLinesRefs: Array<MessageRef | null>; diagnosis?: Diagnosis }
  // the server stopped normally (by a person, a schedule or an idle stop; not during application shutdown)
  | { type: 'server.stopped'; serverId: string; exitCode: number | null }
  // after a crash: a restart is due in delaySeconds (attempt 1, 2, ...), or, with attempt null, the server crashed too
  // often and stays down
  | { type: 'server.crash-restart'; serverId: string; attempt: number | null; max: number; delaySeconds: number | null }
  | { type: 'install.state'; serverId: string; installState: InstallState; installError: string | null; installErrorRef: MessageRef | null }
  | { type: 'install.progress'; serverId: string; phase: string; percent: number | null; message: string; messageRef: MessageRef | null }
  // seq is the zero-based line number in install.log, so a reader can merge the file with live events
  | { type: 'install.log'; serverId: string; line: string; seq: number; time: number }
  | {
      type: 'java.install';
      major: number;
      state: 'running' | 'done' | 'failed';
      phase: string;
      percent: number | null;
      message: string;
      messageRef: MessageRef | null;
      error: string | null;
      errorRef: MessageRef | null;
    }
  | { type: 'backup.changed'; serverId: string; backupId: string; kind: BackupKind; status: BackupStatus | 'deleted' | 'updated'; error: string | null; errorRef: MessageRef | null }
  // the application is about to stop for a deliberate restart; urls are the addresses to open afterwards
  | { type: 'system.restarting'; urls: string[] }
  // the free space of the data folder fell below the warning level (once per crossing)
  | { type: 'system.disk-low'; freeBytes: number; totalBytes: number }
  // an address was blocked after too many failed sign-ins
  | { type: 'auth.blocked'; ip: string; minutes: number }
  // a finished backup could not be copied to the backup target
  | { type: 'backup.copy-failed'; serverId: string; backupId: string; error: string }
  // a check found that a backup cannot be restored
  | { type: 'backup.broken'; serverId: string; backupId: string; fileName: string; error: string }
  // the whole state of the self-update (sent on every change; the progress is throttled)
  | { type: 'update.state'; state: SystemUpdateState }
  | {
      type: 'mods.updates';
      serverId: string;
      ok: boolean;
      count: number;
      projects: string[];
      error: string | null;
      errorRef: MessageRef | null;
    };

export type AppEventListener = (event: AppEvent) => void;

export class EventBus {
  private readonly listeners = new Set<AppEventListener>();

  subscribe(listener: AppEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: AppEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // a faulty subscriber must never break the emitter
      }
    }
  }

  get listenerCount(): number {
    return this.listeners.size;
  }
}
