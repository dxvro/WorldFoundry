import { mkdir, readdir, readFile, readlink, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { VersionChangePreview } from '../src/contract.js';
import type { Server } from '../src/db/schema.js';
import type { VersionJob } from '../src/servers/version-change.js';
import { eq } from 'drizzle-orm';
import { servers as serversTable } from '../src/db/schema.js';
import { ModEnv } from './mod-env.js';
import { ServerEnv, waitFor } from './server-env.js';
import { levelDat } from './world-fixtures.js';

interface ErrorBody {
  error: { code: string; message: string };
}

let env: ServerEnv;
beforeEach(async () => {
  env = await ServerEnv.create();
});
afterEach(async () => {
  await env.close();
});

// an installed 1.20.4 server with a world last saved by 1.20.4, its settings and the files of the installed version
async function oldServer(overrides: Partial<Server> = {}): Promise<Server> {
  const server = await env.addServer({ mcVersion: '1.20.4', name: 'Survival', ...overrides });
  const dir = env.serverDir(server.id);
  await mkdir(path.join(dir, 'world', 'region'), { recursive: true });
  await mkdir(path.join(dir, 'world', 'lss-lod'), { recursive: true });
  await mkdir(path.join(dir, 'libraries'), { recursive: true });
  await mkdir(path.join(dir, 'logs'), { recursive: true });
  await mkdir(path.join(dir, 'config'), { recursive: true });
  await writeFile(path.join(dir, 'world', 'level.dat'), levelDat({ versionName: '1.20.4', versionId: 3700, dataVersion: 3700 }));
  await writeFile(path.join(dir, 'world', 'region', 'r.0.0.mca'), 'region');
  await writeFile(path.join(dir, 'world', 'lss-lod', 'store.db'), 'cache');
  await writeFile(path.join(dir, 'libraries', 'old.jar'), 'lib');
  await writeFile(path.join(dir, 'logs', 'latest.log'), 'log');
  await writeFile(path.join(dir, 'config', 'mod.toml'), 'a = 1');
  await writeFile(path.join(dir, 'ops.json'), '[]');
  await writeFile(path.join(dir, 'server.properties'), `server-port=${server.port}\nenable-rcon=true\nrcon.port=${server.port + 10}\nmotd=Hello\n`);
  return server;
}

const change = (id: string, body: Record<string, unknown>) => env.call<{ job: VersionJob } & ErrorBody>('POST', `/api/servers/${id}/version`, body);
const finished = (id: string): Promise<VersionJob> =>
  waitFor(async () => {
    const job = (await env.call<{ job: VersionJob | null }>('GET', `/api/servers/${id}/version/job`)).body.job;
    return job !== null && job.status !== 'running' ? job : undefined;
  });

describe.skipIf(process.platform === 'win32')('links in the server folder', () => {
  it('are copied when they stay inside, and left out with a warning when they lead outside', async () => {
    const server = await oldServer();
    const dir = env.serverDir(server.id);
    const outside = path.join(env.config.dataDir, 'outside');
    await mkdir(outside, { recursive: true });
    await symlink(outside, path.join(dir, 'config', 'elsewhere'));
    await symlink(path.join(dir, 'config', 'mod.toml'), path.join(dir, 'config', 'same.toml'));
    await change(server.id, { mcVersion: '1.21.1', mode: 'copy' });
    const job = await finished(server.id);
    expect(job.status).toBe('done');
    const copy = env.serverDir(job.result?.serverId as string);
    expect((await readdir(path.join(copy, 'config'))).sort()).toEqual(['mod.toml', 'same.toml']);
    expect(await readlink(path.join(copy, 'config', 'same.toml'))).toBe(path.join(copy, 'config', 'mod.toml'));
    expect(job.result?.warnings).toContain('1 link(s) that lead out of the server folder were not copied.');
  });
});

describe('preview', () => {
  it('tells how the world compares to the target and has no mods for vanilla', async () => {
    const server = await oldServer();
    const res = await env.call<{ preview: VersionChangePreview }>('GET', `/api/servers/${server.id}/version/preview?mcVersion=1.21.1`);
    expect(res.status).toBe(200);
    expect(res.body.preview).toMatchObject({ mcVersion: '1.21.1', currentMcVersion: '1.20.4', worldVersion: '1.20.4', worldOrder: 'older', mods: [] });
  });

  it('reports a downgrade for a world saved by a newer version', async () => {
    const server = await oldServer({ mcVersion: '1.21.1' });
    await writeFile(path.join(env.serverDir(server.id), 'world', 'level.dat'), levelDat({ versionName: '1.21.1', dataVersion: 3955 }));
    const res = await env.call<{ preview: VersionChangePreview }>('GET', `/api/servers/${server.id}/version/preview?mcVersion=1.20.4`);
    expect(res.body.preview.worldOrder).toBe('newer');
  });
});

describe('changing the server itself', () => {
  it('backs up world and configuration, then installs the new version and keeps the world', async () => {
    const server = await oldServer();
    const res = await change(server.id, { mcVersion: '1.21.1', mode: 'in-place' });
    expect(res.status).toBe(202);
    const job = await finished(server.id);
    expect(job).toMatchObject({ status: 'done', result: { mode: 'in-place', serverId: server.id } });
    await env.services.install.idle();
    expect(await env.row(server.id)).toMatchObject({ mcVersion: '1.21.1', installState: 'installed', requiredJavaMajor: 21 });
    const backups = await env.services.backups.list(server.id);
    expect(backups.backups).toHaveLength(1);
    expect(backups.backups[0]).toMatchObject({ id: job.result?.safetyBackupId, kind: 'safety', includesConfig: true, status: 'ok' });
    expect(await readFile(path.join(env.serverDir(server.id), 'world', 'region', 'r.0.0.mca'), 'utf8')).toBe('region');
  });

  it('refuses a world saved by a newer version (a downgrade) and changes nothing', async () => {
    const server = await oldServer({ mcVersion: '1.21.1' });
    await writeFile(path.join(env.serverDir(server.id), 'world', 'level.dat'), levelDat({ versionName: '1.21.1', dataVersion: 3955 }));
    const res = await change(server.id, { mcVersion: '1.20.4', mode: 'in-place' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('VERSION_DOWNGRADE');
    expect(await env.row(server.id)).toMatchObject({ mcVersion: '1.21.1', installState: 'installed' });
  });

  it('refuses the version the server already runs, a running server, and a modpack server', async () => {
    const same = await oldServer();
    expect((await change(same.id, { mcVersion: '1.20.4', mode: 'in-place' })).body.error.code).toBe('VERSION_UNCHANGED');

    const pack = await oldServer({ modpack: JSON.stringify({ projectId: 'p', versionId: 'v' }) });
    expect((await change(pack.id, { mcVersion: '1.21.1', mode: 'in-place' })).body.error.code).toBe('VERSION_CHANGE_MODPACK');

    const running = await oldServer({ mcVersion: '1.21.1' });
    await writeFile(path.join(env.serverDir(running.id), 'world', 'level.dat'), levelDat({ versionName: '1.21.1', dataVersion: 3955 }));
    expect((await env.call('POST', `/api/servers/${running.id}/start`)).status).toBe(200);
    await env.waitState(running.id, 'online');
    const res = await change(running.id, { mcVersion: '1.21.1', mode: 'copy' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SERVER_RUNNING');
  });

  it('is only offered for Minecraft', async () => {
    const other = await env.addServer({ game: 'terraria', loader: 'vanilla', mcVersion: '' });
    const res = await change(other.id, { mcVersion: '1.21.1', mode: 'in-place' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('GAME_FEATURE_UNSUPPORTED');
  });
});

describe('a copy on the new version', () => {
  it('creates a new server with world and settings on its own port, leaves the original as it was', async () => {
    const server = await oldServer();
    await mkdir(path.join(env.serverDir(server.id), '.reset-done-1'));
    const res = await change(server.id, { mcVersion: '1.21.1', mode: 'copy' });
    expect(res.status).toBe(202);
    const job = await finished(server.id);
    expect(job.status).toBe('done');
    const copyId = job.result?.serverId as string;
    expect(copyId).not.toBe(server.id);
    await env.services.install.idle();

    const copy = (await env.row(copyId)) as Server;
    expect(copy).toMatchObject({ name: 'Survival (1.21.1)', mcVersion: '1.21.1', installState: 'installed', loader: 'vanilla', eulaAccepted: true });
    expect(copy.port).not.toBe(server.port);
    const dir = env.serverDir(copyId);
    const root = await readdir(dir);
    expect(root).toEqual(expect.arrayContaining(['world', 'config', 'ops.json', 'server.properties', 'server.jar']));
    expect(root).not.toContain('libraries');
    expect(root).not.toContain('logs');
    expect(root).not.toContain('.reset-done-1');
    expect(await readdir(path.join(dir, 'world'))).not.toContain('lss-lod');
    expect(await readFile(path.join(dir, 'world', 'region', 'r.0.0.mca'), 'utf8')).toBe('region');
    const properties = await readFile(path.join(dir, 'server.properties'), 'utf8');
    expect(properties).toContain(`server-port=${copy.port}`);
    expect(properties).toContain(`rcon.port=${copy.port + 10}`);
    expect(properties).toContain('motd=Hello');

    expect(await env.row(server.id)).toMatchObject({ mcVersion: '1.20.4', installState: 'installed' });
    expect(await readFile(path.join(env.serverDir(server.id), 'server.properties'), 'utf8')).toContain(`server-port=${server.port}\n`);
    expect(await readdir(env.serverDir(server.id))).toContain('libraries');
  });

  it('takes the name it is given', async () => {
    const server = await oldServer();
    await change(server.id, { mcVersion: '1.21.1', mode: 'copy', name: 'Survival new' });
    const job = await finished(server.id);
    await env.services.install.idle();
    expect((await env.row(job.result?.serverId as string))?.name).toBe('Survival new');
  });
});

describe('mods on another version', () => {
  it('tells which mods work, which have a version for it, which have none and which cannot be checked', async () => {
    const mods = await ModEnv.create();
    try {
      await mods.addServer('s1', { loader: 'fabric', mcVersion: '1.20.4' });
      for (const [id, title] of [
        ['A', 'Alpha'],
        ['B', 'Beta'],
        ['C', 'Gamma'],
        ['D', 'Delta'],
      ] as const) mods.fake.addProject(id, title);
      mods.fake.addVersion({ id: 'a1', projectId: 'A', number: '1', date: '2024-01-01T00:00:00Z', gameVersions: ['1.20.4', '1.21.1'] });
      mods.fake.addVersion({ id: 'b1', projectId: 'B', number: '1', date: '2024-01-01T00:00:00Z', gameVersions: ['1.20.4'] });
      mods.fake.addVersion({ id: 'b2', projectId: 'B', number: '2', date: '2024-06-01T00:00:00Z', gameVersions: ['1.21.1'] });
      mods.fake.addVersion({ id: 'c1', projectId: 'C', number: '1', date: '2024-01-01T00:00:00Z', gameVersions: ['1.20.4'] });
      // Delta exists for both versions but needs Gamma, which has no version for 1.21.1
      mods.fake.addVersion({ id: 'd1', projectId: 'D', number: '1', date: '2024-01-01T00:00:00Z', gameVersions: ['1.20.4', '1.21.1'], deps: [{ project_id: 'C', dependency_type: 'required' }] });
      for (const id of ['A', 'B', 'C', 'D']) expect((await mods.call('POST', '/api/servers/s1/mods', { projectId: id, versionId: `${id.toLowerCase()}1` })).status).toBe(201);
      await mods.writeJar('s1', 'own.jar', 'my own mod');

      const result = await mods.app.services.mods.compatibility('s1', '1.21.1');
      expect(result.map((mod) => [mod.name, mod.status, mod.newVersionNumber])).toEqual([
        ['Alpha', 'ok', null],
        ['Beta', 'update', '2'],
        ['Delta', 'dependent', null],
        ['Gamma', 'missing', null],
        [expect.any(String), 'unknown', null],
      ]);
      expect(result.find((mod) => mod.name === 'Delta')?.requires).toEqual(['Gamma']);

      // after the move to 1.21.1: Beta is updated, Gamma and Delta are switched off, the rest stays
      await mods.t.db.update(serversTable).set({ mcVersion: '1.21.1' }).where(eq(serversTable.id, 's1'));
      const adjusted = await mods.app.services.mods.adaptToVersion('s1');
      expect(adjusted.updated).toEqual(['Beta']);
      expect(adjusted.disabled).toEqual([
        { name: 'Delta', reason: 'dependent', requires: ['Gamma'] },
        { name: 'Gamma', reason: 'incompatible', requires: [] },
      ]);
      expect(await mods.files('s1')).toEqual(['A-1.jar', 'B-2.jar', 'C-1.jar.disabled', 'D-1.jar.disabled', 'own.jar']);
    } finally {
      await mods.close();
    }
  });
});
