import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { matchTotp, stepAt, totpCode, TotpStore } from '../src/auth/totp.js';
import type { DatabaseBackupInfo } from '../src/contract.js';
import { openDb } from '../src/db/client.js';
import { appSettings, servers } from '../src/db/schema.js';
import { parseArkSettings } from '../src/games/ark/adapter.js';
import { AstroneerAdapter, parseAstroneerSettings, serverSettingsFile } from '../src/games/astroneer/adapter.js';
import { parsePalworldSettings } from '../src/games/palworld/adapter.js';
import { parseValheimSettings } from '../src/games/valheim/adapter.js';
import { parseVRisingSettings, VRisingAdapter } from '../src/games/vrising/adapter.js';
import { parseZomboidSettings } from '../src/games/zomboid/adapter.js';
import type { Logger } from '../src/lib/logger.js';
import { NotifyService } from '../src/notify/service.js';
import { isSealed, SecretBox, SecretSettings, SecretUnreadableError, SECRET_KEY_FILE, unsealGameSettings } from '../src/settings/secrets.js';
import { SettingsStore } from '../src/settings/store.js';
import type { SteamCmd } from '../src/steam/steamcmd.js';
import { FakeModrinth } from './fake-modrinth.js';
import { createTestDb, testConfig, type TestDb } from './helpers.js';
import { DEFAULT_JAVA, fakeJava, FakeSpawner, scratchDir, ServerEnv, waitFor } from './server-env.js';

describe('the secret box', () => {
  it('creates its key file once, readable only by the owner, and opens what it sealed', async () => {
    const dir = await scratchDir('secrets-');
    const box = SecretBox.inDataDir(dir);
    const sealed = await box.seal('cf-key-0123456789');
    expect(sealed).toMatch(/^enc:v1:/);
    expect(sealed).not.toContain('cf-key');
    // a new IV every time
    expect(await box.seal('cf-key-0123456789')).not.toBe(sealed);
    expect(await box.open(sealed)).toBe('cf-key-0123456789');
    const file = path.join(dir, SECRET_KEY_FILE);
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
    // another instance (after a restart) reads the same key
    const key = await readFile(file, 'utf8');
    expect(await SecretBox.inDataDir(dir).open(sealed)).toBe('cf-key-0123456789');
    expect(await readFile(file, 'utf8')).toBe(key);
    // plain values from before are passed through
    expect(await box.open('plain value')).toBe('plain value');
  });

  it('refuses a changed value and a value of another key file', async () => {
    const sealed = await SecretBox.inDataDir(await scratchDir('secrets-')).seal('secret');
    const other = SecretBox.inDataDir(await scratchDir('secrets-'));
    await expect(other.open(sealed)).rejects.toBeInstanceOf(SecretUnreadableError);
    const mine = SecretBox.inDataDir(await scratchDir('secrets-'));
    const value = await mine.seal('secret');
    const tampered = value.slice(0, -4) + (value.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    await expect(mine.open(tampered)).rejects.toBeInstanceOf(SecretUnreadableError);
  });
});

describe('secret settings', () => {
  let t: TestDb;
  afterEach(async () => {
    await t.cleanup();
  });

  it('encrypt a value still stored in plain text the first time it is read', async () => {
    t = await createTestDb();
    const plain = new SettingsStore(t.db);
    await plain.set('curseforge.apiKey', 'old-plain-key-123');
    const secrets = new SecretSettings(t.db, SecretBox.inDataDir(t.dir));
    expect(await secrets.get('curseforge.apiKey')).toBe('old-plain-key-123');
    const row = await t.db.select().from(appSettings).where(eq(appSettings.key, 'curseforge.apiKey'));
    expect(row[0]?.value).toMatch(/^enc:v1:/);
    expect(await secrets.get('curseforge.apiKey')).toBe('old-plain-key-123');
  });
});

describe('a lost key file', () => {
  let env: ServerEnv;
  afterEach(async () => {
    await env?.close();
  });

  it('keeps two-step login on without any code fitting, and forgets the webhook address', async () => {
    env = await ServerEnv.create({ authToken: 'machine-token-123' });
    const owner = { authorization: 'Bearer machine-token-123' };
    await env.call('POST', '/api/system/notifications/targets', { name: 'Discord', url: 'https://discord.com/api/webhooks/1/secret-token' }, owner);
    const { secret } = (await env.call<{ secret: string }>('POST', '/api/auth/totp/setup', { currentPassword: 'machine-token-123' }, owner)).body;
    await env.call('POST', '/api/auth/totp/enable', { code: totpCode(secret, stepAt(Date.now())) }, owner);
    const rows = await env.t.db.select().from(appSettings);
    expect(rows.find((row) => row.key === 'auth.totp')?.value).toMatch(/^enc:v1:/);
    expect(rows.find((row) => row.key === 'notify.webhook')?.value).toMatch(/^enc:v1:/);
    expect(JSON.stringify(rows)).not.toContain('secret-token');
    expect(JSON.stringify(rows)).not.toContain(secret);

    // the database comes back on another machine without the key file
    const elsewhere = SecretBox.inDataDir(await scratchDir('secrets-'));
    const record = await new TotpStore(env.t.db, elsewhere).load();
    expect(record).toEqual({ secret: '', usedStep: null, enabledAt: 0 });
    expect(matchTotp(record?.secret ?? '', totpCode(secret, stepAt(Date.now())), Date.now(), null)).toBeNull();
    const sealedWebhook = rows.find((row) => row.key === 'notify.webhook')?.value;
    const notify = new NotifyService({ db: env.t.db, bus: env.services.bus, secrets: elsewhere });
    expect(await notify.list()).toEqual([]);
    // stored value stays untouched when the key file is missing/wrong
    const afterRead = await env.t.db.select().from(appSettings).where(eq(appSettings.key, 'notify.webhook'));
    expect(afterRead[0]?.value).toBe(sealedWebhook);
  });
});

describe('restoring game passwords from a database copy', () => {
  let env: ServerEnv | null = null;
  afterEach(async () => {
    await env?.close();
    env = null;
  });

  it('restores sealed game passwords at start-up before autostart and adapters read them', async () => {
    env = await ServerEnv.create();
    const valheimSettings = { world: 'Midgard', password: 'valheim-restore-pw-123', public: false, crossplay: false, queryPort: 2457 };
    const palworldSettings = { maxPlayers: 16, password: '', adminPassword: 'palworld-restore-admin-456', public: false, queryPort: 27015, restPort: 8212 };
    const customSettings = { ServerPASSWORD: 'mixed-case-restore-789', label: 'keep-me' };
    await env.addServer({ id: 'valheim-1', name: 'Viking Realm', game: 'valheim', autoStart: true, gameSettings: JSON.stringify(valheimSettings) });
    await env.addServer({ id: 'palworld-1', name: 'Pal Island', game: 'palworld', autoStart: false, gameSettings: JSON.stringify(palworldSettings) });
    await env.addServer({ id: 'custom-1', name: 'Case Check', game: 'minecraft', autoStart: false, gameSettings: JSON.stringify(customSettings) });

    const backup = await env.call<DatabaseBackupInfo>('POST', '/api/system/database-backup');
    expect(backup.status).toBe(200);
    expect(backup.body.lastError).toBeNull();
    const copyName = backup.body.files[0]?.name ?? '';
    expect(copyName).not.toBe('');

    const restoredDir = await scratchDir('restore-');
    const restoredConfig = { ...testConfig(restoredDir), stopTimeoutMs: 2000 };
    await mkdir(restoredConfig.dataDir, { recursive: true });
    await mkdir(path.join(restoredConfig.serversDir, 'valheim-1', 'server'), { recursive: true });
    const binaryName = process.platform === 'win32' ? 'valheim_server.exe' : 'valheim_server.x86_64';
    await writeFile(path.join(restoredConfig.serversDir, 'valheim-1', 'server', binaryName), 'fake-binary');
    const restoredDbFile = path.join(restoredConfig.dataDir, 'worldfoundry.db');
    await copyFile(path.join(backup.body.directory, copyName), restoredDbFile);
    await copyFile(path.join(env.config.dataDir, SECRET_KEY_FILE), path.join(restoredConfig.dataDir, SECRET_KEY_FILE));

    await env.close();
    env = null;

    const handle = await openDb(restoredDbFile);
    const spawner = new FakeSpawner();
    const app = buildApp({
      db: handle.db,
      config: restoredConfig,
      modrinth: new FakeModrinth().api(),
      spawner,
      java: fakeJava(DEFAULT_JAVA),
      portProbe: async () => 'free',
      timings: {
        closeGraceMs: 300,
        loginFailureDelayMs: 0,
        backupCheckMs: 0,
        offsiteCheckMs: 0,
        restartCheckMs: 0,
        modUpdateCheckMs: 0,
      },
    });
    try {
      await app.ready();
      // autostart runs only after unsealing, so Valheim starts with its decrypted password
      await waitFor(() => spawner.calls.length === 1, 8000, 'valheim autostart');
      const spawnArgs = spawner.calls[0]?.args ?? [];
      const passwordIndex = spawnArgs.indexOf('-password');
      expect(passwordIndex).toBeGreaterThanOrEqual(0);
      expect(spawnArgs[passwordIndex + 1]).toBe(valheimSettings.password);

      const valheimRow = (await handle.db.select().from(servers).where(eq(servers.id, 'valheim-1')))[0];
      const palworldRow = (await handle.db.select().from(servers).where(eq(servers.id, 'palworld-1')))[0];
      const customRow = (await handle.db.select().from(servers).where(eq(servers.id, 'custom-1')))[0];
      expect(parseValheimSettings(valheimRow!)).toEqual(valheimSettings);
      expect(parsePalworldSettings(palworldRow!)).toEqual(palworldSettings);
      expect(JSON.parse(customRow?.gameSettings ?? '{}')).toEqual(customSettings);
    } finally {
      await app.services.manager.shutdown(3000).catch(() => undefined);
      await spawner.killAll();
      await app.close();
      handle.close();
    }
  });

  it('warns once per server without logging values and still starts when the key file is wrong or missing', async () => {
    env = await ServerEnv.create();
    const vRisingSettings = {
      saveName: 'world1',
      maxPlayers: 40,
      password: 'vrising-join-secret-777',
      mode: 'StandardPvP',
      difficulty: 'Difficulty_Normal',
      public: false,
      queryPort: 9877,
      rconPort: 9900,
      rconPassword: 'vrising-rcon-secret-888',
    };
    await env.addServer({ id: 'vrising-1', name: 'Dracula Keep', game: 'vrising', autoStart: false, gameSettings: JSON.stringify(vRisingSettings) });

    const backup = await env.call<DatabaseBackupInfo>('POST', '/api/system/database-backup');
    expect(backup.status).toBe(200);
    const copyName = backup.body.files[0]?.name ?? '';
    expect(copyName).not.toBe('');

    const wrongKeyDir = await scratchDir('wrong-key-');
    const wrongConfig = { ...testConfig(wrongKeyDir), stopTimeoutMs: 2000 };
    await mkdir(wrongConfig.dataDir, { recursive: true });
    await mkdir(wrongConfig.serversDir, { recursive: true });
    // generate a different key file in the target dataDir
    await SecretBox.inDataDir(wrongConfig.dataDir).seal('other-installation');
    const wrongDbFile = path.join(wrongConfig.dataDir, 'worldfoundry.db');
    await copyFile(path.join(backup.body.directory, copyName), wrongDbFile);

    await env.close();
    env = null;

    const handle = await openDb(wrongDbFile);
    const app = buildApp({
      db: handle.db,
      config: wrongConfig,
      modrinth: new FakeModrinth().api(),
      spawner: new FakeSpawner(),
      java: fakeJava(DEFAULT_JAVA),
      timings: {
        closeGraceMs: 300,
        loginFailureDelayMs: 0,
        backupCheckMs: 0,
        offsiteCheckMs: 0,
        restartCheckMs: 0,
        modUpdateCheckMs: 0,
      },
    });
    const warnSpy = vi.spyOn(app.log, 'warn');
    try {
      await app.ready();

      const row = (await handle.db.select().from(servers).where(eq(servers.id, 'vrising-1')))[0];
      const stored = JSON.parse(row?.gameSettings ?? '{}') as Record<string, unknown>;
      expect(typeof stored['password'] === 'string' && isSealed(stored['password'])).toBe(true);
      expect(typeof stored['rconPassword'] === 'string' && isSealed(stored['rconPassword'])).toBe(true);

      // one warning for the server even though two password fields failed to decrypt
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const logged = JSON.stringify(warnSpy.mock.calls[0]);
      expect(logged).toContain('Dracula Keep');
      expect(logged).toContain('vrising-1');
      expect(logged).not.toContain('vrising-join-secret-777');
      expect(logged).not.toContain('vrising-rcon-secret-888');
      expect(logged).not.toContain('enc:v1:');

      // a missing key file behaves the same way: warns once, leaves sealed values intact, does not throw
      const missingWarnings: Array<{ meta: Record<string, unknown>; message: string }> = [];
      const logger: Logger = {
        info: () => undefined,
        warn: (meta, message) => {
          missingWarnings.push({ meta, message });
        },
        error: () => undefined,
      };
      const unsealed = await unsealGameSettings(handle.db, SecretBox.inDataDir(await scratchDir('missing-key-')), logger);
      expect(unsealed).toBe(0);
      expect(missingWarnings).toHaveLength(1);
      const missingLogged = JSON.stringify(missingWarnings[0]);
      expect(missingLogged).toContain('Dracula Keep');
      expect(missingLogged).toContain('vrising-1');
      expect(missingLogged).not.toContain('vrising-join-secret-777');
      expect(missingLogged).not.toContain('vrising-rcon-secret-888');
      expect(missingLogged).not.toContain('enc:v1:');
    } finally {
      await app.close();
      handle.close();
    }
  });

  it('uses a stable stand-in when parsing sealed passwords after a wrong-key restore and allows PATCH with a new password', async () => {
    env = await ServerEnv.create();
    const valheimSettings = { world: 'Midgard', password: 'valheim-long-password-1234', public: false, crossplay: false, queryPort: 2457 };
    const vRisingSettings = {
      saveName: 'world1',
      maxPlayers: 40,
      password: 'vrising-join-secret-1234',
      mode: 'StandardPvP',
      difficulty: 'Difficulty_Normal',
      public: false,
      queryPort: 9877,
      rconPort: 9900,
      rconPassword: 'vrising-rcon-secret-5678',
    };
    const arkSettings = { map: 'TheIsland', maxPlayers: 70, peerPort: 7778, queryPort: 27015, rconPort: 27020, adminPassword: 'ark-admin-secret-1234' };
    const zomboidSettings = { profile: 'servertest', branch: 'public', udpPort: 16262, adminPassword: 'zomboid-admin-secret-1234' };
    const astroneerSettings = { maxPlayers: 8, password: 'astroneer-join-secret-1234', ownerName: '', publicIp: '8.8.8.8', encryption: true, rconPort: 1234, rconPassword: 'astroneer-console-secret-5678' };
    await env.addServer({ id: 'astroneer-wrong', name: 'Sylva', game: 'astroneer', autoStart: false, gameSettings: JSON.stringify(astroneerSettings) });
    await env.addServer({ id: 'valheim-wrong', name: 'Viking Realm', game: 'valheim', autoStart: false, gameSettings: JSON.stringify(valheimSettings) });
    await env.addServer({ id: 'vrising-wrong', name: 'Dracula Keep', game: 'vrising', autoStart: false, gameSettings: JSON.stringify(vRisingSettings) });
    await env.addServer({ id: 'ark-wrong', name: 'Dino Island', game: 'ark', autoStart: false, gameSettings: JSON.stringify(arkSettings) });
    await env.addServer({ id: 'zomboid-wrong', name: 'Knox County', game: 'zomboid', autoStart: false, gameSettings: JSON.stringify(zomboidSettings) });

    const backup = await env.call<DatabaseBackupInfo>('POST', '/api/system/database-backup');
    expect(backup.status).toBe(200);
    const copyName = backup.body.files[0]?.name ?? '';
    expect(copyName).not.toBe('');

    const originalKeyDir = await scratchDir('orig-key-');
    await copyFile(path.join(env.config.dataDir, SECRET_KEY_FILE), path.join(originalKeyDir, SECRET_KEY_FILE));

    const wrongKeyDir = await scratchDir('wrong-key-parse-');
    const wrongConfig = { ...testConfig(wrongKeyDir), stopTimeoutMs: 2000 };
    await mkdir(wrongConfig.dataDir, { recursive: true });
    await mkdir(wrongConfig.serversDir, { recursive: true });
    await SecretBox.inDataDir(wrongConfig.dataDir).seal('other-installation');
    const wrongDbFile = path.join(wrongConfig.dataDir, 'worldfoundry.db');
    await copyFile(path.join(backup.body.directory, copyName), wrongDbFile);

    // seed fake executables so planStart builds the launch plans without installing
    const valheimDir = path.join(wrongConfig.serversDir, 'valheim-wrong');
    await mkdir(path.join(valheimDir, 'server'), { recursive: true });
    await writeFile(path.join(valheimDir, 'server', process.platform === 'win32' ? 'valheim_server.exe' : 'valheim_server.x86_64'), 'fake');

    const arkDir = path.join(wrongConfig.serversDir, 'ark-wrong');
    const arkBinDir = path.join(arkDir, 'server', 'ShooterGame', 'Binaries', process.platform === 'win32' ? 'Win64' : 'Linux');
    await mkdir(arkBinDir, { recursive: true });
    await writeFile(path.join(arkBinDir, process.platform === 'win32' ? 'ShooterGameServer.exe' : 'ShooterGameServer'), 'fake');

    const zomboidDir = path.join(wrongConfig.serversDir, 'zomboid-wrong');
    if (process.platform === 'win32') {
      await mkdir(path.join(zomboidDir, 'server', 'jre64', 'bin'), { recursive: true });
      await writeFile(path.join(zomboidDir, 'server', 'jre64', 'bin', 'java.exe'), 'fake');
    } else {
      await mkdir(path.join(zomboidDir, 'server'), { recursive: true });
      await writeFile(path.join(zomboidDir, 'server', 'start-server.sh'), '#!/bin/sh\n');
      await writeFile(path.join(zomboidDir, 'server', 'ProjectZomboid64.json'), JSON.stringify({ vmArgs: [] }));
    }

    await env.close();
    env = null;

    const handle = await openDb(wrongDbFile);
    const app = buildApp({
      db: handle.db,
      config: wrongConfig,
      modrinth: new FakeModrinth().api(),
      spawner: new FakeSpawner(),
      java: fakeJava(DEFAULT_JAVA),
      timings: {
        closeGraceMs: 300,
        loginFailureDelayMs: 0,
        backupCheckMs: 0,
        offsiteCheckMs: 0,
        restartCheckMs: 0,
        modUpdateCheckMs: 0,
      },
    });
    try {
      await app.ready();

      const rowOf = async (id: string) => {
        const row = (await handle.db.select().from(servers).where(eq(servers.id, id)))[0];
        expect(row).toBeDefined();
        return row!;
      };

      const valheimRow = await rowOf('valheim-wrong');
      const vRisingRow = await rowOf('vrising-wrong');
      const arkRow = await rowOf('ark-wrong');
      const zomboidRow = await rowOf('zomboid-wrong');

      // sealed passwords of 16+ characters exceed 64 chars, yet every game parses them with a stable 16-char alphanumeric stand-in
      const valheimParsed = parseValheimSettings(valheimRow);
      expect(valheimParsed.password).toMatch(/^[A-Za-z0-9]{16}$/);
      expect(parseValheimSettings(valheimRow).password).toBe(valheimParsed.password);

      const vRisingParsed = parseVRisingSettings(vRisingRow);
      expect(vRisingParsed.password).toMatch(/^[A-Za-z0-9]{16}$/);
      expect(vRisingParsed.rconPassword).toMatch(/^[A-Za-z0-9]{16}$/);
      expect(vRisingParsed.password).not.toBe(vRisingParsed.rconPassword);
      expect(parseVRisingSettings(vRisingRow)).toEqual(vRisingParsed);

      const astroneerRow = await rowOf('astroneer-wrong');
      const astroneerParsed = parseAstroneerSettings(astroneerRow);
      expect(astroneerParsed.password).toMatch(/^[A-Za-z0-9]{16}$/);
      expect(astroneerParsed.rconPassword).toMatch(/^[A-Za-z0-9]{16}$/);
      expect(parseAstroneerSettings(astroneerRow)).toEqual(astroneerParsed);

      const arkParsed = parseArkSettings(arkRow);
      expect(arkParsed.adminPassword).toMatch(/^[A-Za-z0-9]{16}$/);
      expect(parseArkSettings(arkRow).adminPassword).toBe(arkParsed.adminPassword);

      const zomboidParsed = parseZomboidSettings(zomboidRow);
      expect(zomboidParsed.adminPassword).toMatch(/^[A-Za-z0-9]{16}$/);
      expect(parseZomboidSettings(zomboidRow).adminPassword).toBe(zomboidParsed.adminPassword);

      // start plans and launch arguments use the stand-in and never contain "enc:v1:"
      const valheimPlan = await app.services.games.get('valheim').planStart(valheimRow, valheimDir, { resumed: false });
      expect(valheimPlan.kind).toBe('launch');
      if (valheimPlan.kind === 'launch') {
        expect(valheimPlan.plan.args[valheimPlan.plan.args.indexOf('-password') + 1]).toBe(valheimParsed.password);
        expect(valheimPlan.plan.args.join(' ')).not.toContain('enc:v1:');
      }

      const vRisingAdapter = app.services.games.get('vrising');
      expect(vRisingAdapter).toBeInstanceOf(VRisingAdapter);
      if (vRisingAdapter instanceof VRisingAdapter) {
        const vRisingArgs = vRisingAdapter.startArgs(vRisingRow, path.join(wrongConfig.serversDir, 'vrising-wrong'));
        expect(vRisingArgs[vRisingArgs.indexOf('-password') + 1]).toBe(vRisingParsed.password);
        expect(vRisingArgs[vRisingArgs.indexOf('-rconPassword') + 1]).toBe(vRisingParsed.rconPassword);
        expect(vRisingArgs.join(' ')).not.toContain('enc:v1:');
      }

      // Astroneer reads its passwords from a settings file
      const astroneerDir = path.join(wrongConfig.serversDir, 'astroneer-wrong');
      await mkdir(path.join(astroneerDir, 'server'), { recursive: true });
      await writeFile(path.join(astroneerDir, 'server', 'AstroServer.exe'), 'fake');
      const astroneerPlan = await new AstroneerAdapter({ steam: {} as SteamCmd, protonRoot: astroneerDir, platform: 'win32' }).planStart(astroneerRow, astroneerDir);
      expect(astroneerPlan.kind === 'launch' && astroneerPlan.plan.redact).toEqual([astroneerParsed.rconPassword, astroneerParsed.password]);
      const astroneerIni = await readFile(serverSettingsFile(astroneerDir), 'utf8');
      expect(astroneerIni).toContain(`ServerPassword=${astroneerParsed.password}\n`);
      expect(astroneerIni).toContain(`ConsolePassword=${astroneerParsed.rconPassword}\n`);
      expect(astroneerIni).not.toContain('enc:v1:');

      const arkPlan = await app.services.games.get('ark').planStart(arkRow, arkDir, { resumed: false });
      expect(arkPlan.kind).toBe('launch');
      if (arkPlan.kind === 'launch') {
        expect(arkPlan.plan.args.join(' ')).toContain(`ServerAdminPassword=${arkParsed.adminPassword}`);
        expect(arkPlan.plan.args.join(' ')).not.toContain('enc:v1:');
      }

      const zomboidPlan = await app.services.games.get('zomboid').planStart(zomboidRow, zomboidDir, { resumed: false });
      expect(zomboidPlan.kind).toBe('launch');
      if (zomboidPlan.kind === 'launch') {
        expect(zomboidPlan.plan.args[zomboidPlan.plan.args.indexOf('-adminpassword') + 1]).toBe(zomboidParsed.adminPassword);
        expect(zomboidPlan.plan.args.join(' ')).not.toContain('enc:v1:');
      }

      // the stored values stayed untouched in the database so far
      expect(isSealed((JSON.parse((await rowOf('valheim-wrong')).gameSettings) as Record<string, string>)['password'] ?? '')).toBe(true);
      expect(isSealed((JSON.parse((await rowOf('ark-wrong')).gameSettings) as Record<string, string>)['adminPassword'] ?? '')).toBe(true);
      expect(isSealed((JSON.parse((await rowOf('zomboid-wrong')).gameSettings) as Record<string, string>)['adminPassword'] ?? '')).toBe(true);

      // PATCH of the game settings with a new password works and stores it in plain text
      const patchValheim = await app.inject({
        method: 'PATCH',
        url: '/api/servers/valheim-wrong/game-settings',
        payload: { password: 'new-valheim-password-2026' },
      });
      expect(patchValheim.statusCode).toBe(200);
      const savedValheim = JSON.parse((await rowOf('valheim-wrong')).gameSettings) as Record<string, unknown>;
      expect(savedValheim['password']).toBe('new-valheim-password-2026');
      expect(JSON.stringify(savedValheim)).not.toContain('enc:v1:');

      const patchVRising = await app.inject({
        method: 'PATCH',
        url: '/api/servers/vrising-wrong/game-settings',
        payload: { password: 'new-vrising-password-2026' },
      });
      expect(patchVRising.statusCode).toBe(200);
      const savedVRising = JSON.parse((await rowOf('vrising-wrong')).gameSettings) as Record<string, unknown>;
      expect(savedVRising['password']).toBe('new-vrising-password-2026');
      expect(savedVRising['rconPassword']).toBe(vRisingParsed.rconPassword);
      expect(JSON.stringify(savedVRising)).not.toContain('enc:v1:');

      const patchAstroneer = await app.inject({ method: 'PATCH', url: '/api/servers/astroneer-wrong/game-settings', payload: { password: 'new-astroneer-password' } });
      expect(patchAstroneer.statusCode).toBe(200);
      const savedAstroneer = JSON.parse((await rowOf('astroneer-wrong')).gameSettings) as Record<string, unknown>;
      expect(savedAstroneer).toMatchObject({ password: 'new-astroneer-password', rconPassword: astroneerParsed.rconPassword });

      // servers whose settings were not saved still open when the original key file is put back
      const restoredCount = await unsealGameSettings(handle.db, SecretBox.inDataDir(originalKeyDir));
      expect(restoredCount).toBe(2);
      expect(parseArkSettings(await rowOf('ark-wrong')).adminPassword).toBe(arkSettings.adminPassword);
      expect(parseZomboidSettings(await rowOf('zomboid-wrong')).adminPassword).toBe(zomboidSettings.adminPassword);
    } finally {
      await app.close();
      handle.close();
    }
  });
});
