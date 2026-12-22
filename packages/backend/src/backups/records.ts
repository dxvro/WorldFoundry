import { and, desc, eq, type SQL } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { z } from 'zod';
import type { BackupDto } from '../contract.js';
import type { Db } from '../db/client.js';
import type { BackupKind } from '../db/enums.js';
import { backups, servers, type Backup, type Server } from '../db/schema.js';
import type { EventBus } from '../events/bus.js';
import { AppError } from '../http/errors.js';
import { parseRef, refOf, serializeRef, textOf, type Msg, type Text } from '../messages.js';
import { rethrowFsError } from '../mods/fs-errors.js';
import type { BackupPaths } from './paths.js';

const notFound = (): AppError => new AppError(404, 'BACKUP_NOT_FOUND', 'The backup was not found.');
const serverNotFound = (): AppError => new AppError(404, 'SERVER_NOT_FOUND', 'The server was not found.');

function parseWorlds(raw: string): string[] {
  try {
    const parsed = z.array(z.string()).safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

export const toBackupDto = (row: Backup): BackupDto => {
  const { noteRef, errorRef, ...rest } = row;
  return { ...rest, worlds: parseWorlds(row.worlds), noteRef: parseRef(noteRef), errorRef: parseRef(errorRef) };
};

export const failedPatch = (failure: Msg, finishedAt: Date): Partial<Backup> => ({
  status: 'failed',
  error: failure.text,
  errorRef: serializeRef(failure.ref),
  finishedAt,
});

const stamp = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, 'Z').replaceAll(':', '-');

// The recorded backups: their rows, the event of every change, and the archive that goes with a deleted row
export class BackupRecords {
  constructor(
    private readonly db: Db,
    private readonly bus: EventBus,
    private readonly paths: BackupPaths,
  ) {}

  async server(serverId: string): Promise<Server> {
    const row = (await this.db.select().from(servers).where(eq(servers.id, serverId)))[0];
    if (row === undefined) throw serverNotFound();
    return row;
  }

  async get(serverId: string, backupId: string): Promise<Backup> {
    const row = (await this.db.select().from(backups).where(and(eq(backups.id, backupId), eq(backups.serverId, serverId))))[0];
    if (row === undefined) throw notFound();
    return row;
  }

  // newest first
  async list(serverId: string, ...conditions: SQL[]): Promise<Backup[]> {
    return this.db
      .select()
      .from(backups)
      .where(and(eq(backups.serverId, serverId), ...conditions))
      .orderBy(desc(backups.createdAt));
  }

  // when the newest backup that meets the condition was made
  async newestAt(serverId: string, condition: SQL): Promise<Date | null> {
    const last = (
      await this.db
        .select({ createdAt: backups.createdAt })
        .from(backups)
        .where(and(eq(backups.serverId, serverId), condition))
        .orderBy(desc(backups.createdAt))
        .limit(1)
    )[0];
    return last?.createdAt ?? null;
  }

  async insert(server: Server, kind: BackupKind, includeConfig: boolean, note: Text | null, levelName: string): Promise<Backup> {
    const now = new Date();
    const id = randomUUID();
    const row: Backup = {
      id,
      serverId: server.id,
      kind,
      status: 'running',
      fileName: `${stamp(now)}-${kind}-${id.slice(0, 8)}.tar.gz`,
      sizeBytes: 0,
      rawBytes: 0,
      includesConfig: includeConfig,
      levelName,
      worlds: '[]',
      note: note === null ? null : textOf(note),
      noteRef: note === null ? null : serializeRef(refOf(note)),
      error: null,
      errorRef: null,
      createdAt: now,
      finishedAt: null,
      offsiteState: null,
      offsiteError: null,
      offsiteAt: null,
    };
    this.paths.archiveDir(server.id);
    await this.db.transaction((tx) => tx.insert(backups).values(row));
    this.bus.emit({ type: 'backup.changed', serverId: server.id, backupId: id, kind, status: 'running', error: null, errorRef: null });
    return row;
  }

  async settle(row: Backup, patch: Partial<Backup>): Promise<Backup> {
    const next = { ...row, ...patch };
    await this.db.transaction((tx) => tx.update(backups).set(patch).where(eq(backups.id, row.id)));
    this.bus.emit({ type: 'backup.changed', serverId: row.serverId, backupId: row.id, kind: row.kind, status: next.status, error: next.error, errorRef: parseRef(next.errorRef) });
    return next;
  }

  async delete(row: Backup): Promise<void> {
    try {
      await rm(await this.paths.archiveFile(row), { force: true });
    } catch (error) {
      rethrowFsError(error, row.fileName);
    }
    await this.db.transaction((tx) => tx.delete(backups).where(eq(backups.id, row.id)));
    this.bus.emit({ type: 'backup.changed', serverId: row.serverId, backupId: row.id, kind: row.kind, status: 'deleted', error: null, errorRef: null });
  }

  // Replaces or clears the note of an existing backup. Clearing noteRef ensures a user's note
  // (or removing it) cleanly overrides any generated message reference on automatic or safety backups.
  async updateNote(serverId: string, backupId: string, note: string | null): Promise<BackupDto> {
    await this.get(serverId, backupId);
    await this.db.transaction((tx) =>
      tx.update(backups).set({ note, noteRef: null }).where(and(eq(backups.id, backupId), eq(backups.serverId, serverId))),
    );
    const fresh = await this.get(serverId, backupId);
    this.bus.emit({
      type: 'backup.changed',
      serverId: fresh.serverId,
      backupId: fresh.id,
      kind: fresh.kind,
      status: 'updated',
      error: null,
      errorRef: null,
    });
    return toBackupDto(fresh);
  }
}
