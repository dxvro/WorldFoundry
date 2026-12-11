import type { FastifyInstance } from 'fastify';
import { BackupTargetSchema, type OffsiteService } from '../../backups/offsite.js';
import type { BackupTargetView, DatabaseBackupInfo } from '../../contract.js';

// Owner only (not listed for operators): where copies of the backups go
export function registerBackupTargetRoutes(app: FastifyInstance, offsite: OffsiteService): void {
  app.get('/api/system/backup-target', async (): Promise<BackupTargetView> => offsite.view());

  // sets the target up (writes its marker) and copies every backup that has no copy there yet
  app.put('/api/system/backup-target', async (request): Promise<BackupTargetView> => offsite.setTarget(BackupTargetSchema.parse(request.body ?? {})));

  // no more copies; the copies already made stay where they are
  app.delete('/api/system/backup-target', async (): Promise<BackupTargetView> => offsite.setTarget(null));

  // copies again what failed or is missing
  app.post('/api/system/backup-target/sync', async () => ({ queued: await offsite.syncMissing() }));

  // a copy of the WorldFoundry database now (otherwise once a day)
  app.post('/api/system/database-backup', async (): Promise<DatabaseBackupInfo> => offsite.backupDatabase());
}
