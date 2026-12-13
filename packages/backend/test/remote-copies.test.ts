import { chmod, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { inspectTarGz, writeTarGz, type TarSource } from '../src/archive/tar.js';
import { DATABASE_FOLDER, DirectoryTarget, RcloneTarget, SERVER_INDEX, type RcloneRunner } from '../src/backups/offsite.js';
import { MANIFEST_NAME } from '../src/backups/world.js';
import type { BackupDto, BackupListResponse, DatabaseBackupInfo, RemoteCopies, RemoteFetchJob } from '../src/contract.js';
import { AppError } from '../src/http/errors.js';
import { ServerEnv, scratchDir } from './server-env.js';

let env: ServerEnv | null = null;
afterEach(async () => {
  await env?.close();
  env = null;
});

const COPIES = '/api/system/backup-target/copies';
const world = (e: ServerEnv, id: string, ...parts: string[]): string => path.join(e.serverDir(id), 'world', ...parts);

async function seedWorld(e: ServerEnv, serverId: string, level = 'level-1', port = 25599): Promise<void> {
  await mkdir(world(e, serverId, 'region'), { recursive: true });
  await writeFile(path.join(e.serverDir(serverId), 'server.properties'), `level-name=world\nserver-port=${port}\n`);
  await writeFile(world(e, serverId, 'level.dat'), level);
  await writeFile(world(e, serverId, 'region', 'r.0.0.mca'), 'region-1');
}
const list = async (e: ServerEnv, id: string): Promise<BackupDto[]> => (await e.call<BackupListResponse>('GET', `/api/servers/${id}/backups`)).body.backups;
async function backupNow(e: ServerEnv, serverId: string): Promise<BackupDto> {
  const res = await e.call<{ backup: BackupDto }>('POST', `/api/servers/${serverId}/backups`, {});
  expect(res.status).toBe(202);
  await e.services.backups.idle();
  await e.services.offsite.idle();
  return (await list(e, serverId)).find((entry) => entry.id === res.body.backup.id) as BackupDto;
}
async function withTarget(freeSpace?: () => Promise<number>): Promise<{ e: ServerEnv; nas: string }> {
  const e = await ServerEnv.create({ saveTimings: { saveOffMs: 400, flushMs: 1500, saveOnMs: 400 }, ...(freeSpace === undefined ? {} : { freeSpace }) });
  env = e;
  const nas = await scratchDir('nas-');
  expect((await e.call('PUT', '/api/system/backup-target', { kind: 'directory', target: nas, keepLast: 5 })).status).toBe(200);
  return { e, nas };
}
const copies = async (e: ServerEnv, query = ''): Promise<RemoteCopies> => (await e.call<RemoteCopies>('GET', `${COPIES}${query}`)).body;
async function fetched(e: ServerEnv, body: Record<string, unknown>, route = 'fetch'): Promise<RemoteFetchJob> {
  const res = await e.call<{ job: RemoteFetchJob }>('POST', `${COPIES}/${route}`, body);
  expect(res.status, JSON.stringify(res.body)).toBe(202);
  await e.services.remoteCopies.idle();
  const jobs = (await e.call<{ jobs: RemoteFetchJob[] }>('GET', `${COPIES}/jobs`)).body.jobs;
  return jobs.find((job) => job.id === res.body.job.id) as RemoteFetchJob;
}

describe('bringing backups back from the backup target', () => {
  it('gives a lost file back to its backup, and adds a deleted backup as a manual one that can be restored', async () => {
    const { e, nas } = await withTarget();
    const server = await e.addServer();
    await seedWorld(e, server.id);
    const first = await backupNow(e, server.id);
    const file = path.join(e.services.backups.directory, server.id, first.fileName);
    const original = await readFile(file);
    expect((await copies(e, `?serverId=${server.id}`)).servers).toMatchObject([{ id: server.id, name: server.name, exists: true, archives: [{ name: first.fileName, kind: 'manual', local: true, sizeBytes: original.length }] }]);
    expect((await e.call('POST', `${COPIES}/fetch`, { serverId: server.id, name: first.fileName })).body).toMatchObject({ error: { code: 'BACKUP_COPY_PRESENT' } });

    // the file is lost, the row is not
    await rm(file);
    expect((await copies(e)).servers[0]?.archives[0]?.local).toBe(false);
    expect(await fetched(e, { serverId: server.id, name: first.fileName })).toMatchObject({ status: 'done', backupId: first.id });
    expect(await readFile(file)).toEqual(original);
    expect(await list(e, server.id)).toHaveLength(1);

    // the backup was deleted here: it comes back as a manual one, which the schedule never deletes
    await e.call('DELETE', `/api/servers/${server.id}/backups/${first.id}`);
    const job = await fetched(e, { serverId: server.id, name: first.fileName });
    expect(job).toMatchObject({ status: 'done', error: null });
    const back = (await list(e, server.id))[0] as BackupDto;
    expect(back).toMatchObject({ id: job.backupId, kind: 'manual', status: 'ok', offsiteState: 'copied', fileName: first.fileName, worlds: ['world'], levelName: 'world', includesConfig: first.includesConfig, note: 'Brought back from the backup target.' });
    expect(Math.abs(new Date(back.createdAt).getTime() - new Date(first.createdAt).getTime())).toBeLessThan(1000);

    await writeFile(world(e, server.id, 'level.dat'), 'changed');
    expect((await e.call('POST', `/api/servers/${server.id}/backups/${back.id}/restore`)).status).toBe(200);
    expect(await readFile(world(e, server.id, 'level.dat'), 'utf8')).toBe('level-1');
    expect((await readdir(path.join(e.services.backups.directory, server.id))).filter((name) => name.includes('.part'))).toEqual([]);
    expect(await readdir(nas)).toContain(SERVER_INDEX);
  });

  it('shows the copies of a deleted server with its name and gives them to another server of the same game', async () => {
    const { e } = await withTarget();
    const old = await e.addServer({ name: 'Old World' });
    await seedWorld(e, old.id, 'from the old server');
    const backup = await backupNow(e, old.id);
    expect((await e.call('DELETE', `/api/servers/${old.id}?confirm=true&backups=delete`)).status).toBe(200);
    const next = await e.addServer({ name: 'New World' });
    await seedWorld(e, next.id, 'new');
    expect((await copies(e)).servers).toMatchObject([{ id: old.id, name: 'Old World', game: 'minecraft', exists: false, archives: [{ local: false }] }]);

    expect((await e.call('POST', `${COPIES}/fetch`, { serverId: old.id, name: backup.fileName })).status).toBe(404);
    const other = await e.addServer({ id: 'srv-valheim', name: 'Midgard', game: 'valheim', gameSettings: JSON.stringify({ world: 'M', password: 'secret1', public: false, crossplay: false }) });
    expect((await e.call('POST', `${COPIES}/fetch`, { serverId: old.id, name: backup.fileName, targetServerId: other.id })).body).toMatchObject({ error: { code: 'BACKUP_OTHER_GAME' } });

    const job = await fetched(e, { serverId: old.id, name: backup.fileName, targetServerId: next.id });
    expect(job).toMatchObject({ status: 'done', serverId: next.id });
    expect((await list(e, next.id))[0]?.note).toBe('Brought back from the backup target; made on the server Old World.');
    expect((await e.call('POST', `/api/servers/${next.id}/backups/${job.backupId}/restore`)).status).toBe(200);
    expect(await readFile(world(e, next.id, 'level.dat'), 'utf8')).toBe('from the old server');
  });

  it('lists and fetches only files WorldFoundry wrote, and refuses archives that are not what they seem', async () => {
    const { e, nas } = await withTarget();
    const server = await e.addServer();
    await seedWorld(e, server.id);
    const folder = path.join(nas, server.id);
    await mkdir(folder, { recursive: true });
    const name = (n: number): string => `2026-01-0${n}T03-00-00Z-auto-0000000${n}.tar.gz`;
    const entry = (file: string, text: string): TarSource => ({ kind: 'bytes', name: file, data: Buffer.from(text), mtimeMs: 0, mode: 0o644 });
    const manifest = (extra: Record<string, unknown> = {}): TarSource => entry(MANIFEST_NAME, JSON.stringify({ format: 1, levelName: 'world', worlds: ['world'], configItems: [], ...extra }));
    await writeFile(path.join(folder, name(1)), 'not a gzip file');
    await writeTarGz(path.join(folder, name(2)), [manifest(), entry('world/level.dat', 'x'), entry('run.sh', 'evil')]);
    await writeTarGz(path.join(folder, name(3)), [entry('world/level.dat', 'x')]);
    await writeTarGz(path.join(folder, name(4)), [manifest({ game: 'valheim' }), entry('world/level.dat', 'x')]);
    await writeTarGz(path.join(folder, name(5)), [manifest(), entry('world/level.dat', 'x')]);
    await writeFile(path.join(folder, 'notes.tar.gz'), 'mine');
    if (process.platform !== 'win32') await symlink('/etc/passwd', path.join(folder, name(6)));

    expect((await copies(e)).servers[0]?.archives.map((archive) => archive.name)).toEqual([name(5), name(4), name(3), name(2), name(1)]);
    expect(await fetched(e, { serverId: server.id, name: name(1) })).toMatchObject({ status: 'failed', backupId: null });
    expect((await fetched(e, { serverId: server.id, name: name(2) })).error).toContain('unexpected files');
    expect((await fetched(e, { serverId: server.id, name: name(3) })).error).toContain('valid description');
    expect((await fetched(e, { serverId: server.id, name: name(4) })).error).toContain('another game');
    // an archive from before the game was noted in it
    expect((await fetched(e, { serverId: server.id, name: name(5) })).status).toBe('done');
    expect((await e.call('POST', `${COPIES}/fetch`, { serverId: server.id, name: name(6) })).status).toBe(404);
    for (const body of [{ serverId: '..', name: name(5) }, { serverId: server.id, name: '../x.tar.gz' }, { serverId: server.id, name: 'notes.tar.gz' }]) {
      expect((await e.call('POST', `${COPIES}/fetch`, body)).status).toBe(400);
    }
    expect((await readdir(path.join(e.services.backups.directory, server.id))).sort()).toEqual([name(5)]);
  });

  it('says when no target is set up, the share is away or the disk is full, and fetches one at a time', async () => {
    let free = 10 * 1024 ** 3;
    const { e, nas } = await withTarget(async () => free);
    const server = await e.addServer();
    await seedWorld(e, server.id);
    const backup = await backupNow(e, server.id);
    await e.call('DELETE', `/api/servers/${server.id}/backups/${backup.id}`);
    const body = { serverId: server.id, name: backup.fileName };
    free = 1000;
    expect((await e.call('POST', `${COPIES}/fetch`, body)).status).toBe(507);
    free = 10 * 1024 ** 3;
    const answers = await Promise.all([e.call('POST', `${COPIES}/fetch`, body), e.call('POST', `${COPIES}/fetch`, body)]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([202, 409]);
    await e.services.remoteCopies.idle();
    await rm(path.join(nas, '.worldfoundry-backups'));
    expect((await e.call('GET', COPIES)).body).toMatchObject({ error: { code: 'BACKUP_TARGET_UNAVAILABLE' } });
    await e.call('DELETE', '/api/system/backup-target');
    expect((await e.call('GET', COPIES)).body).toMatchObject({ error: { code: 'BACKUP_TARGET_NONE' } });
  });

  it('puts a copy of the database next to the daily ones without touching the one in use', async () => {
    const { e, nas } = await withTarget();
    const info = (await e.call<DatabaseBackupInfo>('POST', '/api/system/database-backup')).body;
    const name = info.files[0]?.name as string;
    expect((await copies(e)).databases).toMatchObject([{ name, localFile: path.join(info.directory, name) }]);
    await rm(path.join(info.directory, name));
    const job = await fetched(e, { name }, 'database');
    expect(job).toMatchObject({ status: 'done', serverId: null, localFile: path.join(info.directory, `fetched-${name}`) });
    expect(await readFile(job.localFile as string)).toEqual(await readFile(path.join(nas, DATABASE_FOLDER, name)));
    expect((await e.call('POST', `${COPIES}/database`, { name })).body).toMatchObject({ error: { code: 'BACKUP_COPY_PRESENT' } });

    const fake = 'worldfoundry-2026-01-01T00-00-00Z.db';
    await writeFile(path.join(nas, DATABASE_FOLDER, fake), 'no database');
    expect(await fetched(e, { name: fake }, 'database')).toMatchObject({ status: 'failed', localFile: null, errorRef: { key: 'BACKUP_DATABASE_INVALID' } });
    expect(await readdir(info.directory)).toEqual([`fetched-${name}`]);
  });

  it('starts nothing when WorldFoundry shuts down while the target is asked', async () => {
    const { e } = await withTarget();
    const server = await e.addServer();
    await seedWorld(e, server.id);
    const backup = await backupNow(e, server.id);
    await e.call('DELETE', `/api/servers/${server.id}/backups/${backup.id}`);
    const service = e.services.remoteCopies;
    const open = e.services.offsite.open.bind(e.services.offsite);
    const opened = vi.spyOn(e.services.offsite, 'open').mockImplementation(async () => {
      const driver = await open();
      await service.shutdown();
      return driver;
    });
    await expect(service.fetchBackup({ serverId: server.id, name: backup.fileName })).rejects.toMatchObject({ code: 'SHUTTING_DOWN' });
    opened.mockRestore();
    expect(await service.listJobs()).toEqual([]);
    expect(await list(e, server.id)).toEqual([]);
  });

  it('keeps a fetched old backup when automatic backups are pruned', async () => {
    const { e } = await withTarget();
    const server = await e.addServer();
    await seedWorld(e, server.id);
    const backup = await backupNow(e, server.id);
    await e.call('DELETE', `/api/servers/${server.id}/backups/${backup.id}`);
    const job = await fetched(e, { serverId: server.id, name: backup.fileName });
    expect((await e.call('PATCH', `/api/servers/${server.id}/backups/schedule`, { keepLast: 1 })).status).toBe(200);
    await e.services.backups.pruneAutomatic(server.id);
    expect((await list(e, server.id)).map((entry) => entry.id)).toEqual([job.backupId]);
  });
});

describe('the target drivers', () => {
  it('rclone: lists folders with one call and copies a file back', async () => {
    const calls: string[][] = [];
    const run: RcloneRunner = async (args) => {
      calls.push(args);
      if (args[0] === 'copyto' && args[1]?.includes('gone') === true) throw new AppError(502, 'RCLONE_FAILED', 'rclone failed: object not found');
      if (args[0] === 'copyto') await writeFile(args[2] as string, 'data');
      return args[0] === 'lsjson' ? JSON.stringify([{ Path: 'srv/a.tar.gz', Name: 'a.tar.gz', Size: 5 }, { Path: 'root.txt', Name: 'root.txt', Size: 1 }]) : '';
    };
    const target = new RcloneTarget('cloud:wf', run);
    expect(await target.files()).toEqual([{ folder: 'srv', name: 'a.tar.gz', sizeBytes: 5 }]);
    const local = path.join(await scratchDir('rclone-'), 'a.part');
    await target.get('srv', 'a.tar.gz', local);
    expect(await readFile(local, 'utf8')).toBe('data');
    await expect(target.get('srv', 'gone.tar.gz', local)).rejects.toMatchObject({ code: 'BACKUP_COPY_MISSING' });
    expect(calls.map((args) => args.at(-1))).toEqual(['cloud:wf', local, local]);
    expect(calls[0]).toContain('--recursive');
    expect(calls[1]?.[1]).toBe('cloud:wf/srv/a.tar.gz');
  });

  it('rclone: says when the list cannot be read', async () => {
    await expect(new RcloneTarget('cloud:wf', async () => 'NOTICE: no json').files()).rejects.toMatchObject({ code: 'RCLONE_FAILED' });
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a folder: skips what the system keeps there', async () => {
    const root = await scratchDir('nas-');
    for (const name of ['srv', 'lost+found', 'private']) {
      await mkdir(path.join(root, name));
      await writeFile(path.join(root, name, 'a'), 'x');
    }
    for (const name of ['lost+found', 'private']) await chmod(path.join(root, name), 0);
    try {
      expect(await new DirectoryTarget(root).files()).toEqual([{ folder: 'srv', name: 'a', sizeBytes: 1 }]);
      // asked for this one folder, the reason is said
      await expect(new DirectoryTarget(root).files('private')).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      for (const name of ['lost+found', 'private']) await chmod(path.join(root, name), 0o700);
    }
  });

  it('a folder: stops when it is aborted', async () => {
    const root = await scratchDir('nas-');
    await mkdir(path.join(root, 'srv'));
    await writeFile(path.join(root, 'srv', 'a'), Buffer.alloc(1024 * 1024));
    await expect(new DirectoryTarget(root).get('srv', 'a', path.join(root, 'out'), AbortSignal.abort())).rejects.toThrow();
  });

  it('inspectTarGz measures an archive and stops at its limits', async () => {
    const file = path.join(await scratchDir('tar-'), 'a.tar.gz');
    await writeTarGz(file, [{ kind: 'bytes', name: 'info.json', data: Buffer.from('{}'), mtimeMs: 0, mode: 0o644 }, { kind: 'bytes', name: `${'long/'.repeat(40)}x`, data: Buffer.alloc(3000), mtimeMs: 0, mode: 0o644 }]);
    const limits = { file: 'info.json', maxFileBytes: 10, maxBytes: 10_000, maxEntries: 10 };
    expect(await inspectTarGz(file, limits)).toEqual({ bytes: 3002, topLevel: ['info.json', 'long'], file: Buffer.from('{}') });
    await expect(inspectTarGz(file, { ...limits, maxBytes: 3001 })).rejects.toMatchObject({ code: 'ARCHIVE_TOO_LARGE' });
    await expect(inspectTarGz(file, { ...limits, maxFileBytes: 1 })).rejects.toBeInstanceOf(AppError);
    // a flood of entries for the folder itself counts as well
    const flood = path.join(path.dirname(file), 'b.tar.gz');
    await writeTarGz(flood, Array.from({ length: 40 }, () => ({ kind: 'dir' as const, name: './', mtimeMs: 0, mode: 0o755 })));
    await expect(inspectTarGz(flood, limits)).rejects.toMatchObject({ code: 'ARCHIVE_TOO_LARGE' });
  });
});
