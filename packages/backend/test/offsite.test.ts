import { copyFile, mkdir, readdir, readlink, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DATABASE_FOLDER, OffsiteService, RcloneTarget, TARGET_MARKER, type RcloneRunner } from '../src/backups/offsite.js';
import type { BackupDto, BackupListResponse, BackupTargetView, DatabaseBackupInfo } from '../src/contract.js';
import { openDb } from '../src/db/client.js';
import { servers } from '../src/db/schema.js';
import { isSealed, SECRET_KEY_FILE, SecretBox } from '../src/settings/secrets.js';
import { SettingsStore } from '../src/settings/store.js';
import { createTestDb, serverRow } from './helpers.js';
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

  it('seals game passwords in the database copy without touching the live database or leaving plaintext bytes', async () => {
    env = await ServerEnv.create();
    const valheimSettings = { world: 'Midgard', password: 'valheim-secret-pw-9911', public: false, crossplay: true, queryPort: 2457 };
    const palworldSettings = { maxPlayers: 16, password: '', adminPassword: 'palworld-admin-pw-7722', public: false, queryPort: 27015, restPort: 8212 };
    const sevenDaysSettings = {
      world: 'Navezgane',
      gameName: 'MyGame',
      seed: 'WorldFoundry',
      worldSize: 6144,
      maxPlayers: 8,
      password: 'sevendays-join-pw-3344',
      telnetPort: 8081,
      telnetPassword: 'sevendays-telnet-pw-5566',
      extraPorts: [26901, 26902],
    };
    const vRisingSettings = {
      saveName: 'world1',
      maxPlayers: 40,
      password: 'vrising-join-pw-1122',
      mode: 'StandardPvP',
      difficulty: 'Difficulty_Normal',
      public: false,
      queryPort: 9877,
      rconPort: 9900,
      rconPassword: 'vrising-rcon-pw-8899',
    };
    const astroneerSettings = { maxPlayers: 8, password: 'astroneer-join-pw-2244', ownerName: 'Explorer', publicIp: '', encryption: true, rconPort: 1234, rconPassword: 'astroneer-console-pw-6688' };
    await env.addServer({ id: 'srv-astroneer', game: 'astroneer', gameSettings: JSON.stringify(astroneerSettings) });
    await env.addServer({ id: 'srv-valheim', game: 'valheim', gameSettings: JSON.stringify(valheimSettings) });
    await env.addServer({ id: 'srv-palworld', game: 'palworld', gameSettings: JSON.stringify(palworldSettings) });
    await env.addServer({ id: 'srv-sevendays', game: 'sevendays', gameSettings: JSON.stringify(sevenDaysSettings) });
    await env.addServer({ id: 'srv-vrising', game: 'vrising', gameSettings: JSON.stringify(vRisingSettings) });
    await env.addServer({ id: 'srv-mc', game: 'minecraft', gameSettings: '{}' });

    const nas = await scratchDir('nas-');
    await env.call('PUT', '/api/system/backup-target', { kind: 'directory', target: nas });
    const info = await env.call<DatabaseBackupInfo>('POST', '/api/system/database-backup');
    expect(info.status).toBe(200);
    expect(info.body.lastError).toBeNull();
    expect(info.body.lastCopied).toBe(true);
    expect(info.body.files).toHaveLength(1);

    const copyName = info.body.files[0]?.name ?? '';
    expect(copyName).not.toBe('');
    // no -wal, -shm, -journal or temporary files left behind
    expect(await readdir(info.body.directory)).toEqual([copyName]);
    expect(await readdir(path.join(nas, DATABASE_FOLDER))).toEqual([copyName]);

    const localBytes = await readFile(path.join(info.body.directory, copyName));
    const nasBytes = await readFile(path.join(nas, DATABASE_FOLDER, copyName));
    expect(localBytes.subarray(0, 15).toString()).toBe('SQLite format 3');
    expect(nasBytes.equals(localBytes)).toBe(true);
    for (const secret of [
      valheimSettings.password,
      palworldSettings.adminPassword,
      sevenDaysSettings.password,
      sevenDaysSettings.telnetPassword,
      vRisingSettings.password,
      vRisingSettings.rconPassword,
      astroneerSettings.password,
      astroneerSettings.rconPassword,
    ]) {
      expect(localBytes.includes(Buffer.from(secret, 'utf8')), secret).toBe(false);
      expect(nasBytes.includes(Buffer.from(secret, 'utf8')), secret).toBe(false);
    }

    // open a separate copy to inspect rows without altering the backup file
    const inspectPath = path.join(await scratchDir('inspect-'), 'copy.db');
    await copyFile(path.join(nas, DATABASE_FOLDER, copyName), inspectPath);
    const handle = await openDb(inspectPath);
    try {
      const readSettings = async (id: string): Promise<Record<string, unknown>> => {
        const row = (await handle.db.select().from(servers).where(eq(servers.id, id)))[0];
        return JSON.parse(row?.gameSettings ?? '{}') as Record<string, unknown>;
      };
      const valheimCopy = await readSettings('srv-valheim');
      expect(valheimCopy['world']).toBe('Midgard');
      expect(valheimCopy['crossplay']).toBe(true);
      expect(valheimCopy['queryPort']).toBe(2457);
      expect(typeof valheimCopy['password'] === 'string' && isSealed(valheimCopy['password'])).toBe(true);

      const palworldCopy = await readSettings('srv-palworld');
      expect(palworldCopy['maxPlayers']).toBe(16);
      // empty password stays empty
      expect(palworldCopy['password']).toBe('');
      expect(typeof palworldCopy['adminPassword'] === 'string' && isSealed(palworldCopy['adminPassword'])).toBe(true);

      const sevenDaysCopy = await readSettings('srv-sevendays');
      expect(sevenDaysCopy['world']).toBe('Navezgane');
      expect(sevenDaysCopy['extraPorts']).toEqual([26901, 26902]);
      expect(typeof sevenDaysCopy['password'] === 'string' && isSealed(sevenDaysCopy['password'])).toBe(true);
      expect(typeof sevenDaysCopy['telnetPassword'] === 'string' && isSealed(sevenDaysCopy['telnetPassword'])).toBe(true);

      const vRisingCopy = await readSettings('srv-vrising');
      expect(vRisingCopy['saveName']).toBe('world1');
      expect(typeof vRisingCopy['password'] === 'string' && isSealed(vRisingCopy['password'])).toBe(true);
      expect(typeof vRisingCopy['rconPassword'] === 'string' && isSealed(vRisingCopy['rconPassword'])).toBe(true);

      const astroneerCopy = await readSettings('srv-astroneer');
      expect(astroneerCopy['ownerName']).toBe('Explorer');
      expect(typeof astroneerCopy['password'] === 'string' && isSealed(astroneerCopy['password'])).toBe(true);
      expect(typeof astroneerCopy['rconPassword'] === 'string' && isSealed(astroneerCopy['rconPassword'])).toBe(true);

      expect((await handle.db.select().from(servers).where(eq(servers.id, 'srv-mc')))[0]?.gameSettings).toBe('{}');
    } finally {
      handle.close();
    }

    // the live database still holds the passwords in plain text
    expect(JSON.parse((await env.row('srv-valheim'))?.gameSettings ?? '{}')).toEqual(valheimSettings);
    expect(JSON.parse((await env.row('srv-palworld'))?.gameSettings ?? '{}')).toEqual(palworldSettings);
  });

  // Windows deletes no file that is still open, and an open copy also could not be replaced
  it.runIf(process.platform === 'linux')('closes the database copy at once, also when sealing fails', async () => {
    const openFiles = async (file: string): Promise<string[]> => {
      const links = await Promise.all((await readdir('/proc/self/fd')).map((fd) => readlink(`/proc/self/fd/${fd}`).catch(() => '')));
      return links.filter((link) => link.startsWith(file));
    };
    env = await ServerEnv.create();
    await env.addServer({ id: 'srv-open', game: 'valheim', gameSettings: JSON.stringify({ world: 'Midgard', password: 'plain-password', public: false, crossplay: false, queryPort: 2457 }) });
    const good = (await env.call<DatabaseBackupInfo>('POST', '/api/system/database-backup')).body;
    expect(good.lastError).toBeNull();
    expect(good.files).toHaveLength(1);
    expect(await openFiles(good.directory)).toEqual([]);
    const seal = vi.spyOn(SecretBox.prototype, 'seal').mockRejectedValue(new Error('no key'));
    try {
      expect((await env.call<DatabaseBackupInfo>('POST', '/api/system/database-backup')).body.lastError).toBe('no key');
    } finally {
      seal.mockRestore();
    }
    expect(await openFiles(good.directory)).toEqual([]);
  });

  it('deletes the database copy and does not upload it when sealing fails', async () => {
    env = await ServerEnv.create();
    await env.addServer({
      id: 'srv-fail',
      game: 'valheim',
      gameSettings: JSON.stringify({ world: 'Midgard', password: 'must-never-upload-plain', public: false, crossplay: false, queryPort: 2457 }),
    });
    const nas = await scratchDir('nas-');
    await env.call('PUT', '/api/system/backup-target', { kind: 'directory', target: nas });
    // damage the key file so sealing throws
    await mkdir(env.config.dataDir, { recursive: true });
    await writeFile(path.join(env.config.dataDir, SECRET_KEY_FILE), 'not-a-valid-key');

    const info = await env.call<DatabaseBackupInfo>('POST', '/api/system/database-backup');
    expect(info.status).toBe(200);
    expect(info.body.lastError).toMatch(/damaged/);
    expect(info.body.lastCopied).toBeNull();
    expect(info.body.files).toEqual([]);
    expect(await readdir(info.body.directory)).toEqual([]);
    expect(await readdir(path.join(nas, DATABASE_FOLDER)).catch(() => [] as string[])).toEqual([]);
  });

  it('leaves the database copy unsealed when no SecretBox is configured', async () => {
    const t = await createTestDb();
    try {
      await t.db.insert(servers).values(
        serverRow('s-plain', {
          game: 'valheim',
          gameSettings: JSON.stringify({ world: 'Midgard', password: 'plain-embedder-pw-42', public: false, crossplay: false, queryPort: 2457 }),
        }),
      );
      const backupsDir = await scratchDir('backups-');
      const offsite = new OffsiteService({ db: t.db, settings: new SettingsStore(t.db), backupsDir });
      const info = await offsite.backupDatabase();
      expect(info.lastError).toBeNull();
      expect(info.files).toHaveLength(1);
      const bytes = await readFile(path.join(info.directory, info.files[0]?.name ?? ''));
      expect(bytes.includes(Buffer.from('plain-embedder-pw-42', 'utf8'))).toBe(true);
    } finally {
      await t.cleanup();
    }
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

  it('caches rclone version for 5 minutes, uses a 15 s timeout for checks and runs view() parts in parallel', async () => {
    const t = await createTestDb();
    try {
      let now = Date.parse('2026-12-07T10:00:00Z');
      const seen: Array<{ args: string[]; timeoutMs: number | undefined }> = [];
      let checkStarted!: () => void;
      let versionStarted!: () => void;
      const bothStarted = Promise.all([
        new Promise<void>((resolve) => {
          checkStarted = resolve;
        }),
        new Promise<void>((resolve) => {
          versionStarted = resolve;
        }),
      ]);
      const run: RcloneRunner = async (args, options) => {
        seen.push({ args, timeoutMs: options?.timeoutMs });
        if (args[0] === 'version') {
          versionStarted();
          // only resolves once check() has also started, proving both run in parallel
          await bothStarted;
          return 'rclone v1.68.2\n- os/arch: linux/amd64\n';
        }
        if (args[0] === 'lsf') {
          checkStarted();
          await bothStarted;
          return `${TARGET_MARKER}\n`;
        }
        return '';
      };
      const settings = new SettingsStore(t.db, () => now);
      await settings.set('backups.target', JSON.stringify({ kind: 'rclone', target: 'cloud:wf', keepLast: 5, database: false }));
      const service = new OffsiteService({ db: t.db, settings, backupsDir: path.join(t.dir, 'backups'), runRclone: run, now: () => now, checkMs: 0 });

      const first = await service.view();
      expect(first.rclone).toBe('1.68.2');
      expect(first.status).toEqual({ reachable: true, error: null });
      expect(seen.find((call) => call.args[0] === 'version')?.timeoutMs).toBe(15_000);
      expect(seen.find((call) => call.args[0] === 'lsf')?.timeoutMs).toBe(15_000);

      // within 5 minutes rclone version is served from cache
      now += 4 * 60_000;
      const second = await service.view();
      expect(second.rclone).toBe('1.68.2');
      expect(seen.filter((call) => call.args[0] === 'version')).toHaveLength(1);

      // after 5 minutes rclone version is queried again
      now += 2 * 60_000;
      await service.view();
      expect(seen.filter((call) => call.args[0] === 'version')).toHaveLength(2);

      // copies keep the long default timeout (no 15 s override)
      const target = new RcloneTarget('cloud:wf', run);
      await target.put('/tmp/a.tar.gz', 'srv', 'a.tar.gz');
      expect(seen.find((call) => call.args[0] === 'copyto')?.timeoutMs).toBeUndefined();
    } finally {
      await t.cleanup();
    }
  });
});
