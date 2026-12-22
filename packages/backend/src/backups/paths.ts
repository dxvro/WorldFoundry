import path from 'node:path';
import type { Backup } from '../db/schema.js';
import { AppError } from '../http/errors.js';

const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;
const SAFE_ARCHIVE = /^[A-Za-z0-9._-]{1,200}\.tar\.gz$/;

// Where the servers and their backup archives lie
export class BackupPaths {
  constructor(
    readonly serversDir: string,
    readonly backupsDir: string,
  ) {}

  serverDir(serverId: string): string {
    return path.join(this.serversDir, serverId);
  }

  archiveDir(serverId: string): string {
    if (!SAFE_ID.test(serverId)) throw new AppError(400, 'VALIDATION_ERROR', 'The server ID is invalid.');
    return path.join(this.backupsDir, serverId);
  }

  // the only way to a backup file: names from the database are checked again before they touch the disk
  async archiveFile(row: Pick<Backup, 'serverId' | 'fileName'>): Promise<string> {
    if (!SAFE_ARCHIVE.test(row.fileName)) throw new AppError(409, 'BACKUP_PATH_UNSAFE', 'The file name of the backup is invalid.');
    const dir = this.archiveDir(row.serverId);
    const file = path.join(dir, row.fileName);
    if (path.dirname(file) !== dir) throw new AppError(409, 'BACKUP_PATH_UNSAFE', 'The file name of the backup is invalid.');
    return file;
  }
}
