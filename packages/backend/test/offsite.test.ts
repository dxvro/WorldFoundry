import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DATABASE_FOLDER, RcloneTarget, TARGET_MARKER, type RcloneRunner } from '../src/backups/offsite.js';
import type { BackupDto, BackupListResponse, BackupTargetView, DatabaseBackupInfo } from '../src/contract.js';
import { ServerEnv, scratchDir } from './server-env.js';

let env: ServerEnv | null = null;
afterEach(async () => {
  await env?.close();
  env = null;
});

const SMALL_TIMINGS = { saveOffMs: 400, flushMs: 1500, saveOnMs: 400 };

async function seedWorld(e: ServerEnv, serverId: string): Promise<void> {
  const write = async (relative: string, content: string): Promise<void> => {
    const file = path.join(e.serverDir(serverId), ...relative.split('/'));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  };
  await write('server.properties', 'level-name=world\nserver-port=25599\n');
  await write('world/level.dat', 'level-1');
  await write('world/region/r.0.0.mca', 'region-1');
}

async function backupNow(e: ServerEnv, serverId: string): Promise<BackupDto> {
  const res = await e.call<{ backup: BackupDto }>('POST', `/api/servers/${serverId}/backups`, {});
  expect(res.status).toBe(202);
  await e.services.backups.idle();
  await e.services.offsite.idle();
  const list = await e.call<BackupListResponse>('GET', `/api/servers/${serverId}/backups`);
  return list.body.backups.find((entry) => entry.id === res.body.backup.id) as BackupDto;
}

describe('copies of the backups in a folder', () => {
  it('refuses a folder that does not exist, and sets up one that does', async () => {
    env = await ServerEnv.create({ saveTimings: SMALL_TIMINGS });
    const missing = path.join(await scratchDir('nas-'), 'not-mounted');
    expect((await env.call('PUT', '/api/system/backup-target', { kind: 'directory', target: missing })).body).toMatchObject({ error: { code: 'BACKUP_TARGET_MISSING' } });
    expect((await env.call('PUT', '/api/system/backup-target', { kind: 'directory', target: 'relative/path' })).body).toMatchObject({ error: { code: 'BACKUP_TARGET_INVALID' } });

    const nas = await scratchDir('nas-');
    const set = await env.call<BackupTargetView>('PUT', '/api/system/backup-target', { kind: 'directory', target: nas, keepLast: 2 });
    expect(set.status).toBe(200);
    expect(set.body.target).toEqual({ kind: 'directory', target: nas, keepLast: 2, database: true });
    expect(set.body.status).toEqual({ reachable: true, error: null });
    expect(await readFile(path.join(nas, TARGET_MARKER), 'utf8')).toContain('WorldFoundry');
  });

  it('copies every finished backup, keeps only the newest ones there, and catches up on earlier backups', async () => {
    env = await ServerEnv.create({ saveTimings: SMALL_TIMINGS });
    const server = await env.addServer();
    await seedWorld(env, server.id);
    // a backup from before the target existed
    const early = await backupNow(env, server.id);
    expect(early.offsiteState).toBeNull();

    const nas = await scratchDir('nas-');
    await env.call('PUT', '/api/system/backup-target', { kind: 'directory', target: nas, keepLast: 2 });
    await env.services.offsite.idle();
    expect(await readdir(path.join(nas, server.id))).toEqual([early.fileName]);

    const second = await backupNow(env, server.id);
    expect(second.offsiteState).toBe('copied');
    const third = await backupNow(env, server.id);
    expect(third.offsiteState).toBe('copied');
    // keepLast 2: the oldest copy is gone from the target, the local backups stay
    expect((await readdir(path.join(nas, server.id))).sort()).toEqual([second.fileName, third.fileName].sort());
    expect((await env.call<BackupListResponse>('GET', `/api/servers/${server.id}/backups`)).body.backups).toHaveLength(3);
    // files of others in the folder are never touched
    await writeFile(path.join(nas, server.id, 'notes.txt'), 'mine');
    await backupNow(env, server.id);
    expect(await readdir(path.join(nas, server.id))).toContain('notes.txt');

    const view = await env.call<BackupTargetView>('GET', '/api/system/backup-target');
    expect(view.body.copies.copied).toBe(4);
    expect(view.body.lastCopy?.error).toBeNull();
  });

  it('does not write below a share that is not mounted, and copies once it is back', async () => {
    env = await ServerEnv.create({ saveTimings: SMALL_TIMINGS });
    const server = await env.addServer();
    await seedWorld(env, server.id);
    const nas = await scratchDir('nas-');
    await env.call('PUT', '/api/system/backup-target', { kind: 'directory', target: nas });
    // the share went away: the mount point is an empty folder
    await rm(path.join(nas, TARGET_MARKER));
    const failed = await backupNow(env, server.id);
    expect(failed.offsiteState).toBe('failed');
    expect(failed.offsiteError).toMatch(/not available/);
    expect(await readdir(nas)).toEqual([]);
    expect((await env.call<BackupTargetView>('GET', '/api/system/backup-target')).body.status.reachable).toBe(false);

    await writeFile(path.join(nas, TARGET_MARKER), 'back');
    expect((await env.call<{ queued: number }>('POST', '/api/system/backup-target/sync')).body.queued).toBe(1);
    await env.services.offsite.idle();
    expect(await readdir(path.join(nas, server.id))).toEqual([failed.fileName]);

    // switched off: new backups get no copy
    await env.call('DELETE', '/api/system/backup-target');
    expect((await backupNow(env, server.id)).offsiteState).toBeNull();
  });

  it('saves the database every day and copies it to the target', async () => {
    env = await ServerEnv.create();
    const nas = await scratchDir('nas-');
    await env.call('PUT', '/api/system/backup-target', { kind: 'directory', target: nas });
    const info = await env.call<DatabaseBackupInfo>('POST', '/api/system/database-backup');
    expect(info.status).toBe(200);
    expect(info.body.lastError).toBeNull();
    expect(info.body.lastCopied).toBe(true);
    expect(info.body.files).toHaveLength(1);
    expect(info.body.files[0]?.sizeBytes).toBeGreaterThan(0);
    const copies = await readdir(path.join(nas, DATABASE_FOLDER));
    expect(copies).toEqual([info.body.files[0]?.name]);
    // the copy is a database of its own that opens
    const header = await readFile(path.join(nas, DATABASE_FOLDER, copies[0] as string));
    expect(header.subarray(0, 15).toString()).toBe('SQLite format 3');
    // within a day the hourly check makes no second copy
    await env.services.offsite.tick();
    expect((await env.call<BackupTargetView>('GET', '/api/system/backup-target')).body.database.files).toHaveLength(1);
  });

  it('is for the owner only', async () => {
    env = await ServerEnv.create({ authToken: 'machine-token-123' });
    const owner = { authorization: 'Bearer machine-token-123' };
    await env.call('POST', '/api/auth/users', { name: 'Ann', password: 'ann-password-1', role: 'operator' }, owner);
    const login = await env.call('POST', '/api/auth/login', { username: 'Ann', password: 'ann-password-1' });
    const header = login.headers['set-cookie'];
    const cookie = (Array.isArray(header) ? String(header[0]) : String(header)).split(';')[0] ?? '';
    expect((await env.call('GET', '/api/system/backup-target', undefined, { cookie })).status).toBe(403);
    expect((await env.call('POST', '/api/system/database-backup', undefined, { cookie })).status).toBe(403);
  });
});

describe('copies of the backups with rclone', () => {
  const fakeRclone = (): { run: RcloneRunner; calls: string[][]; files: Map<string, string[]> } => {
    const calls: string[][] = [];
    const files = new Map<string, string[]>();
    const run: RcloneRunner = async (args) => {
      calls.push(args);
      const [command, ...rest] = args;
      if (command === 'lsf') {
        const where = rest.at(-1) as string;
        return (files.get(where) ?? []).join('\n');
      }
      if (command === 'touch' || command === 'copyto') {
        const target = rest.at(-1) as string;
        const slash = target.lastIndexOf('/');
        const dir = slash === -1 ? target.slice(0, target.indexOf(':') + 1) : target.slice(0, slash);
        files.set(dir, [...(files.get(dir) ?? []), target.slice(slash + 1)]);
      }
      if (command === 'deletefile') {
        const target = rest[0] as string;
        const slash = target.lastIndexOf('/');
        files.set(target.slice(0, slash), (files.get(target.slice(0, slash)) ?? []).filter((name) => name !== target.slice(slash + 1)));
      }
      return '';
    };
    return { run, calls, files };
  };

  it('accepts only remote names, never flags', () => {
    const { run } = fakeRclone();
    for (const bad of ['--config=/etc/passwd', 'no-colon', ':local', 'remote:\nx']) expect(() => new RcloneTarget(bad, run), bad).toThrow(/rclone target/);
    expect(() => new RcloneTarget('nas:backups/worldfoundry', run)).not.toThrow();
  });

  it('sets up the remote, copies and prunes through rclone', async () => {
    const { run, calls, files } = fakeRclone();
    const target = new RcloneTarget('cloud:wf', run);
    await target.prepare();
    expect(calls).toEqual([
      ['mkdir', 'cloud:wf'],
      ['touch', `cloud:wf/${TARGET_MARKER}`],
    ]);
    files.set('cloud:wf', [TARGET_MARKER]);
    await target.check();
    await target.put('/tmp/a.tar.gz', 'srv', 'a.tar.gz');
    expect(calls.at(-1)).toEqual(['copyto', '/tmp/a.tar.gz', 'cloud:wf/srv/a.tar.gz']);
    expect(await target.list('srv')).toEqual(['a.tar.gz']);
    await target.remove('srv', 'a.tar.gz');
    expect(calls.at(-1)).toEqual(['deletefile', 'cloud:wf/srv/a.tar.gz']);
    // a remote without the marker is not used
    files.set('cloud:wf', []);
    await expect(target.check()).rejects.toMatchObject({ code: 'BACKUP_TARGET_UNAVAILABLE' });
  });
});
