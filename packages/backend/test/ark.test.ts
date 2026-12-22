import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { writeZip } from '../src/archive/zip-writer.js';
import { servers } from '../src/db/schema.js';
import { listedPlayers, parseListPlayers } from '../src/games/ark/adapter.js';
import { getSectionValue, setSectionValue } from '../src/games/ark/ini.js';
import { decodePackets, encodePacket } from '../src/lib/rcon.js';
import { createInstallerRunner } from '../src/installer/runner.js';
import { realSpawner } from '../src/process/spawner.js';
import { SteamCmd } from '../src/steam/steamcmd.js';
import { FakeModrinth } from './fake-modrinth.js';
import { createTestDb, testConfig, type TestDb } from './helpers.js';
import { freePort, waitFor } from './server-env.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

describe('ARK helpers', () => {
  it('encodes and decodes RCON packets, also split across chunks', () => {
    const one = encodePacket(7, 2, 'ListPlayers');
    expect(one.readInt32LE(0)).toBe(10 + 'ListPlayers'.length);
    const both = Buffer.concat([one, encodePacket(8, 0, 'ok')]);
    const first = decodePackets(both.subarray(0, 20));
    expect(first.packets).toEqual([]);
    const all = decodePackets(both);
    expect(all.packets).toEqual([
      { id: 7, type: 2, body: 'ListPlayers' },
      { id: 8, type: 0, body: 'ok' },
    ]);
    expect(all.rest.length).toBe(0);
  });

  it('reads the player list', () => {
    expect(parseListPlayers('\n0. Bob, 76561198000000001\n1. Alice Smith, 76561198000000002\n ')).toEqual([
      { name: 'Bob', steamId: '76561198000000001' },
      { name: 'Alice Smith', steamId: '76561198000000002' },
    ]);
    expect(parseListPlayers('No Players Connected')).toEqual([]);
    // Survival Ascended: Epic accounts
    expect(parseListPlayers('0. Bob, 0002a1b2c3d4e5f6a7b8c9d0e1f2a3b4')).toEqual([{ name: 'Bob', steamId: '0002a1b2c3d4e5f6a7b8c9d0e1f2a3b4' }]);
  });

  it('counts nobody only when the server says so', () => {
    expect(listedPlayers('No Players Connected \n')).toMatchObject({ names: [], count: 0 });
    expect(listedPlayers('0. Bob, 76561198000000001\n1. Al, unknown-id')).toMatchObject({ names: ['Bob'], count: 2 });
    for (const unclear of ['', ' ', 'Server received, But no response!!', '0. Bob, unknown-id']) expect(listedPlayers(unclear), unclear).toMatchObject({ names: null, count: null });
  });

  it('sets values inside their ini section', () => {
    const text = '[SessionSettings]\nSessionName=X\n\n[ServerSettings]\nServerPVE=True\n\n[/Script/Engine.GameSession]\nMaxPlayers=70\n';
    const next = setSectionValue(text, 'ServerSettings', 'ActiveMods', '1,2');
    expect(next).toBe('[SessionSettings]\nSessionName=X\n\n[ServerSettings]\nServerPVE=True\nActiveMods=1,2\n\n[/Script/Engine.GameSession]\nMaxPlayers=70\n');
    expect(getSectionValue(next, 'ServerSettings', 'ActiveMods')).toBe('1,2');
    expect(getSectionValue(setSectionValue(next, 'ServerSettings', 'ActiveMods', null), 'ServerSettings', 'ActiveMods')).toBeUndefined();
    expect(setSectionValue('', 'ServerSettings', 'ActiveMods', '5')).toBe('[ServerSettings]\nActiveMods=5\n');
  });
});

describe.runIf(process.platform === 'linux')('an ARK server', () => {
  let t: TestDb;
  let app: FastifyInstance;
  beforeEach(async () => {
    t = await createTestDb();
    const steamScript = path.join(t.dir, 'steamcmd.sh');
    await writeFile(steamScript, `#!/bin/bash\nexec "${process.execPath}" "${path.join(HERE, 'fake-steamcmd.mjs')}" "$@"\n`);
    app = buildApp({
      db: t.db,
      config: testConfig(t.dir),
      modrinth: new FakeModrinth().api(),
      javaStandardRoots: [],
      portProbe: async () => 'free',
      readinessIntervalMs: 50,
      workshopApi: { details: async (ids) => ids.map((id) => ({ id, found: true, title: `Mod ${id}`, previewUrl: null, sizeBytes: 1, updatedAt: 1, modIds: [], mapFolders: [], forZomboid: false, appId: 346110 })) },
      steamCmd: new SteamCmd({ dir: path.join(t.dir, 'steamcmd'), runner: createInstallerRunner(realSpawner), configuredPath: steamScript }),
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    await t.cleanup();
  });

  const call = async <T = Record<string, unknown>>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: unknown) => {
    const res = await app.inject({ method, url, ...(body === undefined ? {} : { payload: body as object }) });
    return { status: res.statusCode, body: res.json<T>() };
  };

  it('runs through RCON: ready, commands, players, kick by name, clean stop with SaveWorld, backup and mods', async () => {
    const rconPort = await freePort();
    const created = await call<{ server: { id: string; port: number; gameSettings: string } }>('POST', '/api/servers', { game: 'ark', name: 'Dino Land', map: 'Ragnarok', rconPort });
    expect(created.status).toBe(201);
    const id = created.body.server.id;
    const settings = JSON.parse(created.body.server.gameSettings) as { peerPort: number; queryPort: number; rconPort: number; adminPassword: string };
    expect(created.body.server.port).toBe(7777);
    expect(settings).toMatchObject({ peerPort: 7778, queryPort: 27015, rconPort });
    await waitFor(async () => (await call<{ server: { installState: string } }>('GET', `/api/servers/${id}`)).body.server.installState === 'installed' || undefined, 15_000);

    // mods go into GameUserSettings.ini and switch on -automanagedmods (SteamCMD is copied next to the engine)
    expect((await call('GET', '/api/ark/workshop/lookup?q=731604991')).body).toMatchObject({ item: { id: '731604991', title: 'Mod 731604991' } });
    const saved = await call<{ mods: Array<{ id: string }> }>('PUT', `/api/servers/${id}/ark-mods`, { mods: ['731604991', '1404697612'] });
    expect(saved.body.mods.map((mod) => mod.id)).toEqual(['731604991', '1404697612']);
    const gus = await readFile(path.join(t.dir, 'servers', id, 'server', 'ShooterGame', 'Saved', 'Config', 'LinuxServer', 'GameUserSettings.ini'), 'utf8');
    expect(getSectionValue(gus, 'ServerSettings', 'ActiveMods')).toBe('731604991,1404697612');

    const started = await call('POST', `/api/servers/${id}/start`);
    if (started.status !== 200) throw new Error(JSON.stringify(started.body));
    const status = async () => (await call<{ server: { status: { state: string; players: string[] } } }>('GET', `/api/servers/${id}`)).body.server.status;
    await waitFor(async () => (await status()).state === 'online' || undefined, 10_000).catch(async (error: unknown) => {
      const lines = (await call<{ lines: Array<{ text: string }> }>('GET', `/api/servers/${id}/console/history`)).body.lines.map((line) => line.text);
      throw new Error(`${String(error)} ${JSON.stringify(await status())} ${lines.join(' | ')}`);
    });
    const args = JSON.parse(await readFile(path.join(t.dir, 'servers', id, 'server', 'ShooterGame', 'Binaries', 'Linux', 'fake-ark-args.json'), 'utf8')) as string[];
    expect(args).toEqual([
      `Ragnarok?listen?SessionName=Dino Land?Port=7777?QueryPort=27015?MaxPlayers=70?RCONEnabled=True?RCONPort=${rconPort}?ServerAdminPassword=${settings.adminPassword}`,
      '-server',
      '-log',
      '-automanagedmods',
    ]);

    await waitFor(async () => (await status()).players.length === 2 || undefined, 10_000);
    expect((await status()).players).toEqual(['Bob', 'Alice Smith']);
    expect((await call('POST', `/api/servers/${id}/game-players/kick`, { name: 'Alice Smith' })).body).toEqual({ sent: 'KickPlayer 76561198000000002' });
    expect((await call('POST', `/api/servers/${id}/game-players/ban`, { name: 'Nobody' })).body).toMatchObject({ error: { code: 'PLAYER_ID_UNKNOWN' } });
    expect((await call('POST', `/api/servers/${id}/command`, { command: 'Broadcast hi' })).status).toBeLessThan(300);
    const history = (await call<{ lines: Array<{ text: string; stream: string }> }>('GET', `/api/servers/${id}/console/history`)).body.lines;
    expect(history.some((line) => line.stream === 'stdout' && line.text === 'Kicked 76561198000000002')).toBe(true);
    expect(history.some((line) => line.text.includes(settings.adminPassword))).toBe(false);

    await call('POST', `/api/servers/${id}/stop`);
    await waitFor(async () => (await status()).state === 'offline' || undefined, 10_000);
    await readFile(path.join(t.dir, 'servers', id, 'server', 'ShooterGame', 'Saved', 'SavedArks', 'Ragnarok.ark'), 'utf8');

    expect((await call('POST', `/api/servers/${id}/backups`, { includeConfig: true })).status).toBe(202);
    await waitFor(async () => (await call<{ backups: Array<{ status: string }> }>('GET', `/api/servers/${id}/backups`)).body.backups[0]?.status === 'ok' || undefined, 10_000);
    expect((await call<{ backups: Array<{ worlds: string[]; includesConfig: boolean }> }>('GET', `/api/servers/${id}/backups`)).body.backups[0]).toMatchObject({ worlds: ['SavedArks'], includesConfig: true });
  }, 60_000);

  it('keeps the encoding of a settings file and shows its text without the byte order mark', async () => {
    const created = await call<{ server: { id: string } }>('POST', '/api/servers', { game: 'ark', name: 'Dino Land' });
    const id = created.body.server.id;
    await waitFor(async () => (await call<{ server: { installState: string } }>('GET', `/api/servers/${id}`)).body.server.installState === 'installed' || undefined, 15_000);
    const folder = path.join(t.dir, 'servers', id, 'server', 'ShooterGame', 'Saved', 'Config', 'LinuxServer');
    await mkdir(folder, { recursive: true });
    const file = path.join(folder, 'GameUserSettings.ini');
    const url = `/api/servers/${id}/config-files/gameusersettings`;
    const le = (text: string): Buffer => Buffer.from(`\ufeff${text}`, 'utf16le');
    const before = '[SessionSettings]\r\nSessionName=Dinohöhle\r\n';
    const after = `${before}\r\n[ServerSettings]\r\nXPMultiplier=2\r\n`;
    const encodings: Array<[string, (text: string) => Buffer]> = [
      ['UTF-16 LE', le],
      ['UTF-16 BE', (text) => le(text).swap16()],
      ['UTF-8 with a mark', (text) => Buffer.from(`\ufeff${text}`)],
      ['UTF-8', (text) => Buffer.from(text)],
    ];
    for (const [name, encode] of encodings) {
      await writeFile(file, encode(before));
      expect((await call('GET', url)).body['text'], name).toBe(before);
      const saved = await call('PUT', url, { text: after });
      expect([saved.status, saved.body['text']], name).toEqual([200, after]);
      expect((await readFile(file)).equals(encode(after)), name).toBe(true);
      expect((await call('GET', url)).body['text'], name).toBe(after);
    }

    // what is saved can be opened again: the size counts as it is on the disk
    await writeFile(file, le(before));
    const tooLarge = await call<{ error: { code: string } }>('PUT', url, { text: 'a'.repeat(600 * 1024) });
    expect([tooLarge.status, tooLarge.body.error.code]).toEqual([413, 'CONFIG_FILE_TOO_LARGE']);
    expect((await readFile(file)).equals(le(before))).toBe(true);

    // a new file is plain UTF-8
    expect((await call('PUT', `/api/servers/${id}/config-files/game`, { text: '; für alle\n' })).status).toBe(200);
    expect(await readFile(path.join(folder, 'Game.ini'))).toEqual(Buffer.from('; für alle\n'));
  }, 60_000);

  it('keeps UTF-16LE encoding, byte order mark and umlauts when saving Workshop mods and adding or removing an uploaded mod', async () => {
    const created = await call<{ server: { id: string } }>('POST', '/api/servers', { game: 'ark', name: 'Dino Land' });
    expect(created.status).toBe(201);
    const id = created.body.server.id;
    await waitFor(async () => (await call<{ server: { installState: string } }>('GET', `/api/servers/${id}`)).body.server.installState === 'installed' || undefined, 15_000);

    const folder = path.join(t.dir, 'servers', id, 'server', 'ShooterGame', 'Saved', 'Config', 'LinuxServer');
    await mkdir(folder, { recursive: true });
    const file = path.join(folder, 'GameUserSettings.ini');
    const le = (text: string): Buffer => Buffer.from(`\ufeff${text}`, 'utf16le');
    const initial = '[SessionSettings]\nSessionName=Dinohöhle\n\n[ServerSettings]\nServerPVE=True\n';
    await writeFile(file, le(initial));

    const readUtf16Le = async (): Promise<string> => {
      const raw = await readFile(file);
      expect(raw[0]).toBe(0xff);
      expect(raw[1]).toBe(0xfe);
      const text = new TextDecoder('utf-16le').decode(raw);
      expect(raw.equals(le(text))).toBe(true);
      expect(text).toContain('SessionName=Dinohöhle');
      expect(text).toContain('ServerPVE=True');
      return text;
    };

    // saving Workshop mods preserves UTF-16LE and sets ActiveMods
    const saved = await call<{ mods: Array<{ id: string }> }>('PUT', `/api/servers/${id}/ark-mods`, { mods: ['731604991', '1404697612'] });
    expect(saved.status).toBe(200);
    expect(saved.body.mods.map((mod) => mod.id)).toEqual(['731604991', '1404697612']);
    expect(getSectionValue(await readUtf16Le(), 'ServerSettings', 'ActiveMods')).toBe('731604991,1404697612');
    expect((await call<{ mods: Array<{ id: string }> }>('GET', `/api/servers/${id}/ark-mods`)).body.mods.map((mod) => mod.id)).toEqual(['731604991', '1404697612']);

    // uploading a custom mod adds it to ActiveMods and lists it as active
    const zipPath = path.join(t.dir, 'ark-mod.zip');
    const now = Date.now();
    await writeZip(zipPath, [
      { kind: 'dir', name: 'Mods', mtimeMs: now, mode: 0o755 },
      { kind: 'bytes', name: 'Mods/123456.mod', data: Buffer.from('mod'), mtimeMs: now, mode: 0o644 },
      { kind: 'dir', name: 'Mods/123456', mtimeMs: now, mode: 0o755 },
      { kind: 'bytes', name: 'Mods/123456/Thing.uasset', data: Buffer.from('asset'), mtimeMs: now, mode: 0o644 },
    ]);
    const uploadRes = await app.inject({
      method: 'POST',
      url: `/api/servers/${id}/custom-mods?fileName=ark-mod.zip`,
      headers: { 'content-type': 'application/octet-stream' },
      payload: await readFile(zipPath),
    });
    expect(uploadRes.statusCode, uploadRes.body).toBe(200);
    expect(getSectionValue(await readUtf16Le(), 'ServerSettings', 'ActiveMods')).toBe('731604991,1404697612,123456');
    const listed = await call<{ mods: Array<{ id: string; active: boolean | null }> }>('GET', `/api/servers/${id}/custom-mods`);
    expect(listed.body.mods).toMatchObject([{ id: '123456', active: true }]);

    // saving Workshop mods again keeps the uploaded custom mod active
    expect((await call('PUT', `/api/servers/${id}/ark-mods`, { mods: ['731604991'] })).status).toBe(200);
    expect(getSectionValue(await readUtf16Le(), 'ServerSettings', 'ActiveMods')).toBe('731604991,123456');

    // removing the uploaded custom mod removes it from ActiveMods while keeping encoding and umlauts
    const removed = await call<{ mods: Array<{ id: string }> }>('DELETE', `/api/servers/${id}/custom-mods/123456`);
    expect(removed.status).toBe(200);
    expect(removed.body.mods).toEqual([]);
    expect(getSectionValue(await readUtf16Le(), 'ServerSettings', 'ActiveMods')).toBe('731604991');
  }, 60_000);

  it('refuses names that would break the command line and taken ports', async () => {
    for (const bad of ['a?b', 'a"b', 'a\\b', 'a\nb', 'a\u0007b', 'a\u007fb']) {
      expect((await call('POST', '/api/servers', { game: 'ark', name: bad })).status, JSON.stringify(bad)).toBe(400);
    }
    const zomboid = await call<{ server: { port: number } }>('POST', '/api/servers', { game: 'zomboid', name: 'Knox', port: 7777 });
    expect(zomboid.status).toBe(201);
    const ark = await call<{ server: { port: number } }>('POST', '/api/servers', { game: 'ark', name: 'Ark' });
    expect(ark.body.server.port).toBe(7779);
    await waitFor(async () => (await call<{ servers: Array<{ installState: string }> }>('GET', '/api/servers')).body.servers.every((row) => row.installState !== 'installing' && row.installState !== 'pending') || undefined, 20_000);
  }, 60_000);

  it('refuses bad names on rename and sanitises a stored bad name at start', async () => {
    const rconPort = await freePort();
    const created = await call<{ server: { id: string; gameSettings: string } }>('POST', '/api/servers', { game: 'ark', name: 'Dino Land', rconPort });
    expect(created.status).toBe(201);
    const id = created.body.server.id;
    await waitFor(async () => (await call<{ server: { installState: string } }>('GET', `/api/servers/${id}`)).body.server.installState === 'installed' || undefined, 15_000);

    for (const bad of ['Dino?Port=1', 'Dino"Bad', 'Dino\\Bad']) {
      const res = await call<{ error: { code: string } }>('PATCH', `/api/servers/${id}`, { name: bad });
      expect([res.status, res.body.error.code], JSON.stringify(bad)).toEqual([422, 'VALUE_INVALID']);
    }
    expect((await call('PATCH', `/api/servers/${id}`, { name: 'Dino\nBad' })).status).toBe(400);
    expect((await call('PATCH', `/api/servers/${id}`, { name: 'Dino Clean' })).status).toBe(200);

    // a server row that already has a bad name stored can still change other fields and still starts safely
    const storedBad = 'Dino?ServerAdminPassword=evil\n"\\';
    await t.db.update(servers).set({ name: storedBad }).where(eq(servers.id, id));
    expect((await call('PATCH', `/api/servers/${id}`, { autoStart: true })).status).toBe(200);
    expect((await call('PATCH', `/api/servers/${id}`, { name: 'Dino?Keep' })).status).toBe(422);

    const started = await call('POST', `/api/servers/${id}/start`);
    if (started.status !== 200) throw new Error(JSON.stringify(started.body));
    const status = async () => (await call<{ server: { status: { state: string } } }>('GET', `/api/servers/${id}`)).body.server.status;
    await waitFor(async () => (await status()).state === 'online' || undefined, 10_000);
    const args = JSON.parse(await readFile(path.join(t.dir, 'servers', id, 'server', 'ShooterGame', 'Binaries', 'Linux', 'fake-ark-args.json'), 'utf8')) as string[];
    const settings = JSON.parse(created.body.server.gameSettings) as { adminPassword: string };
    expect(args[0]).toBe(
      `TheIsland?listen?SessionName=DinoServerAdminPassword=evil?Port=7777?QueryPort=27015?MaxPlayers=70?RCONEnabled=True?RCONPort=${rconPort}?ServerAdminPassword=${settings.adminPassword}`,
    );
    await call('POST', `/api/servers/${id}/stop`);
    await waitFor(async () => (await status()).state === 'offline' || undefined, 10_000);
  }, 60_000);
});
