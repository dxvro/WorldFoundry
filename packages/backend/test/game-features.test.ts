import { describe, expect, it } from 'vitest';
import { GAMES } from '../src/games/registry.js';
import { featureOfRoute } from '../src/http/game-features.js';

describe('the optional parts of the server API', () => {
  it('tags routes by their pattern and name of the id parameter', () => {
    expect(featureOfRoute('/api/servers/:serverId/properties/entries')).toEqual({ feature: 'properties', param: 'serverId' });
    expect(featureOfRoute('/api/servers/:serverId/mods')).toEqual({ feature: 'mods', param: 'serverId' });
    expect(featureOfRoute('/api/servers/:serverId/world/replace')).toEqual({ feature: 'world', param: 'serverId' });
    expect(featureOfRoute('/api/servers/:serverId/world-export')).toBeUndefined();
    expect(featureOfRoute('/api/servers/:serverId/console/history')).toBeUndefined();
    expect(featureOfRoute('/api/servers/:serverId/backups')).toBeUndefined();
  });

  it('only Minecraft has them for now', () => {
    expect(GAMES.filter((game) => game.features.length > 0).map((game) => game.id)).toEqual(['minecraft']);
  });

});

describe('the Vulkan check before a Proton start', () => {
  it('asks for libvulkan1 only for a Proton that loads Vulkan and only when it is missing', async () => {
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const { requireVulkanLoader } = await import('../src/games/asa/proton.js');
    const root = await mkdtemp(path.join(tmpdir(), 'wf-vulkan-'));
    const proton = path.join(root, 'GE-Proton11', 'proton');
    const libs = path.join(root, 'lib');
    await mkdir(path.dirname(proton), { recursive: true });
    await mkdir(libs);
    await writeFile(proton, '');
    // an older Proton (no vulkan.py) needs nothing
    await expect(requireVulkanLoader(proton, [libs])).resolves.toBeUndefined();
    await writeFile(path.join(path.dirname(proton), 'vulkan.py'), '');
    await expect(requireVulkanLoader(proton, [libs])).rejects.toMatchObject({ code: 'PROTON_VULKAN_MISSING' });
    await writeFile(path.join(libs, 'libvulkan.so.1'), '');
    await expect(requireVulkanLoader(proton, [libs])).resolves.toBeUndefined();
  });
});

describe('starting a Windows server through Proton\'s Wine', () => {
  it('creates the prefix once, sets the null graphics driver once and links steamclient.so', async () => {
    const { mkdtemp, mkdir, readlink, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const { wineLaunch } = await import('../src/games/asa/proton.js');
    const root = await mkdtemp(path.join(tmpdir(), 'wf-wine-'));
    const proton = path.join(root, 'GE-Proton11', 'proton');
    const server = path.join(root, 'server');
    const steam = path.join(root, 'steamcmd');
    const calls: string[] = [];
    const launch = wineLaunch(proton, server, steam, async (command, args, env) => {
      calls.push(`${path.basename(command)} ${args[0]}`);
      if (args[0] === 'wineboot') {
        await writeFile(path.join(env['WINEPREFIX'] as string, 'system.reg'), '');
        await writeFile(path.join(env['WINEPREFIX'] as string, 'user.reg'), '');
      }
      if (args[0] === 'reg') await writeFile(path.join(env['WINEPREFIX'] as string, 'user.reg'), '"Graphics"="null"\n');
    });
    expect(launch.command).toBe(path.join(root, 'GE-Proton11', 'files', 'bin', 'wine'));
    expect(launch.env).toMatchObject({ WINEPREFIX: path.join(server, 'proton-prefix', 'pfx'), HOME: path.join(server, 'proton-home') });
    // without SteamCMD's steamclient.so the game could not reach Steam
    await expect(launch.prepare()).rejects.toMatchObject({ code: 'PROTON_STEAMCLIENT_MISSING' });
    await mkdir(path.join(steam, 'linux64'), { recursive: true });
    await writeFile(path.join(steam, 'linux64', 'steamclient.so'), '');
    await launch.prepare();
    expect(calls).toEqual(['wine wineboot', 'wineserver -w', 'wine reg', 'wineserver -w']);
    expect(await readlink(path.join(server, 'proton-home', '.steam', 'sdk64', 'steamclient.so'))).toBe(path.join(steam, 'linux64', 'steamclient.so'));
    // the next start finds everything in place
    calls.length = 0;
    await launch.prepare();
    expect(calls).toEqual(['wineserver -w']);
    // a killed server: every process of the prefix ends
    calls.length = 0;
    await launch.kill();
    expect(calls).toEqual(['wineserver -k']);
  });

  it('hands Wine the vkd3d DLLs of Proton and updates a prefix that was made without them, once', async () => {
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const { wineLaunch } = await import('../src/games/asa/proton.js');
    const root = await mkdtemp(path.join(tmpdir(), 'wf-wine-'));
    const lib = path.join(root, 'GE-Proton11', 'files', 'lib');
    const server = path.join(root, 'server');
    const steam = path.join(root, 'steamcmd');
    const prefix = path.join(server, 'proton-prefix', 'pfx');
    const system32 = path.join(prefix, 'drive_c', 'windows', 'system32');
    for (const dir of [path.join(lib, 'vkd3d', 'x86_64-windows'), path.join(steam, 'linux64'), system32]) await mkdir(dir, { recursive: true });
    for (const name of ['libvkd3d-1.dll', 'libvkd3d-shader-1.dll', 'libvkd3d-1.a']) await writeFile(path.join(lib, 'vkd3d', 'x86_64-windows', name), '');
    await writeFile(path.join(steam, 'linux64', 'steamclient.so'), '');
    // the prefix of an earlier version: one of the two DLLs is missing
    await writeFile(path.join(prefix, 'system.reg'), '');
    await writeFile(path.join(prefix, 'user.reg'), '"Graphics"="null"\n');
    await writeFile(path.join(system32, 'libvkd3d-1.dll'), '');
    const calls: string[] = [];
    const dllPaths = new Set<string | undefined>();
    const launch = wineLaunch(path.join(root, 'GE-Proton11', 'proton'), server, steam, async (command, args, env) => {
      calls.push([path.basename(command), ...args].join(' '));
      dllPaths.add(env['WINEDLLPATH']);
      if (args[0] === 'wineboot') await writeFile(path.join(system32, 'libvkd3d-shader-1.dll'), '');
    });
    const dllPath = `${path.join(lib, 'vkd3d')}:${path.join(lib, 'wine')}`;
    expect(launch.env['WINEDLLPATH']).toBe(dllPath);
    await launch.prepare();
    expect(calls).toEqual(['wine wineboot -u', 'wineserver -w', 'wineserver -w']);
    expect([...dllPaths]).toEqual([dllPath]);
    calls.length = 0;
    await launch.prepare();
    expect(calls).toEqual(['wineserver -w']);
  });
});
