import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { BackupTargetSchema, SAFE_FOLDER, type OffsiteService } from '../../backups/offsite.js';
import { FetchCopySchema, FetchDatabaseSchema, type RemoteCopiesService } from '../../backups/copies.js';
import type { BackupTargetView, DatabaseBackupInfo, RemoteCopies, RemoteFetchJob } from '../../contract.js';

const copiesQuery = z.object({ serverId: z.string().regex(SAFE_FOLDER).optional() });

// Owner only (not listed for operators): where copies of the backups go
export function registerBackupTargetRoutes(app: FastifyInstance, offsite: OffsiteService, copies: RemoteCopiesService): void {
  app.get('/api/system/backup-target', async (): Promise<BackupTargetView> => offsite.view());

  // sets the target up (writes its marker) and copies every backup that has no copy there yet
  app.put('/api/system/backup-target', async (request): Promise<BackupTargetView> => offsite.setTarget(BackupTargetSchema.parse(request.body ?? {})));

  // no more copies; the copies already made stay where they are
  app.delete('/api/system/backup-target', async (): Promise<BackupTargetView> => offsite.setTarget(null));

  // copies again what failed or is missing
  app.post('/api/system/backup-target/sync', async () => ({ queued: await offsite.syncMissing() }));

  // what is on the target, of all servers or of one, and bringing it back
  app.get('/api/system/backup-target/copies', async (request): Promise<RemoteCopies> => copies.list(copiesQuery.parse(request.query).serverId));
  app.get('/api/system/backup-target/copies/jobs', async (): Promise<{ jobs: RemoteFetchJob[] }> => ({ jobs: await copies.listJobs() }));
  app.post('/api/system/backup-target/copies/fetch', async (request, reply) => reply.status(202).send({ job: await copies.fetchBackup(FetchCopySchema.parse(request.body)) }));
  app.post('/api/system/backup-target/copies/database', async (request, reply) => reply.status(202).send({ job: await copies.fetchDatabase(FetchDatabaseSchema.parse(request.body).name) }));

  // a copy of the WorldFoundry database now (otherwise once a day)
  app.post('/api/system/database-backup', async (): Promise<DatabaseBackupInfo> => offsite.backupDatabase());
}
