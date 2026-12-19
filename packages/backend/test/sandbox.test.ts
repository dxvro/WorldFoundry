import { execFile, spawn } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readlink, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SandboxStatus } from '../src/contract.js';
import { wineLaunch } from '../src/games/asa/proton.js';
import { GAME_IDS } from '../src/games/types.js';
import { probeLandlock, SandboxService, steamDumpDir, wineSocketDir, type CommandLine, type SandboxOptions } from '../src/process/sandbox.js';
import type { SettingsStore } from '../src/settings/store.js';
import { ServerEnv } from './server-env.js';

const within = (root: string, target: string): boolean => target === root || target.startsWith(`${root}${path.sep}`);
const memory = (value: string | null = 'true'): SettingsStore => {
  let stored = value;
  return { get: async () => stored, set: async (_key: string, next: string | null) => void (stored = next) } as unknown as SettingsStore;
};
const put = async (file: string, text = 'x'): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
};

// what the launcher gets: the rules, the variables and the command behind them
function parse(line: CommandLine): { ro: string[]; rw: string[]; env: Record<string, string>; command: string[] } {
  const args = line.args.slice(3);
  const out = { ro: [] as string[], rw: [] as string[], env: {} as Record<string, string>, command: [] as string[] };
  let index = 0;
  for (; args[index] !== '--'; index += 2) {
    const value = args[index + 1] ?? '';
    if (args[index] === '--ro') out.ro.push(value);
    else if (args[index] === '--rw') out.rw.push(value);
    else out.env[value.slice(0, value.indexOf('='))] = value.slice(value.indexOf('=') + 1);
  }
  out.command = args.slice(index + 1);
  return out;
}

let root: string;
let data: string;
let dir: string;
const secrets = (): string[] => ['worldfoundry.db', 'secret.key', 'backups/s1/a.tar.gz', 'servers/other/server.properties', 'tmp/x'].map((name) => path.join(data, name));

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'wf-sandbox-')));
  data = path.join(root, 'data');
  dir = path.join(data, 'servers', 'mine');
  for (const file of secrets()) await put(file, 'secret');
  await put(path.join(dir, 'world', 'level.dat'), 'mine');
  await put(path.join(data, 'steamcmd', 'linux64', 'steamclient.so'));
  await put(path.join(data, 'steamcmd', 'config', 'login'));
  await put(path.join(data, 'runtimes', 'java-21', 'bin', 'java'));
  await put(path.join(data, 'runtimes', 'proton', 'GE', 'proton'));
  await put(path.join(root, 'etc', 'ssl', 'ca.pem'));
  await put(path.join(root, 'etc', 'hosts'));
  await mkdir(path.join(root, 'tmp'));
  await put(path.join(root, 'etc', 'worldfoundry', 'worldfoundry.env'), 'AUTH_TOKEN=secret');
  await symlink(path.join(root, 'etc', 'worldfoundry'), path.join(root, 'etc', 'shortcut'));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const service = (overrides: Partial<SandboxOptions> = {}): SandboxService =>
  new SandboxService({
    platform: 'linux',
    settings: memory(),
    forbidden: [data, path.join(data, 'servers'), path.join(data, 'backups'), path.join(root, 'etc', 'worldfoundry')],
    steamDir: path.join(data, 'steamcmd'),
    protonRoot: path.join(data, 'runtimes', 'proton'),
    system: [path.join(root, 'etc')],
    probe: async () => ({ abi: 8 }),
    wineSocket: (prefix) => wineSocketDir(prefix, path.join(root, 'tmp')),
    steamDumps: () => steamDumpDir(path.join(root, 'tmp')),
    ...overrides,
  });

describe.runIf(process.platform === 'linux')('what an isolated server may see', () => {
  it('is its own folder and the system without the configuration of WorldFoundry', async () => {
    const { wrap, note } = await service().prepare({ sandbox: null }, {}, dir, { command: '/bin/game', javaPath: null });
    expect(note).toBeNull();
    const line = parse(wrap({ command: '/bin/game', args: ['a', '--'], env: { LD_PRELOAD: 'x=y' } }));
    expect(line.ro.sort()).toEqual([path.join(root, 'etc', 'hosts'), path.join(root, 'etc', 'ssl')]);
    expect(line.rw[0]).toBe(dir);
    expect(line.rw.slice(1).every((entry) => entry.startsWith('/dev/'))).toBe(true);
    // HOME and the temporary folder are its own; LD_PRELOAD must not reach the launcher itself
    expect(line.env).toEqual({ HOME: path.join(dir, '.sandbox', 'home'), TMPDIR: path.join(dir, '.sandbox', 'tmp'), LD_PRELOAD: 'x=y' });
    expect(wrap({ command: '/bin/game', args: [], env: { LD_PRELOAD: 'x' } }).env).toBeUndefined();
    expect(line.command).toEqual(['/bin/game', 'a', '--']);
  });

  it('adds only the programs the game needs from the data folder', async () => {
    const java = path.join(data, 'runtimes', 'java-21', 'bin', 'java');
    const minecraft = parse((await service().prepare({ sandbox: null }, {}, dir, { command: java, javaPath: java })).wrap({ command: java, args: ['-jar', 'server.jar'] }));
    expect(minecraft.ro.filter((entry) => within(data, entry))).toEqual([path.join(data, 'runtimes', 'java-21')]);
    expect(minecraft.command).toEqual([java, `-Djava.io.tmpdir=${path.join(dir, '.sandbox', 'tmp')}`, `-Duser.home=${path.join(dir, '.sandbox', 'home')}`, '-jar', 'server.jar']);
    const steam = parse((await service().prepare({ sandbox: null }, { sandbox: { steam: true } }, dir, { command: 'x', javaPath: null })).wrap({ command: 'x', args: [] }));
    expect(steam.ro.filter((entry) => within(data, entry))).toEqual([path.join(data, 'steamcmd', 'linux64')]);
    expect(await readlink(path.join(dir, '.sandbox', 'home', '.steam', 'sdk64', 'steamclient.so'))).toBe(path.join(data, 'steamcmd', 'linux64', 'steamclient.so'));
    const prefix = path.join(dir, 'proton-prefix', 'pfx');
    const wine = parse((await service().prepare({ sandbox: null }, { sandbox: { steam: true } }, dir, { command: 'x', javaPath: null, winePrefix: prefix })).wrap({ command: 'x', args: [], env: { HOME: 'own' } }));
    expect(wine.ro).toContain(path.join(data, 'runtimes', 'proton'));
    // the Wine socket of this server, not the whole temporary folder
    const info = await stat(prefix);
    const socket = path.join(root, 'tmp', `.wine-${process.getuid?.()}`, `server-${info.dev.toString(16)}-${info.ino.toString(16)}`);
    expect(wine.rw.filter((entry) => !entry.startsWith('/dev/'))).toEqual([dir, socket]);
    expect((await stat(socket)).mode & 0o777).toBe(0o700);
    expect(wine.env['HOME']).toBe('own');
    for (const line of [minecraft, steam, wine]) {
      for (const secret of secrets()) {
        expect([...line.ro, ...line.rw].filter((entry) => within(entry, secret))).toEqual([]);
      }
    }
  });

  it('never grows to the data folder, whatever Java path is set', async () => {
    await put(path.join(data, 'bin', 'java'));
    const java = path.join(data, 'bin', 'java');
    const line = parse((await service().prepare({ sandbox: null }, {}, dir, { command: java, javaPath: java })).wrap({ command: java, args: [] }));
    for (const secret of secrets()) expect(line.ro.filter((entry) => within(entry, secret))).toEqual([]);
  });

  it('does not follow links the server left in place of its folders', async () => {
    await symlink(data, path.join(dir, '.sandbox'));
    await service().prepare({ sandbox: null }, { sandbox: { steam: true } }, dir, { command: 'x', javaPath: null });
    expect(await readdir(data)).not.toContain('home');
    expect((await readdir(path.join(dir, '.sandbox'))).sort()).toEqual(['home', 'tmp']);
  });

  it('does not open a folder around something forbidden through a link', async () => {
    const etc = path.join(root, 'etc');
    await symlink(etc, path.join(etc, 'itself'));
    await symlink('/', path.join(etc, 'everything'));
    await symlink(root, path.join(etc, 'above'));
    await symlink(path.join(etc, 'ssl'), path.join(etc, 'certificates'));
    const line = parse((await service().prepare({ sandbox: null }, {}, dir, { command: 'x', javaPath: null })).wrap({ command: 'x', args: [] }));
    expect([...new Set(line.ro)].sort()).toEqual([path.join(etc, 'hosts'), path.join(etc, 'ssl')]);
  });

  it('makes the folder Steam needs for crash dumps, without letting the server in', async () => {
    const tmp = path.join(root, 'tmp');
    const prepare = async (adapter: { sandbox?: { steam?: boolean } }, winePrefix?: string): Promise<string[]> =>
      parse((await service().prepare({ sandbox: null }, adapter, dir, { command: 'x', javaPath: null, ...(winePrefix === undefined ? {} : { winePrefix }) })).wrap({ command: 'x', args: [] })).rw;
    await prepare({});
    expect(await readdir(tmp)).toEqual([]);
    for (const prefix of [undefined, path.join(dir, 'proton-prefix', 'pfx')]) {
      await rm(path.join(tmp, 'dumps'), { recursive: true, force: true });
      const rw = await prepare({ sandbox: { steam: true } }, prefix);
      // Steam accepts no other mode
      expect((await stat(path.join(tmp, 'dumps'))).mode & 0o7777).toBe(0o1770);
      expect(rw.filter((entry) => within(entry, path.join(tmp, 'dumps')))).toEqual([]);
    }
    await chmod(path.join(tmp, 'dumps'), 0o700);
    expect(await steamDumpDir(tmp)).toBe(path.join(tmp, 'dumps'));
    expect((await stat(path.join(tmp, 'dumps'))).mode & 0o7777).toBe(0o1770);
  });

  it('takes the next folder for crash dumps when one is a link', async () => {
    const tmp = path.join(root, 'tmp');
    const before = (await stat(data)).mode;
    await symlink(data, path.join(tmp, 'dumps'));
    expect(await steamDumpDir(tmp)).toBe(path.join(tmp, 'dumps01'));
    expect((await stat(data)).mode).toBe(before);
    expect(await steamDumpDir(path.join(root, 'missing'))).toBeNull();
  });

  it('uses no Wine socket folder that is a link', async () => {
    await symlink(data, path.join(root, 'tmp', `.wine-${process.getuid?.()}`));
    const prefix = path.join(dir, 'proton-prefix', 'pfx');
    await mkdir(prefix, { recursive: true });
    expect(await wineSocketDir(prefix, path.join(root, 'tmp'))).toBeNull();
  });

  it('does not leave the server folder through links when it prepares Wine', async () => {
    const outside = path.join(data, 'outside');
    await put(path.join(outside, 'steamclient.so'), 'untouched');
    await put(path.join(outside, 'sdk64', 'steamclient.so'), 'untouched');
    const proton = path.join(data, 'runtimes', 'proton', 'GE', 'proton');
    const launch = (): Promise<void> => wineLaunch(proton, dir, path.join(data, 'steamcmd'), async () => undefined).prepare();
    for (const link of [['proton-home'], ['proton-home', '.steam'], ['proton-home', '.steam', 'sdk64'], ['proton-prefix'], ['proton-prefix', 'pfx']]) {
      const place = path.join(dir, ...link);
      await rm(place, { recursive: true, force: true });
      await mkdir(path.dirname(place), { recursive: true });
      await symlink(outside, place);
      await launch();
      expect((await lstat(place)).isDirectory(), link.join('/')).toBe(true);
    }
    expect((await readdir(outside)).sort()).toEqual(['sdk64', 'steamclient.so']);
    expect((await lstat(path.join(outside, 'steamclient.so'))).isFile()).toBe(true);
    expect((await lstat(path.join(outside, 'sdk64', 'steamclient.so'))).isFile()).toBe(true);
  });

  it('follows the setting, and the choice of the server before it', async () => {
    const plan = { command: 'x', javaPath: null };
    const command = async (enabled: string | null, sandbox: boolean | null): Promise<string> => (await service({ settings: memory(enabled) }).prepare({ sandbox }, {}, dir, plan)).wrap({ command: 'x', args: [] }).command;
    expect(await command(null, null)).toBe('x');
    expect(await command('true', null)).toBe('/usr/bin/perl');
    expect(await command('true', false)).toBe('x');
    expect(await command(null, true)).toBe('/usr/bin/perl');
  });

  it('says why it is not available and starts with a warning then', async () => {
    const without = service({ probe: async () => ({ reason: 'kernel' }) });
    expect(await without.status()).toEqual({ enabled: true, available: false, reason: 'kernel', signals: false });
    const prepared = await without.prepare({ sandbox: null }, {}, dir, { command: 'x', javaPath: null });
    expect(prepared.note?.ref.key).toBe('SANDBOX_UNAVAILABLE');
    expect(prepared.wrap({ command: 'x', args: [] }).command).toBe('x');
    expect(await service({ platform: 'win32' }).status()).toMatchObject({ available: false, reason: 'platform' });
    expect(await service({ probe: async () => ({ abi: 4 }) }).status()).toMatchObject({ available: true, signals: false });
  });
});

const landlock = process.platform === 'linux' ? await probeLandlock() : { reason: 'platform' };

describe.runIf('abi' in landlock)('the real launcher', () => {
  const isolated = async (script: string): Promise<CommandLine> => {
    const { wrap } = await new SandboxService({
      settings: memory(),
      forbidden: [data, path.join(data, 'servers')],
      steamDir: path.join(data, 'steamcmd'),
      protonRoot: path.join(data, 'proton'),
    }).prepare({ sandbox: null }, {}, dir, { command: '/bin/sh', javaPath: null });
    return wrap({ command: '/bin/sh', args: ['-c', script], env: { FROM_PLAN: 'a b' } });
  };
  const run = async (script: string): Promise<{ code: number | null; out: string }> => {
    const line = await isolated(script);
    return new Promise((resolve) => {
      const child = execFile(line.command, line.args, { cwd: dir }, (_error, stdout, stderr) => resolve({ code: child.exitCode, out: stdout + stderr }));
    });
  };

  it('lets the server work in its folder and passes the exit code on', async () => {
    const { code, out } = await run('cat world/level.dat && echo new > world/new && mkdir a b && mv world/new a/new && cat a/new && echo "$FROM_PLAN" && echo t > "$TMPDIR/t" && echo x > /dev/null && exit 7');
    expect(out).toBe('mine\nnew\na b\n'.replace('mine\n', 'mine'));
    expect(code).toBe(7);
  });

  it('keeps it out of everything else', async () => {
    for (const file of secrets()) {
      const { code, out } = await run(`cat '${file}'`);
      expect(code, file).not.toBe(0);
      expect(out).toContain('Permission denied');
    }
    expect((await run(`ls '${data}'`)).out).toContain('Permission denied');
    expect((await run(`echo x > '${path.join(data, 'new')}'`)).code).not.toBe(0);
    expect((await run(`ln -s '${path.join(data, 'secret.key')}' link; cat link`)).out).toContain('Permission denied');
    expect((await run(`cat /proc/${process.pid}/environ`)).out).toContain('Permission denied');
    if ('abi' in landlock && landlock.abi >= 6) expect((await run(`kill -0 ${process.pid}`)).code).not.toBe(0);
  });

  it('keeps the process id, so signals reach the server', async () => {
    const line = await isolated('trap "echo bye; exit 3" TERM; echo $$; while :; do sleep 0.05; done');
    const child = spawn(line.command, line.args, { cwd: dir });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      if (out === `${child.pid}\n`) child.kill('SIGTERM');
    });
    const code = await new Promise((resolve) => child.once('exit', resolve));
    expect(out).toBe(`${child.pid}\nbye\n`);
    expect(code).toBe(3);
  });

  it('ends with a message when the program is missing', async () => {
    const line = await isolated('');
    const args = [...line.args.slice(0, -3), '/nowhere/game'];
    await new Promise<void>((resolve) => {
      const child = execFile(line.command, args, (_error, _stdout, stderr) => {
        expect(child.exitCode).toBe(126);
        expect(stderr).toContain('WorldFoundry sandbox: /nowhere/game');
        resolve();
      });
    });
  });
});

describe('the setting', () => {
  let env: ServerEnv;
  afterEach(() => env.close());

  it('is off at first, applies at the next start and can be changed for one server', async () => {
    env = await ServerEnv.create({ sandbox: { platform: 'linux', probe: async () => ({ abi: 8 }) } });
    const status = async (): Promise<SandboxStatus> => (await env.call<{ sandbox: SandboxStatus }>('GET', '/api/system')).body.sandbox;
    expect(await status()).toEqual({ enabled: false, available: true, reason: null, signals: true });
    const server = await env.addServer();
    const started = async (): Promise<string> => {
      expect((await env.call('POST', `/api/servers/${server.id}/start`)).status).toBe(200);
      await env.waitState(server.id, 'online');
      await env.call('POST', `/api/servers/${server.id}/stop`);
      await env.waitState(server.id, 'offline');
      return env.spawner.calls.at(-1)?.command ?? '';
    };
    expect(await started()).toBe(env.javaPath);
    expect((await env.call('PUT', '/api/system/sandbox', { enabled: true })).body).toMatchObject({ sandbox: { enabled: true } });
    expect(await started()).toBe('/usr/bin/perl');
    expect((await env.call<{ server: { sandbox: boolean | null } }>('PATCH', `/api/servers/${server.id}`, { sandbox: false })).body.server.sandbox).toBe(false);
    expect(await started()).toBe(env.javaPath);
  });

  it('starts the server with a warning where isolation is not possible', async () => {
    env = await ServerEnv.create({ sandbox: { platform: 'linux', probe: async () => ({ reason: 'kernel' }) } });
    await env.call('PUT', '/api/system/sandbox', { enabled: true });
    const server = await env.addServer();
    const started = await env.call<{ warnings: string[] }>('POST', `/api/servers/${server.id}/start`);
    expect(started.body.warnings).toEqual([expect.stringContaining('runs without isolation')]);
    expect(env.spawner.calls.at(-1)?.command).toBe(env.javaPath);
    await env.waitState(server.id, 'online');
  });

  it('knows for every game whether it needs the Steam library', async () => {
    env = await ServerEnv.create();
    for (const game of GAME_IDS) {
      expect(env.services.games.get(game).sandbox?.steam ?? false, game).toBe(game !== 'minecraft' && game !== 'terraria');
    }
  });
});
