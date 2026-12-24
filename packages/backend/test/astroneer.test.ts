import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { TarSource } from '../src/archive/tar.js';
import { writeZip } from '../src/archive/zip-writer.js';
import { servers, type Server } from '../src/db/schema.js';
import { AstroneerAdapter, engineFile, findPublicAddress, onlinePlayers, parseAstroneerSettings, serverSettingsFile, type AstroneerSettings } from '../src/games/astroneer/adapter.js';
import { iniValue, setIniValues } from '../src/games/astroneer/ini.js';
import { createInstallerRunner } from '../src/installer/runner.js';
import { astroCommand, MAX_ANSWER_CHARS, type AstroConsole } from '../src/lib/astro-console.js';
import { isPublicIPv4 } from '../src/lib/network.js';
import { realSpawner } from '../src/process/spawner.js';
import { SteamCmd } from '../src/steam/steamcmd.js';
import { FakeModrinth } from './fake-modrinth.js';
import { createTestDb, testConfig, type TestDb } from './helpers.js';
import { freePort, scratchDir, waitFor } from './server-env.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SECTION = '/Script/Astro.AstroServerSettings';
const PASSWORD = 'console-password-1';

describe('the console of an Astroneer server', () => {
  const open: net.Server[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  });

  // `answer` gets the command once the password and the command have arrived
  const listen = async (answer: (command: string, socket: net.Socket) => void): Promise<{ port: number; received: string[] }> => {
    const received: string[] = [];
    const server = net.createServer((socket) => {
      let text = '';
      socket.on('error', () => undefined);
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        text += chunk;
        const [, command] = /^[^\n]*\n([^\n]*)\n$/.exec(text) ?? [];
        if (command === undefined) return;
        received.push(text);
        answer(command, socket);
      });
    });
    open.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { port: (server.address() as net.AddressInfo).port, received };
  };
  const target = (port: number) => ({ port, password: PASSWORD, quietMs: 60, silentMs: 150, timeoutMs: 1000 });

  it('sends the password first and puts an answer of several pieces together', async () => {
    const { port, received } = await listen((_command, socket) => {
      const bytes = Buffer.from('{"serverName":"Süd"}\r\n');
      // the first piece ends in the middle of a letter
      socket.write(bytes.subarray(0, 17));
      setTimeout(() => socket.write(bytes.subarray(17)), 100);
    });
    expect(await astroCommand(target(port), 'DSServerStatistics')).toBe('{"serverName":"Süd"}');
    expect(received).toEqual([`${PASSWORD}\nDSServerStatistics\n`]);
  });

  it('waits for the rest when a piece happens to end with a line break', async () => {
    const { port } = await listen((_command, socket) => {
      socket.write('{\r\n');
      setTimeout(() => socket.write('"a":1}\r\n'), 20);
    });
    expect(await astroCommand(target(port), 'DSListGames')).toBe('{\r\n"a":1}');
  });

  it('takes silence and a closed connection for no answer', async () => {
    const silent = await listen(() => undefined);
    expect(await astroCommand(target(silent.port), 'DSSaveGame')).toBe('');
    const closed = await listen((_command, socket) => socket.destroy());
    expect(await astroCommand(target(closed.port), 'DSServerShutdown')).toBe('');
  });

  it('ends an answer that never ends, by time and by size', async () => {
    const slow = await listen((_command, socket) => socket.write('{"half":'));
    expect(await astroCommand({ ...target(slow.port), timeoutMs: 200 }, 'DSListPlayers')).toBe('{"half":');
    const huge = await listen((_command, socket) => socket.write('x'.repeat(MAX_ANSWER_CHARS + 1)));
    await expect(astroCommand(target(huge.port), 'DSListPlayers')).rejects.toMatchObject({ code: 'GAME_CONSOLE_UNREACHABLE' });
  });

  it('refuses several lines and names no password when nobody listens', async () => {
    const port = await freePort();
    await expect(astroCommand(target(port), 'DSSaveGame\nDSServerShutdown')).rejects.toMatchObject({ code: 'COMMAND_INVALID' });
    const error = await astroCommand(target(port), 'DSSaveGame').catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'GAME_CONSOLE_UNREACHABLE' });
    expect(`${String(error)}${JSON.stringify(error)}`).not.toContain(PASSWORD);
  });

  it('runs the commands for one server one after the other, also after one failed', async () => {
    let connected = 0;
    let most = 0;
    const { port, received } = await listen((command, socket) => {
      connected += 1;
      most = Math.max(most, connected);
      setTimeout(() => {
        connected -= 1;
        socket.write(command === 'big' ? 'x'.repeat(MAX_ANSWER_CHARS + 1) : `${command}\r\n`);
      }, 40);
    });
    const results = await Promise.allSettled(['one', 'big', 'two', 'three'].map((command) => astroCommand(target(port), command)));
    expect(results.map((result) => (result.status === 'fulfilled' ? result.value : 'failed'))).toEqual(['one', 'failed', 'two', 'three']);
    expect(received.map((text) => text.split('\n')[1])).toEqual(['one', 'big', 'two', 'three']);
    expect(most).toBe(1);
  });

  it('does not let one server wait for another', async () => {
    const silent = await listen(() => undefined);
    const quick = await listen((_command, socket) => socket.end('ok\r\n'));
    const order: string[] = [];
    await Promise.all([
      astroCommand({ ...target(silent.port), silentMs: 400 }, 'a').then(() => order.push('silent')),
      astroCommand(target(quick.port), 'b').then(() => order.push('quick')),
    ]);
    expect(order).toEqual(['quick', 'silent']);
  });
});

describe('Astroneer: values in the ini files', () => {
  it('makes a new file, adds to a section and keeps everything else with its line ends', () => {
    expect(setIniValues('', 'URL', { Port: 8777 })).toBe('[URL]\nPort=8777\n');
    expect(setIniValues('[Core.Log]\r\nGlobal=off', 'URL', { Port: 8777 })).toBe('[Core.Log]\r\nGlobal=off\r\n\r\n[URL]\r\nPort=8777\r\n');
    const text = '; mine\r\n[URL]\r\nMap=Terran\r\n\r\n[Other]\r\nPort=1\r\n';
    const next = setIniValues(text, 'URL', { Port: 8777 });
    expect(next).toBe('; mine\r\n[URL]\r\nMap=Terran\r\nPort=8777\r\n\r\n[Other]\r\nPort=1\r\n');
    expect(setIniValues(next, 'URL', { Port: 8777 })).toBe(next);
  });

  it.each([
    ['repeated', 'ConsolePort=1\nConsolePort=2\n'],
    ['in another letter case', 'consoleport=1\nCONSOLEPORT=2\n'],
    ['with spaces', '  ConsolePort = 1\nConsolePort\t=2\n'],
    ['as an addition or with an index', '+ConsolePort=1\n!ConsolePort=x\nConsolePort[0]=2\n'],
    ['in a repeated section', `ConsolePort=1\n[Other]\nx=1\n[${SECTION.toUpperCase()}]\nConsolePort=2\n`],
    ['behind a lone carriage return', 'x=1\rConsolePort=1\n'],
  ])('leaves one value of a key that is %s', (_form, lines) => {
    const next = setIniValues(`[${SECTION}]\n${lines}Keep=1\nKeep=2\n`, SECTION, { ConsolePort: 1234 });
    expect(next.split('\n').filter((line) => /consoleport/i.test(line))).toEqual(['ConsolePort=1234']);
    // the server repeats keys of its own, which stay
    expect(next).toContain('Keep=1\nKeep=2\n');
    expect(iniValue(next, SECTION, 'ConsolePort')).toBe('1234');
    expect(setIniValues(next, SECTION, { ConsolePort: null })).not.toMatch(/consoleport/i);
  });

  it('lets no value begin another line, and quotes what Unreal would cut', () => {
    const next = setIniValues('', SECTION, { ServerName: 'A\r\nConsolePassword=evil\u2028"\\', ServerPassword: "p$&a$'b", OwnerName: 'a|b//c', On: true, Off: false });
    expect(next).toBe(`[${SECTION}]\nServerName=AConsolePassword=evil\nServerPassword=p$&a$'b\nOwnerName="a|b//c"\nOn=True\nOff=False\n`);
    expect(iniValue(next, SECTION, 'OwnerName')).toBe('a|b//c');
    expect(iniValue(next, SECTION, 'ConsolePassword')).toBeUndefined();
  });
});

describe('Astroneer: the public address', () => {
  const answering = (body: string, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch;

  it('knows which addresses the internet can reach', () => {
    for (const address of ['8.8.8.8', '1.2.3.4', '100.63.255.255', '100.128.0.1', '172.32.0.1', '223.255.255.255']) expect(isPublicIPv4(address), address).toBe(true);
    for (const address of ['', 'host.example', '1.2.3', '1.2.3.4:8777', '::1', '2001:4860:4860::8888', '0.0.0.0', '0.1.2.3', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.1.1', '172.16.0.1', '192.168.178.2', '192.0.2.1', '198.18.0.1', '203.0.113.7', '224.0.0.1', '240.0.0.1', '255.255.255.255']) {
      expect(isPublicIPv4(address), address).toBe(false);
    }
  });

  it('asks api.ipify.org and takes nothing but a public IPv4 address', async () => {
    const asked: string[] = [];
    const fetcher = (async (url: string | URL | Request) => {
      asked.push(String(url));
      return new Response('8.8.4.4\n');
    }) as typeof fetch;
    expect(await findPublicAddress(fetcher)).toBe('8.8.4.4');
    expect(asked.map((url) => new URL(url).href)).toEqual(['https://api.ipify.org/']);
    for (const body of ['192.168.1.2', '<html>', '', '8.8.8.8 8.8.8.8', '8.8.8.8'.padEnd(500)]) expect(await findPublicAddress(answering(body)), body).toBeNull();
    expect(await findPublicAddress(answering('8.8.8.8', 503))).toBeNull();
    expect(await findPublicAddress(async () => Promise.reject(new Error('offline')))).toBeNull();
    // a redirect to another host is not followed
    expect(await findPublicAddress(async () => new Response(null, { status: 302, headers: { location: 'https://example.com/' } }))).toBeNull();
  });
});

const SETTINGS: AstroneerSettings = { maxPlayers: 8, password: '', ownerName: '', publicIp: '8.8.8.8', encryption: true, rconPort: 1234, rconPassword: PASSWORD };
const serverOf = (settings: Partial<AstroneerSettings> = {}, columns: Partial<Server> = {}): Server =>
  ({ id: 'astro', name: 'Sylva', port: 8777, gameSettings: JSON.stringify({ ...SETTINGS, ...settings }), ...columns }) as Server;

describe('Astroneer: the start', () => {
  const setup = async (options: Partial<ConstructorParameters<typeof AstroneerAdapter>[0]> = {}) => {
    const dir = await scratchDir('wf-astroneer-');
    await mkdir(path.join(dir, 'server'), { recursive: true });
    await writeFile(path.join(dir, 'server', 'AstroServer.exe'), 'exe', { mode: 0o755 });
    const adapter = new AstroneerAdapter({
      steam: { directory: dir } as SteamCmd,
      protonRoot: path.join(dir, 'proton'),
      platform: 'win32',
      fetch: async () => Promise.reject(new Error('the test must not go online')),
      ...options,
    });
    const plan = async (server: Server) => {
      const start = await adapter.planStart(server, dir);
      if (start.kind !== 'launch') throw new Error(start.kind);
      return { ...start.plan, noteKeys: start.plan.notes.map((note) => note.ref.key) };
    };
    const put = async (file: string, content: string | Buffer): Promise<void> => {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
    };
    return { dir, adapter, plan, put, settings: () => readFile(serverSettingsFile(dir), 'utf8'), engine: () => readFile(engineFile(dir), 'utf8') };
  };

  it('writes both files for a new server', async () => {
    const { dir, plan, settings, engine } = await setup();
    const start = await plan(serverOf({ password: 'join me', ownerName: 'Bob' }));
    expect(await settings()).toBe(
      `[${SECTION}]\nPublicIP=8.8.8.8\nServerName=Sylva\nServerPassword=join me\nMaximumPlayerCount=8\nConsolePort=1234\nConsolePassword=${PASSWORD}\nOwnerName=Bob\nOwnerGuid=0\nActiveSaveFileDescriptiveName=SAVE_1\n`,
    );
    expect(await engine()).toBe('[URL]\nPort=8777\n');
    expect(start).toMatchObject({ command: path.join(dir, 'server', 'AstroServer.exe'), args: [], cwd: path.join(dir, 'server'), redact: [PASSWORD, 'join me'], noteKeys: ['ASTRONEER_ADDRESS'] });
    expect(start.notes[0]?.text).toContain('8.8.8.8:8777');
  });

  it('keeps what the game and the user wrote, also the save chosen in the game', async () => {
    const { dir, plan, put, settings } = await setup();
    const text = `[${SECTION}]\r\nbLoadAutoSave=True\r\nPublicIP=1.2.3.4\r\nServerName=Old\r\nActiveSaveFileDescriptiveName=BASE\r\nServerGuid=AB\r\nPlayerProperties=(PlayerGuid="1")\r\nPlayerProperties=(PlayerGuid="2")\r\n`;
    await put(serverSettingsFile(dir), text);
    await plan(serverOf());
    const next = await settings();
    expect(next).toBe(`${text.replace('1.2.3.4', '8.8.8.8').replace('ServerName=Old', 'ServerName=Sylva')}ServerPassword=\r\nMaximumPlayerCount=8\r\nConsolePort=1234\r\nConsolePassword=${PASSWORD}\r\n`);
    await plan(serverOf());
    expect(await settings()).toBe(next);
  });

  it('keeps UTF-16, which Unreal writes for names outside of ASCII', async () => {
    const { dir, plan, put } = await setup();
    const utf16 = (text: string): Buffer => Buffer.from(`\ufeff${text}`, 'utf16le');
    await put(serverSettingsFile(dir), utf16(`[${SECTION}]\r\nServerName=Süd\r\nOwnerName=Jörg\r\nOwnerGuid=77\r\n`));
    await put(engineFile(dir), utf16('[URL]\r\nPort=1\r\n'));
    await plan(serverOf({ ownerName: 'Jörg' }, { name: 'Größe' }));
    const bytes = await readFile(serverSettingsFile(dir));
    expect(bytes.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xfe]));
    expect(bytes.toString('utf16le', 2)).toMatch(/^\[.*\]\r\nServerName=Größe\r\nOwnerName=Jörg\r\nOwnerGuid=77\r\nPublicIP=8\.8\.8\.8\r\n/);
    expect(await readFile(engineFile(dir))).toEqual(utf16('[URL]\r\nPort=8777\r\n'));
  });

  it('hands the server over only when another owner is entered', async () => {
    const { dir, plan, put, settings } = await setup();
    const owned = `[${SECTION}]\nOwnerName=Bob\nOwnerGuid=111\n`;
    for (const ownerName of ['', 'Bob']) {
      await put(serverSettingsFile(dir), owned);
      await plan(serverOf({ ownerName }));
      expect(await settings()).toContain('OwnerName=Bob\nOwnerGuid=111\n');
    }
    await plan(serverOf({ ownerName: 'Alice' }));
    expect(await settings()).toContain('OwnerName=Alice\nOwnerGuid=0\n');
  });

  it('writes stored bad values without another line, and refuses a stored address of the home network', async () => {
    const { plan, settings } = await setup();
    const start = await plan(serverOf({ password: 'a\nPublicIP=1.1.1.1', ownerName: 'x"\r\n[URL]', rconPassword: 'secret\nsecret' }, { name: 'S\nConsolePort=1' }));
    const text = await settings();
    expect(text.split('\n').filter((line) => line.startsWith('['))).toEqual([`[${SECTION}]`]);
    expect(text).toContain('ServerName=SConsolePort=1\nServerPassword=aPublicIP=1.1.1.1\n');
    expect(text).toContain('ConsolePassword=secretsecret\nOwnerName=x[URL]\n');
    expect(start.redact).toEqual(expect.arrayContaining(['secretsecret', 'aPublicIP=1.1.1.1']));
    await expect(plan(serverOf({ publicIp: '192.168.178.20' }))).rejects.toMatchObject({ statusCode: 422, code: 'PUBLIC_IP_INVALID' });
  });

  it('asks for the address at every start, falls back to the last one and otherwise says what to do', async () => {
    let answer: string | null = null;
    const { plan, settings } = await setup({ fetch: (async () => (answer === null ? Promise.reject(new Error('offline')) : new Response(answer))) as unknown as typeof fetch });
    const server = serverOf({ publicIp: '' });
    await expect(plan(server)).rejects.toMatchObject({ statusCode: 502, code: 'PUBLIC_IP_UNKNOWN' });
    answer = '8.8.4.4';
    expect((await plan(server)).noteKeys).toEqual(['ASTRONEER_ADDRESS']);
    answer = null;
    const kept = await plan(server);
    expect(kept.notes.map((note) => note.ref)).toEqual([
      { key: 'ASTRONEER_ADDRESS', params: { address: '8.8.4.4', port: 8777 } },
      { key: 'ASTRONEER_ADDRESS_KEPT', params: { address: '8.8.4.4' } },
    ]);
    answer = '1.1.1.1';
    await plan(server);
    expect(iniValue(await settings(), SECTION, 'PublicIP')).toBe('1.1.1.1');
  });

  it('switches the encryption off in Engine.ini and on again', async () => {
    const { dir, plan, put, engine } = await setup();
    await put(engineFile(dir), '[SystemSettings]\nr.Shadow=1\nNet.allowencryption=True\n');
    expect((await plan(serverOf({ encryption: false }))).noteKeys).toEqual(['ASTRONEER_ADDRESS', 'ASTRONEER_ENCRYPTION_OFF']);
    expect(await engine()).toBe('[SystemSettings]\nr.Shadow=1\nnet.AllowEncryption=False\n\n[URL]\nPort=8777\n');
    expect((await plan(serverOf())).noteKeys).toEqual(['ASTRONEER_ADDRESS']);
    expect(await engine()).toBe('[SystemSettings]\nr.Shadow=1\n\n[URL]\nPort=8777\n');
  });

  it.each([
    ['GE-Proton10-26', true, true],
    ['GE-Proton9-1', true, true],
    ['GE-Proton10-26', false, false],
    ['GE-Proton11-1', true, false],
  ])('%s with encryption %s: warns %s', async (version, encryption, warns) => {
    const { dir, plan, put } = await setup({ platform: 'linux' });
    await put(path.join(dir, 'proton', version, 'proton'), '');
    const start = await plan(serverOf({ encryption }));
    expect(start.noteKeys.includes('ASTRONEER_PROTON_OLD')).toBe(warns);
    expect(start).toMatchObject({ args: [path.join(dir, 'server', 'AstroServer.exe')], winePrefix: path.join(dir, 'proton-prefix', 'pfx') });
  });

  it.skipIf(process.platform === 'win32')('refuses settings and programs that lead out of the server folder', async () => {
    const { dir, adapter, plan, put } = await setup();
    const outside = await scratchDir('wf-outside-');
    await writeFile(path.join(outside, 'secret'), 'top secret');
    await put(engineFile(dir), '');
    await symlink(path.join(outside, 'secret'), serverSettingsFile(dir));
    await expect(plan(serverOf())).rejects.toMatchObject({ code: 'SERVER_FILE_OUTSIDE' });
    expect(await readFile(path.join(outside, 'secret'), 'utf8')).toBe('top secret');
    // the save games may lie on another disk
    await symlink(outside, path.join(dir, 'server', 'Astro', 'Saved', 'SaveGames'));
    await symlink(outside, path.join(dir, 'server', 'Engine'));
    await expect(adapter.checkInstallFolder(serverOf(), dir)).rejects.toMatchObject({ code: 'SERVER_FILE_OUTSIDE' });
  });
});

describe('Astroneer: settings, players and commands', () => {
  const setup = (answers: Record<string, string> = {}, down: string[] = []) => {
    const sent: string[] = [];
    const console: AstroConsole = async (target, command) => {
      expect(target).toEqual({ port: 1234, password: PASSWORD });
      sent.push(command);
      if (down.includes(command)) throw new Error('refused');
      return answers[command] ?? '';
    };
    return { sent, adapter: new AstroneerAdapter({ steam: {} as SteamCmd, protonRoot: '', platform: 'win32', console }) };
  };
  const PLAYERS = JSON.stringify({ playerInfo: [{ playerGuid: '1', playerName: 'Bob', inGame: true }, { playerGuid: '2', playerName: '', inGame: true }, { playerGuid: '3', playerName: 'Carl', inGame: false }, null] });

  it('gives a new server its own ports and a password for the console, and checks the values', async () => {
    const { adapter } = setup();
    const create = (body: Record<string, unknown>, others: Server[] = []) => adapter.createColumns({ game: 'astroneer', name: 'Sylva', ...body }, others);
    const first = await create({});
    expect(first).toMatchObject({ port: 8777, maxRamMb: 6144 });
    const settings = parseAstroneerSettings(first as Server);
    expect(settings).toMatchObject({ maxPlayers: 8, password: '', ownerName: '', publicIp: '', encryption: true, rconPort: 1234 });
    expect(settings.rconPassword).toMatch(/^[\w-]{16}$/);
    const second = await create({ publicIp: ' 8.8.8.8 ' }, [{ ...first, id: 'a' } as Server]);
    expect([second.port, parseAstroneerSettings(second as Server).rconPort, parseAstroneerSettings(second as Server).publicIp]).toEqual([8778, 1235, '8.8.8.8']);
    for (const [body, code] of [[{ publicIp: '192.168.1.2' }, 'PUBLIC_IP_INVALID'], [{ publicIp: 'example.com' }, 'PUBLIC_IP_INVALID'], [{ password: 'a"b' }, 'VALUE_INVALID'], [{ ownerName: 'a\\b' }, 'VALUE_INVALID']] as const) {
      await expect(create(body)).rejects.toMatchObject({ statusCode: 422, code });
      await expect(adapter.applySettings(serverOf(), body)).rejects.toMatchObject({ code });
    }
    await expect(create({ maxPlayers: 9 })).rejects.toThrow();
    // a space in a password is kept as it was typed
    expect(JSON.parse((await adapter.applySettings(serverOf(), { password: ' x ' })).gameSettings ?? '')).toEqual({ ...SETTINGS, password: ' x ' });
  });

  it('is ready with the statistics of the server only', async () => {
    const dir = await scratchDir('wf-astroneer-');
    await mkdir(path.join(dir, 'server'), { recursive: true });
    await writeFile(path.join(dir, 'server', 'AstroServer.exe'), 'exe', { mode: 0o755 });
    for (const [answer, ready] of [['', false], ['{"build":', false], ['[]', false], ['{}', false], ['{"build":"1.35"}', true], ['{"serverName":"Sylva"}', true]] as const) {
      const start = await setup({ DSServerStatistics: answer }).adapter.planStart(serverOf(), dir);
      expect(start.kind === 'launch' && (await start.plan.readiness?.()), answer).toBe(ready);
    }
  });

  it('counts who is in the game, also without a name, and knows an answer that is no list', async () => {
    expect(await setup({ DSListPlayers: PLAYERS }).adapter.playerList(serverOf())).toEqual({ names: ['Bob'], count: 2 });
    expect(await setup({ DSListPlayers: '{"playerInfo":[]}' }).adapter.playerList(serverOf())).toEqual({ names: [], count: 0 });
    for (const answer of ['', '{"playerInfo":', '{}', 'null', '{"playerInfo":"x"}']) {
      expect(onlinePlayers(answer), answer).toBeNull();
      expect(await setup({ DSListPlayers: answer }).adapter.playerList(serverOf())).toEqual({ names: null, count: null });
    }
  });

  it('kicks a player who is online by name or id and passes other commands through', async () => {
    const { adapter, sent } = setup({ DSListPlayers: PLAYERS, 'DSKickPlayerGuid 1': '{"status":true}', DSListGames: '{\r\n}' });
    const run = (command: string) => adapter.sendCommand(serverOf(), '', command);
    expect(await run('kick Bob')).toEqual(['{"status":true}']);
    await run('kick "Bob"');
    expect(await run('KICK 2')).toEqual(['Kick sent for 2']);
    expect(sent.filter((command) => command !== 'DSListPlayers')).toEqual(['DSKickPlayerGuid 1', 'DSKickPlayerGuid 1', 'DSKickPlayerGuid 2']);
    await expect(run('kick Carl')).rejects.toMatchObject({ statusCode: 404, code: 'PLAYER_NOT_FOUND', params: { name: 'Carl' } });
    expect(await run('DSListGames')).toEqual(['{', '}']);
    expect(await run('DSSaveGame')).toEqual([]);
    await expect(setup().adapter.sendCommand(serverOf(), '', 'kick Bob')).rejects.toMatchObject({ code: 'GAME_CONSOLE_UNREACHABLE' });
    expect(Object.fromEntries(adapter.playerActions.map((action) => [action.id, action.command('Alice Smith')]))).toEqual({
      kick: 'kick Alice Smith',
      admin: 'DSSetPlayerCategoryForPlayerName "Alice Smith" Admin',
      whitelist: 'DSSetPlayerCategoryForPlayerName "Alice Smith" Whitelisted',
      block: 'DSSetPlayerCategoryForPlayerName "Alice Smith" Blacklisted',
      reset: 'DSSetPlayerCategoryForPlayerName "Alice Smith" Unlisted',
    });
  });

  it('saves before it stops, stops even without the save, and reports a console that is gone', async () => {
    const good = setup();
    await good.adapter.stop(serverOf());
    expect(good.sent).toEqual(['DSSaveGame', 'DSServerShutdown']);
    const unsaved = setup({}, ['DSSaveGame']);
    await unsaved.adapter.stop(serverOf());
    expect(unsaved.sent).toEqual(['DSSaveGame', 'DSServerShutdown']);
    await expect(setup({}, ['DSSaveGame', 'DSServerShutdown']).adapter.stop(serverOf())).rejects.toThrow('refused');
  });
});

describe.runIf(process.platform === 'linux')('an Astroneer server', () => {
  let t: TestDb;
  let app: FastifyInstance;
  let requested: string[];
  type ServerBody = { id: string; port: number; gameSettings: string; installState: string; status: { state: string; exitCode: number | null; players: string[]; playerCount: number | null } };

  beforeEach(async () => {
    t = await createTestDb();
    const steamScript = path.join(t.dir, 'steamcmd.sh');
    await writeFile(steamScript, `#!/bin/bash\nexec "${process.execPath}" "${path.join(HERE, 'fake-steamcmd.mjs')}" "$@"\n`);
    // a Proton that is already in place, whose Wine creates the prefix and stands in for the game
    const proton = path.join(t.dir, 'data', 'runtimes', 'proton', 'GE-Proton11-1');
    const bin = path.join(proton, 'files', 'bin');
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(proton, 'proton'), '', { mode: 0o755 });
    await writeFile(path.join(proton, 'version'), 'GE-Proton11-1');
    await writeFile(
      path.join(bin, 'wine'),
      `#!/bin/bash\ncase "$1" in\n  wineboot) mkdir -p "$WINEPREFIX"; : > "$WINEPREFIX/system.reg"; exit 0;;\n  reg) echo "\\"Graphics\\"=\\"null\\"" > "$WINEPREFIX/user.reg"; exit 0;;\nesac\nexec "${process.execPath}" "${path.join(HERE, 'fake-astroneer.mjs')}" "$@"\n`,
      { mode: 0o755 },
    );
    await writeFile(path.join(bin, 'wineserver'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
    await mkdir(path.join(t.dir, 'linux64'), { recursive: true });
    await writeFile(path.join(t.dir, 'linux64', 'steamclient.so'), 'so');
    requested = [];
    app = buildApp({
      db: t.db,
      config: testConfig(t.dir),
      modrinth: new FakeModrinth().api(),
      javaStandardRoots: [],
      portProbe: async () => 'free',
      udpProbe: async () => true,
      readinessIntervalMs: 50,
      fetch: (async (input: string | URL | Request) => {
        requested.push(new URL(String(input)).href);
        return new Response('8.8.4.4');
      }),
      steamCmd: new SteamCmd({ dir: path.join(t.dir, 'steamcmd'), runner: createInstallerRunner(realSpawner), configuredPath: steamScript }),
      saveTimings: { saveOffMs: 2000, flushMs: 2000, saveOnMs: 2000, quietMs: 300, quietMaxMs: 1500, pollMs: 50, stopWaitMs: 10_000 },
    });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    await t.cleanup();
  });

  const call = async <T = Record<string, unknown>>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: unknown) => {
    const res = await app.inject({ method, url, ...(body === undefined ? {} : { payload: body as object }) });
    return { status: res.statusCode, body: res.json<T>() };
  };
  const server = async (id: string): Promise<ServerBody> => (await call<{ server: ServerBody }>('GET', `/api/servers/${id}`)).body.server;
  const dir = (id: string, ...parts: string[]): string => path.join(t.dir, 'servers', id, ...parts);
  const saved = (id: string, ...parts: string[]): string => dir(id, 'server', 'Astro', 'Saved', ...parts);
  const create = async (body: Record<string, unknown>): Promise<ServerBody> => {
    const created = await call<{ server: ServerBody }>('POST', '/api/servers', { game: 'astroneer', ...body });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const { id } = created.body.server;
    await app.services.install.idle();
    const row = await server(id);
    expect(row.installState, await readFile(dir(id, 'install.log'), 'utf8')).toBe('installed');
    // the console of the fake listens on a port that is free on this machine
    const settings = { ...(JSON.parse(row.gameSettings) as Record<string, unknown>), rconPort: await freePort() };
    await t.db.update(servers).set({ gameSettings: JSON.stringify(settings) }).where(eq(servers.id, id));
    return row;
  };
  const until = (id: string, state: string): Promise<unknown> => waitFor(async () => (await server(id)).status.state === state || undefined, 15_000, state);
  const history = (id: string): string[] => app.services.manager.history(id).map((line) => line.text);
  const recorded = async (id: string) => JSON.parse(await readFile(dir(id, 'server', 'fake-astroneer.json'), 'utf8')) as { argv: string[]; port: number; commands: string[]; env: Record<string, string> };
  const importFile = async (id: string, fileName: string, content: Buffer) => {
    const res = await app.inject({ method: 'POST', url: `/api/servers/${id}/game-world/import?fileName=${encodeURIComponent(fileName)}`, headers: { 'content-type': 'application/octet-stream' }, payload: content });
    return { status: res.statusCode, body: res.json<{ warnings: string[]; error?: { code: string } }>() };
  };

  it('installs the Windows files, starts through Proton, lists and kicks players, saves for a backup and stops cleanly', async () => {
    const { id, port, gameSettings } = await create({ name: 'Sylva Base', password: 'space-pw', ownerName: 'Bob', maxPlayers: 4 });
    expect(port).toBe(8777);
    expect(JSON.parse(gameSettings)).toMatchObject({ rconPort: 1234, publicIp: '', encryption: true });
    expect(await readFile(dir(id, 'platform-type.txt'), 'utf8')).toBe('windows');
    // nothing is asked before a start
    expect(requested).toEqual([]);

    const started = await call<{ warnings: string[] }>('POST', `/api/servers/${id}/start`);
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    expect(started.body.warnings).toEqual([expect.stringContaining('8.8.4.4:8777')]);
    await until(id, 'online');
    expect(requested).toEqual(['https://api.ipify.org/']);
    const { rconPassword } = JSON.parse((await server(id)).gameSettings) as { rconPassword: string };
    expect(history(id)).toContain('Fake Astroneer server, console password [hidden]');
    expect(history(id).join('\n')).not.toContain(rconPassword);
    expect(await recorded(id)).toMatchObject({ argv: [dir(id, 'server', 'AstroServer.exe')], port: 8777, env: { WINEPREFIX: dir(id, 'proton-prefix', 'pfx'), HOME: dir(id, 'proton-home') } });

    await waitFor(async () => (await server(id)).status.players.length > 0 || undefined, 10_000, 'players');
    expect((await server(id)).status).toMatchObject({ players: ['Bob', 'Alice Smith'], playerCount: 2 });
    expect((await call('POST', `/api/servers/${id}/game-players/kick`, { name: 'Alice Smith' })).body).toEqual({ sent: 'kick Alice Smith' });
    expect((await call('POST', `/api/servers/${id}/game-players/kick`, { name: 'Carl' })).body).toMatchObject({ error: { code: 'PLAYER_NOT_FOUND' } });
    expect((await call('POST', `/api/servers/${id}/game-players/block`, { name: 'Carl' })).status).toBeLessThan(300);
    expect((await recorded(id)).commands).toEqual(['DSKickPlayerGuid 222', 'DSSetPlayerCategoryForPlayerName "Carl" Blacklisted']);
    await waitFor(async () => (await server(id)).status.playerCount === 1 || undefined, 10_000, 'one player');

    // the backup of the running server saves first
    expect((await call('POST', `/api/servers/${id}/backups`, { includeConfig: true })).status).toBe(202);
    const backup = await waitFor(async () => (await call<{ backups: Array<{ id: string; status: string; includesConfig: boolean }> }>('GET', `/api/servers/${id}/backups`)).body.backups.find((entry) => entry.status !== 'running'), 15_000, 'backup');
    expect(backup).toMatchObject({ status: 'ok', includesConfig: true });
    expect((await server(id)).status.state).toBe('online');
    expect(await readdir(saved(id, 'SaveGames'))).toEqual(['SAVE_1$2026.12.24-18.30.00.savegame']);

    expect((await call('PATCH', `/api/servers/${id}/game-settings`, { maxPlayers: 6 })).status).toBe(409);
    await call('POST', `/api/servers/${id}/stop`);
    await until(id, 'offline');
    expect((await server(id)).status.exitCode).toBe(0);
    expect((await recorded(id)).commands.slice(2)).toEqual(['DSSaveGame', 'DSSaveGame', 'DSServerShutdown']);

    // a changed setting reaches the file the server has written back, and its own values stay
    expect((await call('PATCH', `/api/servers/${id}/game-settings`, { maxPlayers: 6, encryption: false, publicIp: '8.8.8.8' })).status).toBe(200);
    expect((await call('PATCH', `/api/servers/${id}/game-settings`, { publicIp: '10.0.0.4' })).body).toMatchObject({ error: { code: 'PUBLIC_IP_INVALID' } });
    expect((await call('POST', `/api/servers/${id}/start`)).status).toBe(200);
    await until(id, 'online');
    const ini = await readFile(serverSettingsFile(dir(id)), 'utf8');
    for (const line of ['PublicIP=8.8.8.8', 'MaximumPlayerCount=6', 'ServerGuid=0123ABCD', 'PlayerProperties=(PlayerGuid="111")', 'PlayerProperties=(PlayerGuid="222")', 'OwnerName=Bob']) expect(ini.split('\n')).toContain(line);
    expect(await readFile(engineFile(dir(id)), 'utf8')).toContain('net.AllowEncryption=False');
    expect(requested).toHaveLength(1);
    expect((await call('POST', `/api/servers/${id}/kill`)).status).toBe(200);
    await until(id, 'offline');

    // the backup comes back over a lost save
    await writeFile(saved(id, 'SaveGames', 'SAVE_1$2026.12.24-18.30.00.savegame'), 'broken');
    expect((await call('POST', `/api/servers/${id}/backups/${backup.id}/restore`, { confirm: true })).status).toBeLessThan(300);
    await waitFor(async () => (await readFile(saved(id, 'SaveGames', 'SAVE_1$2026.12.24-18.30.00.savegame'), 'utf8').catch(() => '')) === 'world' || undefined, 10_000, 'restore');
  }, 90_000);

  it('imports save games and loads the newest one', async () => {
    const { id } = await create({ name: 'Sylva', publicIp: '8.8.8.8' });
    await mkdir(saved(id, 'SaveGames'), { recursive: true });
    await writeFile(saved(id, 'SaveGames', 'SAVE_1$2027.01.01-00.00.00.savegame'), 'old');
    const active = async (): Promise<string | undefined> => iniValue(await readFile(serverSettingsFile(dir(id)), 'utf8'), SECTION, 'ActiveSaveFileDescriptiveName');

    // one file straight from the game keeps its name; the old saves are in the safety backup
    const one = await importFile(id, 'MOON BASE$2026.12.24-10.00.00.savegame', Buffer.from('moon'));
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body.warnings).toEqual([]);
    expect(await readdir(saved(id, 'SaveGames'))).toEqual(['MOON BASE$2026.12.24-10.00.00.savegame']);
    expect(await active()).toBe('MOON BASE');

    const now = Date.now();
    const zip = async (names: string[]): Promise<Buffer> => {
      const file = path.join(await scratchDir('zip-'), 'saves.zip');
      const folders = [...new Set(names.map((name) => path.posix.dirname(name)).filter((name) => name !== '.'))];
      await writeZip(file, [
        ...folders.map((name): TarSource => ({ kind: 'dir', name, mtimeMs: now, mode: 0o755 })),
        ...names.map((name): TarSource => ({ kind: 'bytes', name, data: Buffer.from(name), mtimeMs: now, mode: 0o644 })),
      ]);
      return readFile(file);
    };
    const several = await importFile(id, 'saves.zip', await zip(['Saves/A$2026.01.02-00.00.00.savegame', 'Saves/B$2026.03.01-00.00.00.savegame', 'Saves/A$2026.02.02-00.00.00.savegame', 'Saves/notes.txt', 'Saves/C.savegame', 'Copy/A$2026.01.02-00.00.00.savegame']));
    expect(several.status, JSON.stringify(several.body)).toBe(200);
    expect((await readdir(saved(id, 'SaveGames'))).sort()).toEqual(['A$2026.01.02-00.00.00.savegame', 'A$2026.02.02-00.00.00.savegame', 'B$2026.03.01-00.00.00.savegame']);
    expect(await active()).toBe('B');
    expect(several.body.warnings).toEqual(['2 save game(s) imported. The server loads the newest one: B.']);

    const nothing = await importFile(id, 'other.zip', await zip(['C.savegame', 'D$yesterday.savegame', 'E.sav']));
    expect(nothing).toMatchObject({ status: 422, body: { error: { code: 'IMPORT_NO_WORLD' } } });
    expect(await active()).toBe('B');
  }, 60_000);
});
