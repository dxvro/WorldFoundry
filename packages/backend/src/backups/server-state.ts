import type { BackupWhileRunning } from '../contract.js';
import { AppError } from '../http/errors.js';
import type { ProcessManager } from '../process/manager.js';
import type { BackupLayout } from './world.js';

// What the state of a server allows: a backup while it runs, a restore only while it is stopped

export const BUSY_STATES: ReadonlySet<string> = new Set(['preparing', 'starting', 'stopping']);

export function whileRunningOf(layout: Pick<BackupLayout, 'live' | 'saveCommand'>): BackupWhileRunning {
  if (layout.live) return 'pause';
  return layout.saveCommand === undefined ? 'restart' : 'save';
}

export const needsStop = (): AppError =>
  new AppError(409, 'BACKUP_NEEDS_STOP', 'This game has no save command: the server has to restart for a backup. Stop it first, or allow the short restart.');

export function assertStopped(manager: ProcessManager, serverId: string): void {
  if (manager.isRunning(serverId)) {
    throw new AppError(409, 'SERVER_RUNNING', 'The server is running. Please stop it first before restoring a backup.');
  }
}
