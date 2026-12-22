import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/libsql/migrator';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerDto } from '../src/contract.js';
import { openDb } from '../src/db/client.js';
import { MIGRATIONS_FOLDER, runMigrations } from '../src/db/migrate.js';
import { servers, type Server } from '../src/db/schema.js';
import { EventBus } from '../src/events/bus.js';
import { GameAdapters } from '../src/games/adapters.js';
import { gameDefinition } from '../src/games/registry.js';
import { parseTerrariaPlayerCount } from '../src/games/terraria/adapter.js';
import { supportsPlayerCount, type GameAdapter } from '../src/games/types.js';
import { parseZomboidPlayerCount } from '../src/games/zomboid/adapter.js';
import { AppError } from '../src/http/errors.js';
import { KeyedLock } from '../src/lib/keyed-lock.js';
import { msg } from '../src/messages.js';
import { ProcessManager } from '../src/process/manager.js';
import { classifyLine, parseMinecraftPlayerCount } from '../src/process/patterns.js';
import type { ConsoleLine } from '../src/process/types.js';
import { IdleStopService } from '../src/restarts/idle-stop.js';
import { createTestDb, type TestDb } from './helpers.js';
import { FakeSpawner, ServerEnv, scratchDir, wait, waitFor } from './server-env.js';

const MIN = 60_000;

describe('idle auto-stop', () => {
  let env: ServerEnv | null = null;
  afterEach(async () => {
    await env?.close();
    env = null;
  });

  it('is off by default and validates the allowed range (5 to 1440 or null)', async () => {
    env = await ServerEnv.create();
    const server = await env.addServer();

    const get = await env.call<{ server: ServerDto }>('GET', `/api/servers/${server.id}`);
    expect(get.status).toBe(200);
    expect(get.body.server.idleStopMinutes).toBeNull();
    expect(get.body.server.idleStopAvailable).toBe(true);

    for (const bad of [0, -5, 4, 1441, 10.5, '10']) {
      const res = await env.call('PATCH', `/api/servers/${server.id}`, { idleStopMinutes: bad });
      expect(res.status, String(bad)).toBe(400);
    }

    for (const good of [5, 30, 1440, null]) {
      const res = await env.call<{ server: ServerDto; restartRequired: boolean }>('PATCH', `/api/servers/${server.id}`, { idleStopMinutes: good });
      expect(res.status, String(good)).toBe(200);
      expect(res.body.server.idleStopMinutes).toBe(good);
      expect(res.body.restartRequired).toBe(false);
    }
  });

  it('stays online when off by default and stops cleanly after the configured time without crash-restart', async () => {
    let now = 1_000_000;
    env = await ServerEnv.create({ idleNow: () => now, crashRestartDelaysMs: [50, 50] });
    const offServer = await env.addServer();
    const autoServer = await env.addServer({ idleStopMinutes: 5, restartOnCrash: true });

    expect((await env.call('POST', `/api/servers/${offServer.id}/start`)).status).toBe(200);
    expect((await env.call('POST', `/api/servers/${autoServer.id}/start`)).status).toBe(200);
    await env.waitState(offServer.id, 'online');
    await env.waitState(autoServer.id, 'online');

    // before the time elapses, neither server stops
    now += 4 * MIN;
    expect(await env.services.idleStop.tick()).toBe(0);
    expect((await env.status(autoServer.id)).state).toBe('online');

    // once 5 minutes have passed, only the configured server stops cleanly
    now += MIN;
    expect(await env.services.idleStop.tick()).toBe(1);
    await env.waitState(autoServer.id, 'offline');
    expect((await env.status(offServer.id)).state).toBe('online');

    // console shows why it was stopped, with a translatable reference
    const lines = env.services.manager.history(autoServer.id);
    const notice = lines.find((line) => line.stream === 'system' && line.textRef?.key === 'IDLE_STOP');
    expect(notice?.textRef).toEqual({ key: 'IDLE_STOP', params: { minutes: 5 } });
    expect(notice?.text).toContain('5 minutes');

    // crash-restart does not bring an auto-stopped server back
    expect(env.services.manager.pendingCrashRestart(autoServer.id)).toBe(false);
    await wait(150);
    expect((await env.status(autoServer.id)).state).toBe('offline');

    // server with idle stop off stays online even after hours
    now += 600 * MIN;
    expect(await env.services.idleStop.tick()).toBe(0);
    expect((await env.status(offServer.id)).state).toBe('online');
  });

  it('does not start the clock while starting and resets it when a player joins', async () => {
    let now = 1_000_000;
    env = await ServerEnv.create({ idleNow: () => now });

    // starting server: stays in "starting" for 15 minutes and is never stopped
    env.spawner.mode = 'silent';
    const starting = await env.addServer({ idleStopMinutes: 5 });
    expect((await env.call('POST', `/api/servers/${starting.id}/start`)).status).toBe(200);
    await env.waitState(starting.id, 'starting');
    now += 15 * MIN;
    expect(await env.services.idleStop.tick()).toBe(0);
    expect((await env.status(starting.id)).state).toBe('starting');

    // normal server: player join resets the idle clock
    env.spawner.mode = 'normal';
    const server = await env.addServer({ idleStopMinutes: 5 });
    expect((await env.call('POST', `/api/servers/${server.id}/start`)).status).toBe(200);
    await env.waitState(server.id, 'online');

    now += 4 * MIN;
    expect(await env.services.idleStop.tick()).toBe(0);

    await env.services.manager.sendCommand(server.id, 'join Steve');
    await waitFor(async () => ((await env!.status(server.id)).players.includes('Steve') ? true : undefined));

    now += 30_000;
    await env.services.manager.sendCommand(server.id, 'leave Steve');
    await waitFor(async () => ((await env!.status(server.id)).players.length === 0 ? true : undefined));

    // 4 minutes after Steve left: still under 5 minutes
    now += 4 * MIN;
    expect(await env.services.idleStop.tick()).toBe(0);
    expect((await env.status(server.id)).state).toBe('online');

    // 5 minutes after Steve left: stops now
    now += MIN;
    expect(await env.services.idleStop.tick()).toBe(1);
    await env.waitState(server.id, 'offline');
  });

  it('applies setting changes on a running server at once', async () => {
    let now = 1_000_000;
    env = await ServerEnv.create({ idleNow: () => now });
    const server = await env.addServer({ idleStopMinutes: 30 });
    expect((await env.call('POST', `/api/servers/${server.id}/start`)).status).toBe(200);
    await env.waitState(server.id, 'online');

    now += 12 * MIN;
    expect(await env.services.idleStop.tick()).toBe(0);

    // lowering the limit below elapsed idle time triggers on the next check
    const lowered = await env.call<{ restartRequired: boolean }>('PATCH', `/api/servers/${server.id}`, { idleStopMinutes: 10 });
    expect(lowered.status).toBe(200);
    expect(lowered.body.restartRequired).toBe(false);
    expect(await env.services.idleStop.tick()).toBe(1);
    await env.waitState(server.id, 'offline');

    // turning the setting off while running prevents the stop
    expect((await env.call('POST', `/api/servers/${server.id}/start`)).status).toBe(200);
    await env.waitState(server.id, 'online');
    now += 8 * MIN;
    expect((await env.call('PATCH', `/api/servers/${server.id}`, { idleStopMinutes: null })).status).toBe(200);
    now += 30 * MIN;
    expect(await env.services.idleStop.tick()).toBe(0);
    expect((await env.status(server.id)).state).toBe('online');
  });

  it('does not stop during a planned restart countdown and planned restarts do not start an auto-stopped server', async () => {
    // 2026-06-01T03:50:00Z
    let now = Date.UTC(2026, 5, 1, 3, 50, 0);
    env = await ServerEnv.create({ idleNow: () => now });
    const server = await env.addServer({
      idleStopMinutes: 5,
      restartSchedule: JSON.stringify({ times: ['04:00'], timeZone: 'UTC', warnMinutes: 10 }),
    });
    expect((await env.call('POST', `/api/servers/${server.id}/start`)).status).toBe(200);
    await env.waitState(server.id, 'online');

    // 03:51: inside the 10-minute warning window, restart countdown is active
    now = Date.UTC(2026, 5, 1, 3, 51, 0);
    await env.services.restartScheduler.tick(now);
    expect(env.services.restartScheduler.isCountingDown(server.id, now)).toBe(true);

    // 03:56: empty for 6 minutes (>= 5), but countdown blocks idle-stop
    now = Date.UTC(2026, 5, 1, 3, 56, 0);
    expect(await env.services.idleStop.tick(now)).toBe(0);
    expect((await env.status(server.id)).state).toBe('online');
    expect((await env.call('POST', `/api/servers/${server.id}/stop`)).status).toBe(200);
    await env.waitState(server.id, 'offline');

    // clear countdown by moving to a fresh server without an active countdown, auto-stop it, then hit planned restart time
    const second = await env.addServer({
      idleStopMinutes: 5,
      restartSchedule: JSON.stringify({ times: ['05:00'], timeZone: 'UTC', warnMinutes: 5 }),
    });
    now = Date.UTC(2026, 5, 1, 4, 30, 0);
    await env.services.restartScheduler.tick(now);
    expect((await env.call('POST', `/api/servers/${second.id}/start`)).status).toBe(200);
    await env.waitState(second.id, 'online');

    now = Date.UTC(2026, 5, 1, 4, 35, 0);
    expect(await env.services.idleStop.tick(now)).toBe(1);
    await env.waitState(second.id, 'offline');

    // planned restart at 05:00 must not start the offline server
    now = Date.UTC(2026, 5, 1, 5, 0, 0);
    expect(await env.services.restartScheduler.tick(now)).toBe(0);
    expect((await env.status(second.id)).state).toBe('offline');
  });

  it('refuses idle stop on servers whose player count cannot be determined (Valheim crossplay) and clears it when crossplay is enabled', async () => {
    env = await ServerEnv.create();
    const crossplayServer = await env.addServer({
      game: 'valheim',
      gameSettings: JSON.stringify({ world: 'Midgard', password: 'secret', public: false, crossplay: true, queryPort: 2457 }),
    });

    const get = await env.call<{ server: ServerDto }>('GET', `/api/servers/${crossplayServer.id}`);
    expect(get.body.server.idleStopAvailable).toBe(false);

    const refused = await env.call<{ error: { code: string } }>('PATCH', `/api/servers/${crossplayServer.id}`, { idleStopMinutes: 15 });
    expect(refused.status).toBe(422);
    expect(refused.body.error.code).toBe('IDLE_STOP_UNSUPPORTED');

    // turning it off (null) is always allowed
    expect((await env.call('PATCH', `/api/servers/${crossplayServer.id}`, { idleStopMinutes: null })).status).toBe(200);

    // Valheim without crossplay supports idle stop; enabling crossplay later clears it
    const directServer = await env.addServer({
      game: 'valheim',
      gameSettings: JSON.stringify({ world: 'Midgard', password: 'secret', public: false, crossplay: false, queryPort: 2459 }),
    });
    expect((await env.call<{ server: ServerDto }>('GET', `/api/servers/${directServer.id}`)).body.server.idleStopAvailable).toBe(true);
    expect((await env.call('PATCH', `/api/servers/${directServer.id}`, { idleStopMinutes: 15 })).status).toBe(200);
    expect((await env.row(directServer.id))?.idleStopMinutes).toBe(15);

    const toggled = await env.call<{ server: ServerDto }>('PATCH', `/api/servers/${directServer.id}/game-settings`, { crossplay: true });
    expect(toggled.status).toBe(200);
    expect(toggled.body.server.idleStopAvailable).toBe(false);
    expect(toggled.body.server.idleStopMinutes).toBeNull();
  });

  it('does not stop Minecraft when a player with an unrecognised join line is online, and queries only after each full idle period', async () => {
    let now = 1_000_000;
    env = await ServerEnv.create({ idleNow: () => now });
    const server = await env.addServer({ idleStopMinutes: 5 });

    expect((await env.call('POST', `/api/servers/${server.id}/start`)).status).toBe(200);
    await env.waitState(server.id, 'online');

    const listCalls = (): number =>
      env?.services.manager.history(server.id).filter((line) => line.stream === 'input' && line.text === 'list').length ?? 0;

    // Plugin/mod join line that classifyLine does not recognise: knownPlayerCount still looks like 0
    await env.services.manager.sendCommand(server.id, 'silent-join Bob');
    await waitFor(() =>
      env?.services.manager.history(server.id).some((line) => line.text.includes('Welcome Bob to the server!')) ? true : undefined,
    );
    expect(env.services.manager.knownPlayerCount(server.id)).toBe(0);

    // Before the idle time elapses, list is never sent
    now += 4 * MIN;
    expect(await env.services.idleStop.tick()).toBe(0);
    expect(listCalls()).toBe(0);

    // At 5 minutes, list is sent once; server answers 1 player online -> stays online
    now += MIN;
    expect(await env.services.idleStop.tick()).toBe(0);
    expect(listCalls()).toBe(1);
    expect((await env.status(server.id)).state).toBe('online');

    // Intermediate ticks (every 15 s / minutes) must not repeat the query before another full idle period
    for (const stepMs of [15_000, 60_000, 3 * MIN]) {
      now += stepMs;
      expect(await env.services.idleStop.tick()).toBe(0);
    }
    expect(listCalls()).toBe(1);

    // Bob leaves silently; once a full 5 minutes have elapsed since the previous check, list returns 0 and stops it
    await env.services.manager.sendCommand(server.id, 'silent-leave Bob');
    await waitFor(() =>
      env?.services.manager.history(server.id).some((line) => line.text.includes('Goodbye Bob!')) ? true : undefined,
    );
    now += MIN;
    expect(await env.services.idleStop.tick()).toBe(1);
    expect(listCalls()).toBe(2);
    await env.waitState(server.id, 'offline');
  });

  it('prevents chat lines from faking a zero player count', async () => {
    let now = 1_000_000;
    env = await ServerEnv.create({ idleNow: () => now, countQueryTimeoutMs: 250 });

    // Case 1: chat spoof arrives right before the real list answer (1 player online)
    env.spawner.extraEnv = { FAKE_LIST: 'chat-fake' };
    const server1 = await env.addServer({ idleStopMinutes: 5 });
    expect((await env.call('POST', `/api/servers/${server1.id}/start`)).status).toBe(200);
    await env.waitState(server1.id, 'online');
    await env.services.manager.sendCommand(server1.id, 'silent-join Bob');
    await waitFor(() =>
      env?.services.manager.history(server1.id).some((line) => line.text.includes('Welcome Bob to the server!')) ? true : undefined,
    );
    now += 5 * MIN;
    expect(await env.services.idleStop.tick()).toBe(0);
    expect((await env.status(server1.id)).state).toBe('online');
    expect((await env.call('POST', `/api/servers/${server1.id}/stop`)).status).toBe(200);
    await env.waitState(server1.id, 'offline');

    // Case 2: real list answer never comes, only a player chat line trying to spoof 0 online
    env.spawner.extraEnv = { FAKE_LIST: 'silent' };
    const server2 = await env.addServer({ idleStopMinutes: 5 });
    expect((await env.call('POST', `/api/servers/${server2.id}/start`)).status).toBe(200);
    await env.waitState(server2.id, 'online');
    now += 5 * MIN;
    const pending = env.services.idleStop.tick();
    await waitFor(() =>
      env?.services.manager.history(server2.id).some((line) => line.stream === 'input' && line.text === 'list') ? true : undefined,
    );
    await env.services.manager.sendCommand(server2.id, 'chat Bob There are 0 of a max of 20 players online:');
    expect(await pending).toBe(0);
    expect((await env.status(server2.id)).state).toBe('online');
  });

  it('parses older Minecraft list format (0/20) and colour-coded Paper/EssentialsX output', async () => {
    let now = 1_000_000;
    env = await ServerEnv.create({ idleNow: () => now });

    env.spawner.extraEnv = { FAKE_LIST: 'old' };
    const oldServer = await env.addServer({ idleStopMinutes: 5 });
    expect((await env.call('POST', `/api/servers/${oldServer.id}/start`)).status).toBe(200);
    await env.waitState(oldServer.id, 'online');

    env.spawner.format = 'ansi';
    env.spawner.extraEnv = { FAKE_LIST: 'essentials' };
    const essentialsServer = await env.addServer({ idleStopMinutes: 5 });
    expect((await env.call('POST', `/api/servers/${essentialsServer.id}/start`)).status).toBe(200);
    await env.waitState(essentialsServer.id, 'online');

    now += 5 * MIN;
    expect(await env.services.idleStop.tick()).toBe(2);
    await env.waitState(oldServer.id, 'offline');
    await env.waitState(essentialsServer.id, 'offline');
  });

  it('does not stop on missing or unrecognised list output, logs once, and retries only after the full idle time', async () => {
    let now = 1_000_000;
    env = await ServerEnv.create({ idleNow: () => now, countQueryTimeoutMs: 120 });
    env.spawner.extraEnv = { FAKE_LIST: 'silent' };
    const server = await env.addServer({ idleStopMinutes: 5 });
    expect((await env.call('POST', `/api/servers/${server.id}/start`)).status).toBe(200);
    await env.waitState(server.id, 'online');

    const countOf = (predicate: (line: ConsoleLine) => boolean): number =>
      env?.services.manager.history(server.id).filter(predicate).length ?? 0;

    now += 5 * MIN;
    expect(await env.services.idleStop.tick()).toBe(0);
    expect((await env.status(server.id)).state).toBe('online');
    expect(countOf((line) => line.stream === 'input' && line.text === 'list')).toBe(1);
    expect(countOf((line) => line.stream === 'system' && line.textRef?.key === 'IDLE_STOP_UNCONFIRMED')).toBe(1);

    // Must not retry every 15 s
    for (const stepMs of [15_000, 60_000, 3 * MIN]) {
      now += stepMs;
      expect(await env.services.idleStop.tick()).toBe(0);
    }
    expect(countOf((line) => line.stream === 'input' && line.text === 'list')).toBe(1);
    expect(countOf((line) => line.stream === 'system' && line.textRef?.key === 'IDLE_STOP_UNCONFIRMED')).toBe(1);

    // After another full 5 minutes it retries once
    now += MIN;
    expect(await env.services.idleStop.tick()).toBe(0);
    expect(countOf((line) => line.stream === 'input' && line.text === 'list')).toBe(2);
    expect(countOf((line) => line.stream === 'system' && line.textRef?.key === 'IDLE_STOP_UNCONFIRMED')).toBe(2);
    expect((await env.status(server.id)).state).toBe('online');
  });

  it('respects a join, a manual stop and a setting change that happen while waiting for the count answer', async () => {
    let now = 1_000_000;
    env = await ServerEnv.create({ idleNow: () => now });
    env.spawner.extraEnv = { FAKE_LIST: 'modern', FAKE_LIST_DELAY: '250' };

    const waitForList = (serverId: string, expectedCount: number): Promise<true> =>
      waitFor(() =>
        (env?.services.manager.history(serverId).filter((line) => line.stream === 'input' && line.text === 'list').length ?? 0) >= expectedCount
          ? true
          : undefined,
      );

    // 1. Player joins while waiting for a list answer that still reports 0 -> must not stop
    const joinServer = await env.addServer({ idleStopMinutes: 5 });
    expect((await env.call('POST', `/api/servers/${joinServer.id}/start`)).status).toBe(200);
    await env.waitState(joinServer.id, 'online');
    now += 5 * MIN;
    const joinTick = env.services.idleStop.tick();
    await waitForList(joinServer.id, 1);
    await env.services.manager.sendCommand(joinServer.id, 'join Steve');
    await waitFor(() => (env?.services.manager.status(joinServer.id).players.includes('Steve') ? true : undefined));
    expect(await joinTick).toBe(0);
    expect((await env.status(joinServer.id)).state).toBe('online');
    expect((await env.call('POST', `/api/servers/${joinServer.id}/stop`)).status).toBe(200);
    await env.waitState(joinServer.id, 'offline');

    // 2. Manual stop while waiting -> settles cleanly without an unconfirmed warning
    const stopServer = await env.addServer({ idleStopMinutes: 5 });
    expect((await env.call('POST', `/api/servers/${stopServer.id}/start`)).status).toBe(200);
    await env.waitState(stopServer.id, 'online');
    now += 5 * MIN;
    const stopTick = env.services.idleStop.tick();
    await waitForList(stopServer.id, 1);
    expect((await env.call('POST', `/api/servers/${stopServer.id}/stop`)).status).toBe(200);
    expect(await stopTick).toBe(0);
    await env.waitState(stopServer.id, 'offline');
    expect(env.services.manager.history(stopServer.id).some((line) => line.textRef?.key === 'IDLE_STOP_UNCONFIRMED')).toBe(false);

    // 3. Setting raised (5 -> 30) while waiting -> must not stop
    const raisedServer = await env.addServer({ idleStopMinutes: 5 });
    expect((await env.call('POST', `/api/servers/${raisedServer.id}/start`)).status).toBe(200);
    await env.waitState(raisedServer.id, 'online');
    now += 5 * MIN;
    const raisedTick = env.services.idleStop.tick();
    await waitForList(raisedServer.id, 1);
    expect((await env.call('PATCH', `/api/servers/${raisedServer.id}`, { idleStopMinutes: 30 })).status).toBe(200);
    expect(await raisedTick).toBe(0);
    expect((await env.status(raisedServer.id)).state).toBe('online');

    // 4. Setting disabled (null) while waiting -> must not stop
    now += 25 * MIN;
    const disabledTick = env.services.idleStop.tick();
    await waitForList(raisedServer.id, 2);
    expect((await env.call('PATCH', `/api/servers/${raisedServer.id}`, { idleStopMinutes: null })).status).toBe(200);
    expect(await disabledTick).toBe(0);
    expect((await env.status(raisedServer.id)).state).toBe('online');
  });
});

describe('player count query parsers', () => {
  it('parses Minecraft list responses across versions and colour codes and rejects chat lines', () => {
    expect(parseMinecraftPlayerCount('[12:00:00] [Server thread/INFO]: There are 0 of a max of 20 players online:')).toBe(0);
    expect(parseMinecraftPlayerCount('[12:00:00] [Server thread/INFO]: There are 2 of a max of 20 players online: Steve, Alex')).toBe(2);
    expect(parseMinecraftPlayerCount('[12:00:00] [Server thread/INFO]: There are 0 of a max 20 players online:')).toBe(0);
    expect(parseMinecraftPlayerCount('[12:00:00] [Server thread/INFO]: There are 0/20 players online:')).toBe(0);
    expect(parseMinecraftPlayerCount('[12:00:00] [Server thread/INFO]: There are 3/20 players online:')).toBe(3);
    expect(parseMinecraftPlayerCount('[12:00:00 INFO]: There are 0 out of maximum 20 players online.')).toBe(0);
    expect(parseMinecraftPlayerCount('[12:00:00 INFO]: There is 1 out of maximum 20 players online.')).toBe(1);
    expect(parseMinecraftPlayerCount('[12:00:00] [Server thread/INFO] [net.minecraft.server.dedicated.DedicatedServer/]: There are 0 of a max of 20 players online:')).toBe(0);
    expect(parseMinecraftPlayerCount('[12:00:00] [Server thread/INFO] (Minecraft) There are 0 of a max of 20 players online:')).toBe(0);
    expect(parseMinecraftPlayerCount('[12:00:00] [Server thread/INFO]: System chat: There are 0 of a max of 20 players online:')).toBe(0);
    expect(parseMinecraftPlayerCount('\x1b[0;37m[12:00:00 \x1b[32mINFO\x1b[0;37m]\x1b[m: §6There are §c0§6 out of maximum §c20§6 players online.\x1b[m')).toBe(0);
    // Long player list (> 400 characters) still parses
    const manyNames = Array.from({ length: 60 }, (_, i) => `Player${i}`).join(', ');
    expect(parseMinecraftPlayerCount(`[12:00:00] [Server thread/INFO]: There are 60 of a max of 100 players online: ${manyNames}`)).toBe(60);

    // Chat and unanchored lines must never match
    expect(parseMinecraftPlayerCount('[12:00:00] [Server thread/INFO]: <Bob> There are 0 of a max of 20 players online:')).toBeNull();
    expect(parseMinecraftPlayerCount('[12:00:00 INFO]: <Bob> There are 0 out of maximum 20 players online.')).toBeNull();
    expect(parseMinecraftPlayerCount('[12:00:00 INFO]: §a<Bob>§r There are 0/20 players online:')).toBeNull();
    expect(parseMinecraftPlayerCount('[12:00:00] [Server thread/INFO]: [Server] There are 0 of a max of 20 players online:')).toBeNull();
    expect(parseMinecraftPlayerCount('[12:00:00 INFO]: [Admin] Bob: There are 0 of a max of 20 players online:')).toBeNull();
    expect(parseMinecraftPlayerCount('There are 0 of a max of 20 players online:')).toBeNull();
  });

  it('parses Project Zomboid and Terraria player count answers and rejects chat lines', () => {
    expect(parseZomboidPlayerCount('Players connected (0):')).toBe(0);
    expect(parseZomboidPlayerCount('Players connected (4):')).toBe(4);
    expect(parseZomboidPlayerCount('LOG  : General     , 1700000000000> Players connected (0):')).toBe(0);
    expect(parseZomboidPlayerCount('[01-01-26 12:00:00.000] LOG  : General     , 1700000000000> 123,456> Players connected (2):')).toBe(2);
    expect(parseZomboidPlayerCount('\x1b[32mPlayers connected (0):\x1b[m')).toBe(0);
    expect(parseZomboidPlayerCount('<Bob> Players connected (0):')).toBeNull();
    expect(parseZomboidPlayerCount('LOG  : Chat        , 1700000000000> Players connected (0):')).toBeNull();
    expect(parseZomboidPlayerCount('LOG  : General     , 1700000000000> Bob: Players connected (0):')).toBeNull();

    expect(parseTerrariaPlayerCount('No players connected.')).toBe(0);
    expect(parseTerrariaPlayerCount(': No players connected.')).toBe(0);
    expect(parseTerrariaPlayerCount('1 player connected.')).toBe(1);
    expect(parseTerrariaPlayerCount(': 3 players connected.')).toBe(3);
    expect(parseTerrariaPlayerCount('2 player(s) connected.')).toBe(2);
    expect(parseTerrariaPlayerCount(': Alice (127.0.0.1:54321)')).toBeNull();
    expect(parseTerrariaPlayerCount('<Bob> No players connected.')).toBeNull();
    expect(parseTerrariaPlayerCount(': <Bob> 0 players connected.')).toBeNull();
  });
});

describe('idle auto-stop polling, unknown counts, blockers and races', () => {
  let t: TestDb | null = null;
  let spawner: FakeSpawner | null = null;
  let manager: ProcessManager | null = null;
  let idle: IdleStopService | null = null;

  afterEach(async () => {
    idle?.stop();
    await manager?.shutdown(3000);
    await spawner?.killAll();
    await t?.cleanup();
    idle = null;
    manager = null;
    spawner = null;
    t = null;
  });

  function pollAdapter(poll: () => Promise<{ names: string[] | null; count: number | null }>): GameAdapter {
    return {
      definition: gameDefinition('ark'),
      playerCount: 'poll',
      stopCommand: 'stop',
      installTitle: () => 'PollGame',
      validateInstall: async () => undefined,
      checkInstallFolder: async () => undefined,
      install: async () => ({}),
      planStart: async (server) => ({
        kind: 'launch',
        plan: { command: 'fake', args: [], port: server.port, startLine: msg('SERVER_STARTING_GAME', { game: 'ARK', port: server.port }), notes: [], beforeSpawn: async () => undefined, javaPath: null },
      }),
      classifyLine,
      backupLayout: async () => {
        throw new Error('unused');
      },
      playerList: poll,
    };
  }

  function uncountableAdapter(): GameAdapter {
    return {
      definition: gameDefinition('satisfactory'),
      playerCount: 'none',
      stopCommand: 'stop',
      installTitle: () => 'BlindGame',
      validateInstall: async () => undefined,
      checkInstallFolder: async () => undefined,
      install: async () => ({}),
      planStart: async (server) => ({
        kind: 'launch',
        plan: { command: 'fake', args: [], port: server.port, startLine: msg('SERVER_STARTING_GAME', { game: 'Satisfactory', port: server.port }), notes: [], beforeSpawn: async () => undefined, javaPath: null },
      }),
      classifyLine,
      backupLayout: async () => {
        throw new Error('unused');
      },
    };
  }

  it('never stops on unknown count (null) and resets the clock when polling fails (RCON down)', async () => {
    t = await createTestDb();
    const dir = path.join(t.dir, 'servers');
    spawner = new FakeSpawner();
    const bus = new EventBus();
    let mode: 'null' | 'zero' | 'throw' = 'null';
    let now = 1_000_000;

    let asked: (() => Promise<{ names: string[] | null; count: number | null }>) | null = null;
    const adapter = pollAdapter(async () => {
      if (asked !== null) return asked();
      if (mode === 'throw') throw new Error('RCON down');
      return mode === 'null' ? { names: null, count: null } : { names: [], count: 0 };
    });
    const games = new GameAdapters([adapter, uncountableAdapter()]);
    manager = new ProcessManager({
      db: t.db,
      serversDir: dir,
      lock: new KeyedLock(),
      spawner,
      games,
      bus,
      probePort: async () => 'free',
      readinessIntervalMs: 15,
      closeGraceMs: 200,
      countQueryTimeoutMs: 200,
    });
    let blocked = false;
    idle = new IdleStopService({ db: t.db, manager, bus, isBlocked: () => blocked, checkMs: 0, now: () => now });

    const server: Server = {
      id: 'srv-poll',
      name: 'Poll',
      game: 'ark',
      gameSettings: '{}',
      loader: 'vanilla',
      mcVersion: '',
      loaderVersion: null,
      modpack: null,
      installState: 'installed',
      installError: null,
      installErrorRef: null,
      launchSpec: null,
      requiredJavaMajor: null,
      port: 27015,
      javaPath: null,
      minRamMb: 1024,
      maxRamMb: 2048,
      useAikarFlags: false,
      extraJvmArgs: '',
      eulaAccepted: true,
      autoStart: false,
      restartOnCrash: true,
      restartSchedule: null,
      idleStopMinutes: 5,
      memoryLimitMb: null,
      cpuLimitPercent: null,
      sandbox: null,
      backupIntervalHours: null,
      backupKeepLast: 7,
      backupIncludeConfig: false,
      backupScheduleSince: null,
      backupCalendar: null,
      lastStartedAt: null,
      lastExitCode: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await mkdir(path.join(dir, server.id), { recursive: true });
    await t.db.insert(servers).values(server);
    await manager.start(server.id);
    await waitFor(() => (manager?.status(server.id).state === 'online' ? true : undefined));

    // count is null (unknown): never stops even after an hour
    expect(manager.knownPlayerCount(server.id)).toBeNull();
    now += 60 * MIN;
    expect(await idle.tick()).toBe(0);
    expect(manager.status(server.id).state).toBe('online');

    // count becomes known 0 -> starts clock
    mode = 'zero';
    await waitFor(() => (manager?.knownPlayerCount(server.id) === 0 ? true : undefined));
    now += 4 * MIN;
    expect(await idle.tick()).toBe(0);

    // polling fails (RCON down) -> count becomes unknown and clock resets
    mode = 'throw';
    await waitFor(() => (manager?.knownPlayerCount(server.id) === null ? true : undefined));
    now += 10 * MIN;
    expect(await idle.tick()).toBe(0);
    expect(manager.status(server.id).state).toBe('online');

    // polling recovers with 0 players -> fresh 5-minute clock starts now
    mode = 'zero';
    await waitFor(() => (manager?.knownPlayerCount(server.id) === 0 ? true : undefined));
    now += 3 * MIN;
    expect(await idle.tick()).toBe(0);

    // at 5 minutes, a blocker (backup/import) postpones without resetting the clock
    blocked = true;
    now += 2 * MIN;
    expect(await idle.tick()).toBe(0);
    expect(manager.status(server.id).state).toBe('online');

    // the game is asked once more right before the stop: what the last poll said may be out of date
    blocked = false;
    asked = async () => ({ names: ['Late'], count: 1 });
    expect(await idle.tick()).toBe(0);
    asked = null;
    await waitFor(() => (manager?.knownPlayerCount(server.id) === 0 ? true : undefined));
    now += 5 * MIN;
    asked = async () => Promise.reject(new Error('RCON down'));
    expect(await idle.tick()).toBe(0);
    expect(manager.status(server.id).state).toBe('online');
    asked = null;
    await waitFor(() => (manager?.knownPlayerCount(server.id) === 0 ? true : undefined));
    now += 5 * MIN;
    expect(await idle.tick()).toBe(1);
    await waitFor(() => (manager?.status(server.id).state === 'offline' ? true : undefined));

    // game with playerCount: 'none' never counts players and never stops even with a DB value
    const blind: Server = { ...server, id: 'srv-blind', game: 'satisfactory', port: 27016 };
    expect(supportsPlayerCount(games.forServer(blind), blind)).toBe(false);
    await mkdir(path.join(dir, blind.id), { recursive: true });
    await t.db.insert(servers).values(blind);
    await manager.start(blind.id);
    await waitFor(() => (manager?.status(blind.id).state === 'online' ? true : undefined));
    expect(manager.knownPlayerCount(blind.id)).toBeNull();
    now += 60 * MIN;
    expect(await idle.tick()).toBe(0);
    expect(manager.status(blind.id).state).toBe('online');
  });

  it('refuses idle stop for a console game without countQuery and confirms Zomboid and Terraria via countQuery', async () => {
    t = await createTestDb();
    const dir = path.join(t.dir, 'servers');
    spawner = new FakeSpawner();
    const bus = new EventBus();
    let now = 1_000_000;

    const consoleWithoutQuery: GameAdapter = {
      definition: gameDefinition('minecraft'),
      playerCount: 'console',
      stopCommand: 'stop',
      installTitle: () => 'NoQuery',
      validateInstall: async () => undefined,
      checkInstallFolder: async () => undefined,
      install: async () => ({}),
      planStart: async (server) => ({
        kind: 'launch',
        plan: { command: 'fake', args: [], port: server.port, startLine: msg('SERVER_STARTING_GAME', { game: 'NoQuery', port: server.port }), notes: [], beforeSpawn: async () => undefined, javaPath: null },
      }),
      classifyLine,
      backupLayout: async () => {
        throw new Error('unused');
      },
    };
    const zomboidMock: GameAdapter = {
      ...consoleWithoutQuery,
      definition: gameDefinition('zomboid'),
      countQuery: { command: 'players', parse: parseZomboidPlayerCount },
    };
    const terrariaMock: GameAdapter = {
      ...consoleWithoutQuery,
      definition: gameDefinition('terraria'),
      countQuery: { command: 'playing', parse: parseTerrariaPlayerCount },
    };

    const games = new GameAdapters([consoleWithoutQuery, zomboidMock, terrariaMock]);
    manager = new ProcessManager({
      db: t.db,
      serversDir: dir,
      lock: new KeyedLock(),
      spawner,
      games,
      bus,
      probePort: async () => 'free',
      readinessIntervalMs: 15,
      closeGraceMs: 200,
      countQueryTimeoutMs: 500,
    });
    idle = new IdleStopService({ db: t.db, manager, bus, checkMs: 0, now: () => now });

    const baseRow = (id: string, game: Server['game'], port: number): Server => ({
      id,
      name: id,
      game,
      gameSettings: '{}',
      loader: 'vanilla',
      mcVersion: '',
      loaderVersion: null,
      modpack: null,
      installState: 'installed',
      installError: null,
      installErrorRef: null,
      launchSpec: null,
      requiredJavaMajor: null,
      port,
      javaPath: null,
      minRamMb: 1024,
      maxRamMb: 2048,
      useAikarFlags: false,
      extraJvmArgs: '',
      eulaAccepted: true,
      autoStart: false,
      restartOnCrash: false,
      restartSchedule: null,
      idleStopMinutes: 5,
      memoryLimitMb: null,
      cpuLimitPercent: null,
      sandbox: null,
      backupIntervalHours: null,
      backupKeepLast: 7,
      backupIncludeConfig: false,
      backupScheduleSince: null,
      backupCalendar: null,
      lastStartedAt: null,
      lastExitCode: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // Console game without countQuery: not supported and never stopped
    const noQueryRow = baseRow('srv-no-query', 'minecraft', 27020);
    expect(supportsPlayerCount(consoleWithoutQuery, noQueryRow)).toBe(false);
    await mkdir(path.join(dir, noQueryRow.id), { recursive: true });
    await t.db.insert(servers).values(noQueryRow);
    await manager.start(noQueryRow.id);
    await waitFor(() => (manager?.status(noQueryRow.id).state === 'online' ? true : undefined));
    expect(manager.knownPlayerCount(noQueryRow.id)).toBeNull();
    now += 60 * MIN;
    expect(await idle.tick()).toBe(0);
    expect(manager.status(noQueryRow.id).state).toBe('online');

    // Zomboid and Terraria confirm counts through their respective commands ("players" and "playing")
    const zomboidRow = baseRow('srv-zomboid', 'zomboid', 27021);
    const terrariaRow = baseRow('srv-terraria', 'terraria', 27022);
    expect(supportsPlayerCount(zomboidMock, zomboidRow)).toBe(true);
    expect(supportsPlayerCount(terrariaMock, terrariaRow)).toBe(true);
    for (const row of [zomboidRow, terrariaRow]) {
      await mkdir(path.join(dir, row.id), { recursive: true });
      await t.db.insert(servers).values(row);
      await manager.start(row.id);
      await waitFor(() => (manager?.status(row.id).state === 'online' ? true : undefined));
    }

    await manager.sendCommand(zomboidRow.id, 'silent-join Alice');
    await manager.sendCommand(terrariaRow.id, 'silent-join Bob');
    await waitFor(() =>
      manager?.history(zomboidRow.id).some((line) => line.text.includes('Welcome Alice')) &&
      manager?.history(terrariaRow.id).some((line) => line.text.includes('Welcome Bob'))
        ? true
        : undefined,
    );
    expect(await manager.confirmPlayerCount(zomboidRow.id)).toBe(1);
    expect(await manager.confirmPlayerCount(terrariaRow.id)).toBe(1);

    await manager.sendCommand(zomboidRow.id, 'silent-leave Alice');
    await manager.sendCommand(terrariaRow.id, 'silent-leave Bob');
    await waitFor(() =>
      manager?.history(zomboidRow.id).some((line) => line.text.includes('Goodbye Alice')) &&
      manager?.history(terrariaRow.id).some((line) => line.text.includes('Goodbye Bob'))
        ? true
        : undefined,
    );
    expect(await manager.confirmPlayerCount(zomboidRow.id)).toBe(0);
    expect(await manager.confirmPlayerCount(terrariaRow.id)).toBe(0);
  });

  it('produces no error when a server is switched off by hand at the same time', async () => {
    t = await createTestDb();
    let now = 1_000_000;
    const bus = new EventBus();
    await t.db.insert(servers).values({
      id: 'srv-race',
      name: 'Race',
      game: 'minecraft',
      loader: 'vanilla',
      mcVersion: '1.21.1',
      installState: 'installed',
      idleStopMinutes: 5,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    idle = new IdleStopService({
      db: t.db,
      bus,
      checkMs: 0,
      now: () => now,
      manager: {
        knownPlayerCount: () => 0,
        confirmPlayerCount: async () => 0,
        statuses: () => [],
        announce: () => undefined,
        stop: async () => {
          throw new AppError(409, 'SERVER_NOT_RUNNING', 'The server is not running.');
        },
      },
    });
    expect(await idle.tick()).toBe(0);
    now += 5 * MIN;
    expect(await idle.tick()).toBe(0);
  });
});

describe('migration 0018_idle_stop on existing rows', () => {
  it('adds idle_stop_minutes as null on pre-existing servers without altering them', async () => {
    const dir = await scratchDir('wf-mig-idle-');
    const beforeDir = path.join(dir, 'before');
    let handle: Awaited<ReturnType<typeof openDb>> | null = null;
    try {
      await cp(MIGRATIONS_FOLDER, beforeDir, { recursive: true });
      const journalPath = path.join(beforeDir, 'meta', '_journal.json');
      const journal = JSON.parse(await readFile(journalPath, 'utf8')) as { version: string; dialect: string; entries: Array<{ idx: number; tag: string }> };
      journal.entries = journal.entries.filter((entry) => entry.idx < 18);
      await writeFile(journalPath, JSON.stringify(journal, null, 2));

      handle = await openDb(path.join(dir, 'existing.db'));
      await migrate(handle.db, { migrationsFolder: beforeDir });

      // insert a server row before migration 0018 exists
      const ts = Date.now();
      await handle.client.execute({
        sql: `INSERT INTO servers (id, name, loader, mc_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
        args: ['legacy-1', 'Existing World', 'fabric', '1.21.1', ts, ts],
      });
      await expect(handle.client.execute('SELECT idle_stop_minutes FROM servers')).rejects.toThrow();

      // apply all migrations including 0018_idle_stop
      await runMigrations(handle.db);
      const row = (await handle.db.select().from(servers).where(eq(servers.id, 'legacy-1')))[0];
      expect(row).toMatchObject({ id: 'legacy-1', name: 'Existing World', loader: 'fabric', idleStopMinutes: null });
    } finally {
      handle?.close();
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
