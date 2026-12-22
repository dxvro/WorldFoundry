import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SandboxUnavailableReason } from '../src/contract.js';
import { openDb } from '../src/db/client.js';
import { finishNewInstallation, runMigrations } from '../src/db/migrate.js';
import { servers } from '../src/db/schema.js';
import { settleNewInstallation } from '../src/process/new-installation.js';
import { probeLandlock, SandboxService } from '../src/process/sandbox.js';
import { SettingsStore } from '../src/settings/store.js';
import { createTestDb, serverRow, type TestDb } from './helpers.js';
import { freePort, scratchDir, waitFor } from './server-env.js';

describe('the isolation of a new installation', () => {
  let t: TestDb;
  let log: string[];
  beforeEach(async () => {
    t = await createTestDb();
    log = [];
  });
  afterEach(() => t.cleanup());

  type Probe = { abi: number } | { reason: SandboxUnavailableReason };
  // one start of WorldFoundry; the probe gives the answers in turn, the last one again and again
  const start = async (answers: Probe[] = [{ abi: 8 }], platform: NodeJS.Platform = 'linux'): Promise<SandboxService> => {
    const left = [...answers];
    const sandbox = new SandboxService({ platform, settings: new SettingsStore(t.db), forbidden: [], steamDir: '', protonRoot: '', probe: async () => (left.length > 1 ? left.shift() : left[0]) as Probe });
    await runMigrations(t.db);
    const note = (level: string) => (_object: Record<string, unknown>, message: string) => void log.push(`${level}: ${message}`);
    await settleNewInstallation(t.db, sandbox, { info: note('info'), warn: note('warn'), error: note('error') });
    return sandbox;
  };
  const stored = (): Promise<string | null> => new SettingsStore(t.db).get('sandbox.enabled');

  it('is on, and once switched off it stays off', async () => {
    const sandbox = await start();
    expect(await sandbox.status()).toMatchObject({ enabled: true, available: true });
    expect(log).toEqual([expect.stringMatching(/^info: .*isolated/)]);
    await sandbox.setEnabled(false);
    expect(await (await start()).status()).toMatchObject({ enabled: false });
    expect(log).toHaveLength(1);
  });

  it('is never touched in an existing one, also without servers', async () => {
    await finishNewInstallation(t.db);
    await start();
    expect(await stored()).toBeNull();
    expect(log).toEqual([]);
  });

  it('survives a check that fails once', async () => {
    expect(await (await start([{ reason: 'kernel' }, { abi: 8 }])).status()).toMatchObject({ enabled: true });
  });

  it('stays off with a line in the log where it is impossible, and is made up for while there is no server', async () => {
    await start([{ reason: 'perl-missing' }]);
    expect(await stored()).toBeNull();
    expect(log).toEqual([expect.stringMatching(/^warn: .*without isolation/)]);
    await start();
    expect(await stored()).toBe('true');
  });

  it('is not made up for once there is a server, or once the owner has decided', async () => {
    await start([{ reason: 'kernel' }]);
    await t.db.insert(servers).values(serverRow('s1'));
    await start();
    expect(await stored()).toBeNull();
    expect(log.at(-1)).toMatch(/^warn: .*without isolation/);
    await t.db.delete(servers);
    await start();
    expect(await stored()).toBeNull();
  });

  it('respects the choice of the owner while it was still open', async () => {
    const sandbox = await start([{ reason: 'kernel' }]);
    await sandbox.setEnabled(false);
    expect(await (await start()).status()).toMatchObject({ enabled: false, available: true });
  });

  it('is settled at once on a system that never has it', async () => {
    await start([{ abi: 8 }], 'win32');
    expect(log).toEqual([expect.stringMatching(/^info: .*without isolation/)]);
    await start([{ abi: 8 }], 'win32');
    expect(log).toHaveLength(1);
    expect(await stored()).toBeNull();
  });
});

const available = process.platform === 'linux' && 'abi' in (await probeLandlock());
const PACKAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe.runIf(available)('starting the application', () => {
  const setting = async (prepare?: (file: string) => Promise<void>): Promise<string | null> => {
    const dir = await scratchDir('start-');
    const file = path.join(dir, 'data', 'worldfoundry.db');
    await mkdir(path.dirname(file));
    await prepare?.(file);
    const port = await freePort();
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
      cwd: PACKAGE,
      stdio: 'ignore',
      env: { PATH: process.env['PATH'], HOME: dir, DATA_DIR: path.join(dir, 'data'), SERVERS_DIR: path.join(dir, 'servers'), HOST: '127.0.0.1', PORT: String(port), AUTH_TOKEN: 'start-test-token-1', UPDATE_CHECK: 'false', TAILSCALE_PATH: path.join(dir, 'none') },
    });
    const ended = new Promise((resolve) => child.once('exit', resolve));
    try {
      await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/api/health`).catch(() => null))?.ok || undefined, 30_000);
    } finally {
      child.kill('SIGTERM');
      await ended;
    }
    const handle = await openDb(file);
    try {
      return await new SettingsStore(handle.db).get('sandbox.enabled');
    } finally {
      handle.close();
    }
  };
  const prepared = (settled: boolean) => async (file: string): Promise<void> => {
    const handle = await openDb(file);
    await runMigrations(handle.db);
    if (settled) await finishNewInstallation(handle.db);
    handle.close();
  };

  it('isolates the servers of a new installation, also when its first start was interrupted, and of no other', async () => {
    expect(await setting()).toBe('true');
    expect(await setting(prepared(false))).toBe('true');
    expect(await setting(prepared(true))).toBeNull();
  }, 90_000);
});
