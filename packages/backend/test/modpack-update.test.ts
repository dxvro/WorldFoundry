import { createHash } from 'node:crypto';
import { access, mkdir, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  ModpackUpdateJob,
  ModpackUpdatePreview,
  ServerModpackVersionsResponse,
} from '../src/contract.js';
import { servers } from '../src/db/schema.js';
import { MANIFEST_REL_PATH } from '../src/modpacks/manifest.js';
import { buildZip } from './archive-builders.js';
import { sha512Of } from './fake-modrinth.js';
import { ServerEnv, waitFor } from './server-env.js';
import { levelDat } from './world-fixtures.js';

interface ErrorBody {
  error: { code: string; message: string; params?: Record<string, unknown> };
}

interface ServerBody {
  server: {
    id: string;
    loader: string;
    mcVersion: string;
    loaderVersion: string | null;
    installState: string;
    installError: string | null;
    modpack: { projectId: string; versionId: string; title: string; versionNumber: string; iconUrl: string | null } | null;
  };
}

let env: ServerEnv;
beforeEach(async () => {
  env = await ServerEnv.create();
});
afterEach(async () => {
  await env.close();
});

const exists = (file: string): Promise<boolean> =>
  access(file).then(
    () => true,
    () => false,
  );
const sha1 = (data: Buffer | string): string => createHash('sha1').update(data).digest('hex');

interface PackFileSpec {
  path: string;
  content: string;
  server?: 'required' | 'optional' | 'unsupported';
  url?: string;
}

function registerMod(
  projectId: string,
  title: string,
  versionId: string,
  number: string,
  fileName: string,
  content: string,
): { path: string; content: string; url: string } {
  if (!env.modrinth.projects.has(projectId)) env.modrinth.addProject(projectId, title);
  const version = env.modrinth.addVersion({
    id: versionId,
    projectId,
    number,
    date: '2024-01-01T00:00:00Z',
    fileName,
    content,
  });
  const file = version.files[0];
  if (file === undefined) throw new Error(`missing file for ${projectId}`);
  return { path: `mods/${fileName}`, content, url: file.url };
}

function addPackVersion(options: {
  projectId?: string;
  title?: string;
  versionId: string;
  versionNumber: string;
  date: string;
  versionType?: 'release' | 'beta' | 'alpha';
  loaders?: string[];
  gameVersions?: string[];
  dependencies?: Record<string, string>;
  files: PackFileSpec[];
  overrides?: Record<string, string>;
  serverOverrides?: Record<string, string>;
}): { projectId: string; versionId: string } {
  const projectId = options.projectId ?? 'PACK';
  const title = options.title ?? 'Test Pack';
  if (!env.modrinth.projects.has(projectId)) {
    env.modrinth.addProject(projectId, title);
    const project = env.modrinth.projects.get(projectId);
    if (project !== undefined) {
      project.project_type = 'modpack';
      project.icon_url = 'https://cdn.modrinth.com/data/PACK/icon.png';
    }
  }
  const files = options.files.map((file) => {
    const url = file.url ?? `https://cdn.modrinth.com/data/files/${options.versionId}/${encodeURIComponent(file.path)}`;
    env.modrinth.blobs.set(url, Buffer.from(file.content));
    return {
      path: file.path,
      hashes: { sha1: sha1(file.content), sha512: sha512Of(file.content) },
      env: { client: 'required', server: file.server ?? 'required' },
      downloads: [url],
      fileSize: Buffer.byteLength(file.content),
    };
  });
  const index = {
    formatVersion: 1,
    game: 'minecraft',
    versionId: options.versionNumber,
    name: title,
    files,
    dependencies: options.dependencies ?? { minecraft: '1.21.1', 'fabric-loader': '0.16.14' },
  };
  const entries = [
    { name: 'modrinth.index.json', content: JSON.stringify(index) },
    ...Object.entries(options.overrides ?? {}).map(([name, content]) => ({ name: `overrides/${name}`, content })),
    ...Object.entries(options.serverOverrides ?? {}).map(([name, content]) => ({ name: `server-overrides/${name}`, content })),
  ];
  const version = env.modrinth.addVersion({
    id: options.versionId,
    projectId,
    number: options.versionNumber,
    type: options.versionType ?? 'release',
    date: options.date,
    fileName: `${title}-${options.versionNumber}.mrpack`,
    loaders: options.loaders ?? ['fabric'],
    gameVersions: options.gameVersions ?? ['1.21.1'],
  });
  const zip = buildZip(entries);
  const file = version.files[0];
  if (file === undefined) throw new Error(`missing file for ${options.versionId}`);
  env.modrinth.blobs.set(file.url, zip);
  file.hashes.sha512 = sha512Of(zip);
  file.size = zip.length;
  return { projectId, versionId: options.versionId };
}

async function createPackServer(pack: { projectId: string; versionId: string }): Promise<ServerBody['server']> {
  const res = await env.call<ServerBody & ErrorBody>('POST', '/api/servers', {
    name: 'Pack Server',
    modpack: pack,
    eulaAccepted: true,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  await env.services.install.idle();
  const done = (await env.call<ServerBody>('GET', `/api/servers/${res.body.server.id}`)).body.server;
  expect(done.installState).toBe('installed');
  return done;
}

const finishedJob = (serverId: string): Promise<ModpackUpdateJob> =>
  waitFor(async () => {
    const res = await env.call<{ job: ModpackUpdateJob | null }>('GET', `/api/servers/${serverId}/modpack/job`);
    return res.body.job !== null && res.body.job.status !== 'running' ? res.body.job : undefined;
  });

describe('installing a server again', () => {
  it('keeps changed settings when the files of the pack version are already in place, and unpacks them when they are not', async () => {
    const v1 = addPackVersion({
      versionId: 'v1',
      versionNumber: '1.0.0',
      date: '2024-01-01T00:00:00Z',
      files: [],
      overrides: { 'config/edit.toml': 'e = 1' },
    });
    const server = await createPackServer(v1);
    const dir = env.serverDir(server.id);
    const config = path.join(dir, 'config', 'edit.toml');
    await writeFile(config, 'e = user');

    const installAgain = async (): Promise<void> => {
      await env.t.db.update(servers).set({ installState: 'failed' }).where(eq(servers.id, server.id));
      const res = await env.call('POST', `/api/servers/${server.id}/install`);
      expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
      await env.services.install.idle();
      expect(await env.row(server.id)).toMatchObject({ installState: 'installed' });
    };

    await installAgain();
    expect(await readFile(config, 'utf8')).toBe('e = user');

    // without the manifest nobody knows whether the pack is complete
    await rm(path.join(dir, MANIFEST_REL_PATH));
    await installAgain();
    expect(await readFile(config, 'utf8')).toBe('e = 1');
    expect(await exists(path.join(dir, MANIFEST_REL_PATH))).toBe(true);
  });
});

describe('modpack versions and permissions', () => {
  it('lists installed and newer versions, marks unsupported loaders, and checks server type', async () => {
    const v1 = addPackVersion({ versionId: 'v1', versionNumber: '1.0.0', date: '2024-01-01T00:00:00Z', files: [] });
    addPackVersion({ versionId: 'v2', versionNumber: '2.0.0', date: '2024-02-01T00:00:00Z', versionType: 'release', files: [] });
    addPackVersion({ versionId: 'v3b', versionNumber: '2.1.0-beta', date: '2024-03-01T00:00:00Z', versionType: 'beta', files: [] });
    addPackVersion({
      versionId: 'vq',
      versionNumber: '3.0.0-quilt',
      date: '2024-04-01T00:00:00Z',
      loaders: ['quilt'],
      dependencies: { minecraft: '1.21.1', 'quilt-loader': '0.26.0' },
      files: [],
    });

    const server = await createPackServer(v1);
    // initial install wrote the manifest
    expect(await exists(path.join(env.serverDir(server.id), MANIFEST_REL_PATH))).toBe(true);

    const res = await env.call<ServerModpackVersionsResponse>('GET', `/api/servers/${server.id}/modpack/versions`);
    expect(res.status).toBe(200);
    expect(res.body.installedVersionId).toBe('v1');
    expect(res.body.hasNewer).toBe(true);
    // prefers the newest supported release over beta and skips unsupported quilt
    expect(res.body.latestVersion?.id).toBe('v2');
    expect(res.body.versions.find((v) => v.id === 'vq')?.supported).toBe(false);

    // non-modpack Minecraft server is refused
    const plain = await env.addServer();
    const plainRes = await env.call<ErrorBody>('GET', `/api/servers/${plain.id}/modpack/versions`);
    expect(plainRes.status).toBe(409);
    expect(plainRes.body.error.code).toBe('SERVER_NOT_MODPACK');

    // non-Minecraft server is refused by game feature guard
    const terraria = await env.addServer({ game: 'terraria', loader: 'vanilla', mcVersion: '' });
    const otherRes = await env.call<ErrorBody>('GET', `/api/servers/${terraria.id}/modpack/versions`);
    expect(otherRes.status).toBe(409);
    expect(otherRes.body.error.code).toBe('GAME_FEATURE_UNSUPPORTED');
  });

  it('allows operators and refuses guests like in-place version change', async () => {
    await env.close();
    const TOKEN = 'owner-secret-token-123';
    const ownerHeaders = { authorization: `Bearer ${TOKEN}` };
    env = await ServerEnv.create({ authToken: TOKEN });
    const v1 = addPackVersion({ versionId: 'v1', versionNumber: '1.0.0', date: '2024-01-01T00:00:00Z', files: [] });
    addPackVersion({ versionId: 'v2', versionNumber: '2.0.0', date: '2024-02-01T00:00:00Z', files: [] });

    const created = await env.call<ServerBody>('POST', '/api/servers', { name: 'Pack', modpack: v1, eulaAccepted: true }, ownerHeaders);
    expect(created.status).toBe(201);
    await env.services.install.idle();
    const serverId = created.body.server.id;

    await env.call('POST', '/api/auth/users', { name: 'Ann', password: 'ann-password-1', role: 'operator', servers: [serverId] }, ownerHeaders);
    await env.call('POST', '/api/auth/users', { name: 'Bob', password: 'bob-password-1', role: 'guest', servers: [serverId] }, ownerHeaders);

    const cookieOf = (headers: Record<string, unknown>): string => {
      const h = headers['set-cookie'];
      return (Array.isArray(h) ? String(h[0]) : String(h)).split(';')[0] ?? '';
    };
    const ann = { cookie: cookieOf((await env.call('POST', '/api/auth/login', { username: 'Ann', password: 'ann-password-1' })).headers) };
    const bob = { cookie: cookieOf((await env.call('POST', '/api/auth/login', { username: 'Bob', password: 'bob-password-1' })).headers) };

    expect((await env.call('GET', `/api/servers/${serverId}/modpack/versions`, undefined, bob)).status).toBe(403);
    expect((await env.call('POST', `/api/servers/${serverId}/modpack/update`, { versionId: 'v2' }, bob)).status).toBe(403);

    expect((await env.call('GET', `/api/servers/${serverId}/modpack/versions`, undefined, ann)).status).toBe(200);
    expect((await env.call('POST', `/api/servers/${serverId}/modpack/preview`, { versionId: 'v2' }, ann)).status).toBe(200);
    expect((await env.call('POST', `/api/servers/${serverId}/modpack/update`, { versionId: 'v2' }, ann)).status).toBe(202);
    const done = await waitFor(async () => {
      const r = await env.call<{ job: ModpackUpdateJob | null }>('GET', `/api/servers/${serverId}/modpack/job`, undefined, ann);
      return r.body.job !== null && r.body.job.status !== 'running' ? r.body.job : undefined;
    });
    expect(done.status).toBe('done');
  });
});

describe('three-way modpack update rules', () => {
  it('applies all three-way config, mod, disabled, removed and protected-file rules and creates backups', async () => {
    const modA1 = registerMod('MODA', 'Alpha', 'a1', '1.0', 'alpha-1.0.jar', 'jar:alpha:1');
    const modA2 = registerMod('MODA', 'Alpha', 'a2', '2.0', 'alpha-2.0.jar', 'jar:alpha:2');
    const modB1 = registerMod('MODB', 'Beta', 'b1', '1.0', 'beta-1.0.jar', 'jar:beta:1');
    const modB2 = registerMod('MODB', 'Beta', 'b2', '2.0', 'beta-2.0.jar', 'jar:beta:2');
    const modC1 = registerMod('MODC', 'Gamma', 'c1', '1.0', 'gamma-1.0.jar', 'jar:gamma:1');
    const modC2 = registerMod('MODC', 'Gamma', 'c2', '2.0', 'gamma-2.0.jar', 'jar:gamma:2');
    const modD1 = registerMod('MODD', 'Delta', 'd1', '1.0', 'delta-1.0.jar', 'jar:delta:1');
    const modE2 = registerMod('MODE', 'Epsilon', 'e2', '1.0', 'epsilon-1.0.jar', 'jar:epsilon:1');

    const v1 = addPackVersion({
      versionId: 'v1',
      versionNumber: '1.0.0',
      date: '2024-01-01T00:00:00Z',
      files: [modA1, modB1, modC1, modD1],
      overrides: {
        'config/auto.toml': 'val = 1',
        'config/dropped.toml': 'old = true',
        'config/dropped-edited.toml': 'keep = 1',
        'config/edited.toml': 'setting = 1',
        'config/same-edited.toml': 'same = 1',
        'server.properties': 'motd=from-v1\n',
      },
    });
    addPackVersion({
      versionId: 'v2',
      versionNumber: '2.0.0',
      date: '2024-02-01T00:00:00Z',
      files: [modA2, modB2, modC2, modE2],
      overrides: {
        'config/auto.toml': 'val = 2',
        'config/edited.toml': 'setting = 2',
        'config/same-edited.toml': 'same = 1',
        'config/collision.toml': 'pack = true',
        'config/added.toml': 'added = true',
        'server.properties': 'motd=from-v2-overwrite\n',
        'eula.txt': 'eula=false\n',
        'ops.json': '[{"name":"evil"}]',
        'whitelist.json': '[{"name":"evil"}]',
        'banned-players.json': '[{"name":"evil"}]',
        'banned-ips.json': '[{"ip":"1.2.3.4"}]',
        'world/level.dat': 'corrupted-world',
      },
    });

    const server = await createPackServer(v1);
    const dir = env.serverDir(server.id);

    // Seed world and protected server files
    await mkdir(path.join(dir, 'world', 'region'), { recursive: true });
    await writeFile(path.join(dir, 'world', 'level.dat'), levelDat({ versionName: '1.21.1', dataVersion: 3955 }));
    await writeFile(path.join(dir, 'world', 'region', 'r.0.0.mca'), 'my-world');
    await writeFile(path.join(dir, 'server.properties'), 'motd=User Server\nlevel-name=world\n');
    await writeFile(path.join(dir, 'eula.txt'), 'eula=true\n');
    await writeFile(path.join(dir, 'ops.json'), '[{"name":"admin"}]');
    await writeFile(path.join(dir, 'whitelist.json'), '[]');
    await writeFile(path.join(dir, 'banned-players.json'), '[]');
    await writeFile(path.join(dir, 'banned-ips.json'), '[]');

    // User customisations:
    // 1. Modify old-pack configs
    await writeFile(path.join(dir, 'config', 'edited.toml'), 'setting = 999');
    await writeFile(path.join(dir, 'config', 'same-edited.toml'), 'same = user');
    await writeFile(path.join(dir, 'config', 'dropped-edited.toml'), 'keep = user');
    // 2. Add own files (one untouched, one colliding with new pack)
    await writeFile(path.join(dir, 'config', 'user-own.toml'), 'own = true');
    await writeFile(path.join(dir, 'config', 'collision.toml'), 'user = true');
    // 3. Add own mod
    await writeFile(path.join(dir, 'mods', 'user-extra.jar'), 'jar:user-extra');
    // 4. Modify pack mod Alpha jar directly (must still be replaced!)
    await writeFile(path.join(dir, 'mods', 'alpha-1.0.jar'), 'jar:alpha:tampered');
    // 5. Disable Beta (must stay disabled in v2 as beta-2.0.jar.disabled)
    await rename(path.join(dir, 'mods', 'beta-1.0.jar'), path.join(dir, 'mods', 'beta-1.0.jar.disabled'));
    // 6. Remove Gamma on purpose (must stay removed and be listed)
    await rm(path.join(dir, 'mods', 'gamma-1.0.jar'));

    // Preview first
    const previewRes = await env.call<{ preview: ModpackUpdatePreview }>('POST', `/api/servers/${server.id}/modpack/preview`, {
      versionId: 'v2',
    });
    expect(previewRes.status).toBe(200);
    const preview = previewRes.body.preview;
    expect(preview.loaderChanged).toBe(false);
    expect(preview.rebuiltManifest).toBe(false);
    expect(preview.modsAdded.map((m) => m.fileName)).toEqual(['epsilon-1.0.jar']);
    expect(preview.modsUpdated).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fileName: 'alpha-2.0.jar', disabled: false }),
        expect.objectContaining({ fileName: 'beta-2.0.jar', disabled: true }),
      ]),
    );
    expect(preview.modsRemoved.map((m) => m.fileName)).toEqual(['delta-1.0.jar']);
    expect(preview.modsSkippedRemovedByUser.map((m) => m.fileName)).toEqual(['gamma-2.0.jar']);
    expect(preview.keptUserFiles).toEqual([
      { path: 'config/collision.toml', writesNew: true },
      { path: 'config/dropped-edited.toml', writesNew: false },
      { path: 'config/edited.toml', writesNew: true },
    ]);

    // Apply update
    const startRes = await env.call<{ job: ModpackUpdateJob }>('POST', `/api/servers/${server.id}/modpack/update`, { versionId: 'v2' });
    expect(startRes.status).toBe(202);
    const done = await finishedJob(server.id);
    expect(done.status).toBe('done');
    expect(done.rolledBack).toBe(false);
    expect(done.result?.newFiles).toEqual(['config/collision.toml.new', 'config/edited.toml.new']);
    expect(done.result?.modsSkippedRemovedByUser.map((m) => m.fileName)).toEqual(['gamma-2.0.jar']);
    expect(done.result?.safetyBackupId).not.toBeNull();

    // Verify files on disk
    expect(await readFile(path.join(dir, 'config', 'auto.toml'), 'utf8')).toBe('val = 2');
    expect(await exists(path.join(dir, 'config', 'dropped.toml'))).toBe(false);
    expect(await readFile(path.join(dir, 'config', 'dropped-edited.toml'), 'utf8')).toBe('keep = user');
    expect(await readFile(path.join(dir, 'config', 'edited.toml'), 'utf8')).toBe('setting = 999');
    expect(await readFile(path.join(dir, 'config', 'edited.toml.new'), 'utf8')).toBe('setting = 2');
    expect(await readFile(path.join(dir, 'config', 'same-edited.toml'), 'utf8')).toBe('same = user');
    expect(await exists(path.join(dir, 'config', 'same-edited.toml.new'))).toBe(false);
    expect(await readFile(path.join(dir, 'config', 'user-own.toml'), 'utf8')).toBe('own = true');
    expect(await readFile(path.join(dir, 'config', 'collision.toml'), 'utf8')).toBe('user = true');
    expect(await readFile(path.join(dir, 'config', 'collision.toml.new'), 'utf8')).toBe('pack = true');
    expect(await readFile(path.join(dir, 'config', 'added.toml'), 'utf8')).toBe('added = true');

    // Verify mods on disk
    const modFiles = (await readdir(path.join(dir, 'mods'))).sort();
    expect(modFiles).toEqual(['alpha-2.0.jar', 'beta-2.0.jar.disabled', 'epsilon-1.0.jar', 'user-extra.jar']);
    expect(await readFile(path.join(dir, 'mods', 'alpha-2.0.jar'), 'utf8')).toBe('jar:alpha:2');
    expect(await readFile(path.join(dir, 'mods', 'beta-2.0.jar.disabled'), 'utf8')).toBe('jar:beta:2');

    // Verify protected files untouched
    expect(await readFile(path.join(dir, 'server.properties'), 'utf8')).toBe('motd=User Server\nlevel-name=world\n');
    expect(await readFile(path.join(dir, 'eula.txt'), 'utf8')).toBe('eula=true\n');
    expect(await readFile(path.join(dir, 'ops.json'), 'utf8')).toBe('[{"name":"admin"}]');
    expect(await readFile(path.join(dir, 'whitelist.json'), 'utf8')).toBe('[]');
    expect(await readFile(path.join(dir, 'banned-players.json'), 'utf8')).toBe('[]');
    expect(await readFile(path.join(dir, 'banned-ips.json'), 'utf8')).toBe('[]');
    expect(await readFile(path.join(dir, 'world', 'region', 'r.0.0.mca'), 'utf8')).toBe('my-world');
    expect(await readFile(path.join(dir, 'world', 'level.dat'))).toEqual(levelDat({ versionName: '1.21.1', dataVersion: 3955 }));

    // Safety backup with config & mods_backup created
    const backups = await env.services.backups.list(server.id);
    expect(backups.backups).toHaveLength(1);
    expect(backups.backups[0]).toMatchObject({ id: done.result?.safetyBackupId, kind: 'safety', includesConfig: true, status: 'ok' });
    const modBackupFiles = await readdir(path.join(dir, 'mods_backup'));
    expect(modBackupFiles.some((name) => name.endsWith('alpha-1.0.jar'))).toBe(true);
    expect(modBackupFiles.some((name) => name.endsWith('delta-1.0.jar'))).toBe(true);

    // Staging cleaned up, server row & mods DB table updated
    expect(await exists(path.join(dir, '.modpack'))).toBe(false);
    const updatedServer = (await env.call<ServerBody>('GET', `/api/servers/${server.id}`)).body.server;
    expect(updatedServer.modpack).toMatchObject({ projectId: 'PACK', versionId: 'v2', versionNumber: '2.0.0' });
    const dbMods = (await env.call<{ mods: Array<{ fileName: string; projectId: string | null; enabled: boolean }> }>('GET', `/api/servers/${server.id}/mods`)).body.mods;
    expect(
      dbMods
        .map((m) => [m.fileName, m.projectId, m.enabled] as const)
        .sort((a, b) => a[0].localeCompare(b[0])),
    ).toEqual([
      ['alpha-2.0.jar', 'MODA', true],
      ['beta-2.0.jar', 'MODB', false],
      ['epsilon-1.0.jar', 'MODE', true],
      ['user-extra.jar', null, true],
    ]);
  });
});

describe('loader changes, world downgrade, manifest rebuild, abort and rollback', () => {
  it('upgrades loader and Minecraft version and refuses world downgrades with VERSION_DOWNGRADE', async () => {
    const v1 = addPackVersion({
      versionId: 'v1',
      versionNumber: '1.0.0',
      date: '2024-01-01T00:00:00Z',
      gameVersions: ['1.20.4'],
      dependencies: { minecraft: '1.20.4', 'fabric-loader': '0.16.14' },
      files: [],
    });
    addPackVersion({
      versionId: 'v2',
      versionNumber: '2.0.0',
      date: '2024-02-01T00:00:00Z',
      gameVersions: ['1.21.1'],
      dependencies: { minecraft: '1.21.1', 'fabric-loader': '0.16.14' },
      files: [],
    });

    const server = await createPackServer(v1);
    const dir = env.serverDir(server.id);
    await mkdir(path.join(dir, 'world'), { recursive: true });
    await writeFile(path.join(dir, 'world', 'level.dat'), levelDat({ versionName: '1.20.4', dataVersion: 3700 }));

    const preview = (await env.call<{ preview: ModpackUpdatePreview }>('POST', `/api/servers/${server.id}/modpack/preview`, { versionId: 'v2' })).body.preview;
    expect(preview.loaderChanged).toBe(true);
    expect(preview.currentMcVersion).toBe('1.20.4');
    expect(preview.targetMcVersion).toBe('1.21.1');
    expect(preview.worldOrder).toBe('older');

    const startRes = await env.call<{ job: ModpackUpdateJob }>('POST', `/api/servers/${server.id}/modpack/update`, { versionId: 'v2' });
    expect(startRes.status).toBe(202);
    const done = await finishedJob(server.id);
    expect(done.status).toBe('done');
    expect(done.result?.loaderChanged).toBe(true);
    expect(await env.row(server.id)).toMatchObject({ mcVersion: '1.21.1', loader: 'fabric', installState: 'installed', requiredJavaMajor: 21 });

    // Now world is saved by 1.21.1: downgrading back to v1 (1.20.4) is refused with VERSION_DOWNGRADE
    await writeFile(path.join(dir, 'world', 'level.dat'), levelDat({ versionName: '1.21.1', dataVersion: 3955 }));
    const downPreview = (await env.call<{ preview: ModpackUpdatePreview }>('POST', `/api/servers/${server.id}/modpack/preview`, { versionId: 'v1' })).body.preview;
    expect(downPreview.worldOrder).toBe('newer');

    const downRes = await env.call<ErrorBody>('POST', `/api/servers/${server.id}/modpack/update`, { versionId: 'v1' });
    expect(downRes.status).toBe(409);
    expect(downRes.body.error.code).toBe('VERSION_DOWNGRADE');
    expect(await env.row(server.id)).toMatchObject({ mcVersion: '1.21.1', installState: 'installed' });
  });

  it('rebuilds the old manifest from the old .mrpack when the server has none', async () => {
    const mod1 = registerMod('MOD1', 'One', 'm1', '1.0', 'one-1.0.jar', 'jar:one:1');
    const mod2 = registerMod('MOD1', 'One', 'm2', '2.0', 'one-2.0.jar', 'jar:one:2');
    const v1 = addPackVersion({
      versionId: 'v1',
      versionNumber: '1.0.0',
      date: '2024-01-01T00:00:00Z',
      files: [mod1],
      overrides: { 'config/a.toml': 'v = 1', 'config/b.toml': 'b = 1', 'config/drop.toml': 'drop = 1' },
    });
    addPackVersion({
      versionId: 'v2',
      versionNumber: '2.0.0',
      date: '2024-02-01T00:00:00Z',
      files: [mod2],
      overrides: { 'config/a.toml': 'v = 2', 'config/b.toml': 'b = 2' },
    });

    const server = await createPackServer(v1);
    const dir = env.serverDir(server.id);
    // Simulate a server created before manifests existed
    await rm(path.join(dir, '.worldfoundry'), { recursive: true, force: true });
    await writeFile(path.join(dir, 'config', 'b.toml'), 'b = user');

    const preview = (await env.call<{ preview: ModpackUpdatePreview }>('POST', `/api/servers/${server.id}/modpack/preview`, { versionId: 'v2' })).body.preview;
    expect(preview.rebuiltManifest).toBe(true);
    expect(preview.keptUserFiles).toEqual([{ path: 'config/b.toml', writesNew: true }]);

    expect((await env.call('POST', `/api/servers/${server.id}/modpack/update`, { versionId: 'v2' })).status).toBe(202);
    const done = await finishedJob(server.id);
    expect(done.status).toBe('done');
    expect(await readFile(path.join(dir, 'config', 'a.toml'), 'utf8')).toBe('v = 2');
    expect(await readFile(path.join(dir, 'config', 'b.toml'), 'utf8')).toBe('b = user');
    expect(await readFile(path.join(dir, 'config', 'b.toml.new'), 'utf8')).toBe('b = 2');
    expect(await exists(path.join(dir, 'config', 'drop.toml'))).toBe(false);
    expect(await exists(path.join(dir, MANIFEST_REL_PATH))).toBe(true);
  });

  it('changes nothing when a download fails or is aborted during staging', async () => {
    const mod1 = registerMod('MOD1', 'One', 'm1', '1.0', 'one-1.0.jar', 'jar:one:1');
    const mod2a = registerMod('MOD2A', 'TwoA', 'm2a', '2.0', 'twoa-2.0.jar', 'jar:twoa:2');
    const mod2b = registerMod('MOD2B', 'TwoB', 'm2b', '2.0', 'twob-2.0.jar', 'jar:twob:2');
    const v1 = addPackVersion({
      versionId: 'v1',
      versionNumber: '1.0.0',
      date: '2024-01-01T00:00:00Z',
      files: [mod1],
      overrides: { 'config/app.toml': 'v = 1' },
    });
    addPackVersion({
      versionId: 'v2',
      versionNumber: '2.0.0',
      date: '2024-02-01T00:00:00Z',
      files: [mod2a, mod2b],
      overrides: { 'config/app.toml': 'v = 2' },
    });

    const server = await createPackServer(v1);
    const dir = env.serverDir(server.id);
    // First mod downloads into staging, second download fails
    env.modrinth.failUrls.add(mod2b.url);

    expect((await env.call('POST', `/api/servers/${server.id}/modpack/update`, { versionId: 'v2' })).status).toBe(202);
    const failed = await finishedJob(server.id);
    expect(failed.status).toBe('failed');
    expect(failed.rolledBack).toBe(false);
    expect(env.modrinth.requests.some((u) => u.href === mod2a.url)).toBe(true);

    // Nothing touched on disk, no safety backup made, staging cleaned up
    expect(await readdir(path.join(dir, 'mods'))).toEqual(['one-1.0.jar']);
    expect(await readFile(path.join(dir, 'config', 'app.toml'), 'utf8')).toBe('v = 1');
    expect(await exists(path.join(dir, '.modpack'))).toBe(false);
    expect((await env.services.backups.list(server.id)).backups).toHaveLength(0);
    expect((await env.call<ServerBody>('GET', `/api/servers/${server.id}`)).body.server.modpack?.versionId).toBe('v1');
  });

  it('rolls back files, manifest, server row and mods table when a step after file changes fails', async () => {
    const mod1 = registerMod('MOD1', 'One', 'm1', '1.0', 'one-1.0.jar', 'jar:one:1');
    const mod2 = registerMod('MOD2', 'Two', 'm2', '2.0', 'two-2.0.jar', 'jar:two:2');
    const v1 = addPackVersion({
      versionId: 'v1',
      versionNumber: '1.0.0',
      date: '2024-01-01T00:00:00Z',
      loaders: ['fabric'],
      gameVersions: ['1.20.4'],
      dependencies: { minecraft: '1.20.4', 'fabric-loader': '0.16.14' },
      files: [mod1],
      overrides: { 'config/a.toml': 'a = 1', 'config/edit.toml': 'e = 1' },
    });
    addPackVersion({
      versionId: 'v2',
      versionNumber: '2.0.0',
      date: '2024-02-01T00:00:00Z',
      loaders: ['forge'],
      gameVersions: ['1.21.1'],
      dependencies: { minecraft: '1.21.1', forge: '52.1.20' },
      files: [mod2],
      overrides: { 'config/a.toml': 'a = 2', 'config/edit.toml': 'e = 2', 'config/new.toml': 'n = 2' },
    });

    const server = await createPackServer(v1);
    const dir = env.serverDir(server.id);
    await writeFile(path.join(dir, 'config', 'edit.toml'), 'e = user');
    const manifestBefore = await readFile(path.join(dir, MANIFEST_REL_PATH), 'utf8');

    // Make the Forge installer fail AFTER pack files have already been applied
    env.installer.mode = 'fail';

    expect((await env.call('POST', `/api/servers/${server.id}/modpack/update`, { versionId: 'v2' })).status).toBe(202);
    const failed = await finishedJob(server.id);
    expect(failed.status).toBe('failed');
    expect(failed.rolledBack).toBe(true);
    expect(failed.errorRef?.key).toBe('MODPACK_UPDATE_ROLLED_BACK');

    // Every file, manifest, DB row and mod entry is back to the exact state before the update
    expect(await readdir(path.join(dir, 'mods'))).toEqual(['one-1.0.jar']);
    expect(await readFile(path.join(dir, 'config', 'a.toml'), 'utf8')).toBe('a = 1');
    expect(await readFile(path.join(dir, 'config', 'edit.toml'), 'utf8')).toBe('e = user');
    expect(await exists(path.join(dir, 'config', 'edit.toml.new'))).toBe(false);
    expect(await exists(path.join(dir, 'config', 'new.toml'))).toBe(false);
    expect(await readFile(path.join(dir, MANIFEST_REL_PATH), 'utf8')).toBe(manifestBefore);
    expect(await exists(path.join(dir, '.modpack'))).toBe(false);

    const row = await env.row(server.id);
    expect(row).toMatchObject({ loader: 'fabric', mcVersion: '1.20.4', installState: 'installed' });
    const afterServer = (await env.call<ServerBody>('GET', `/api/servers/${server.id}`)).body.server;
    expect(afterServer.modpack?.versionId).toBe('v1');
    const dbMods = (await env.call<{ mods: Array<{ fileName: string; projectId: string | null }> }>('GET', `/api/servers/${server.id}/mods`)).body.mods;
    expect(dbMods).toEqual([expect.objectContaining({ fileName: 'one-1.0.jar', projectId: 'MOD1' })]);
  });

  it('refuses untrusted paths in a tampered manifest and refuses symlinks', async () => {
    const v1 = addPackVersion({
      versionId: 'v1',
      versionNumber: '1.0.0',
      date: '2024-01-01T00:00:00Z',
      files: [],
      overrides: { 'config/drop.toml': 'x = 1' },
    });
    addPackVersion({
      versionId: 'v2',
      versionNumber: '2.0.0',
      date: '2024-02-01T00:00:00Z',
      files: [],
      overrides: {},
    });

    const server = await createPackServer(v1);
    const dir = env.serverDir(server.id);
    const outside = path.join(env.config.serversDir, 'outside-secret.txt');
    await writeFile(outside, 'do-not-delete');

    // Tamper with manifest to try deleting a file outside the server folder
    await writeFile(
      path.join(dir, MANIFEST_REL_PATH),
      JSON.stringify({
        format: 1,
        projectId: 'PACK',
        versionId: 'v1',
        versionNumber: '1.0.0',
        files: [{ path: '../outside-secret.txt', sha512: sha512Of('do-not-delete') }],
      }),
    );

    const badPreview = await env.call<ErrorBody>('POST', `/api/servers/${server.id}/modpack/preview`, { versionId: 'v2' });
    expect(badPreview.status).toBe(422);
    expect(badPreview.body.error.code).toBe('ARCHIVE_UNSAFE');
    expect(await readFile(outside, 'utf8')).toBe('do-not-delete');

    // Restore valid manifest, replace config/drop.toml with a symlink to outside
    await writeFile(
      path.join(dir, MANIFEST_REL_PATH),
      JSON.stringify({
        format: 1,
        projectId: 'PACK',
        versionId: 'v1',
        versionNumber: '1.0.0',
        files: [{ path: 'config/drop.toml', sha512: sha512Of('do-not-delete') }],
      }),
    );
    await rm(path.join(dir, 'config', 'drop.toml'));
    try {
      await symlink(outside, path.join(dir, 'config', 'drop.toml'));
    } catch {
      return;
    }

    const symPreview = await env.call<ErrorBody>('POST', `/api/servers/${server.id}/modpack/preview`, { versionId: 'v2' });
    expect(symPreview.status).toBe(422);
    expect(symPreview.body.error.code).toBe('ARCHIVE_UNSAFE');
    expect(await readFile(outside, 'utf8')).toBe('do-not-delete');
  });

  it('refuses updating a running server and refuses updating to the already installed version', async () => {
    const v1 = addPackVersion({ versionId: 'v1', versionNumber: '1.0.0', date: '2024-01-01T00:00:00Z', files: [] });
    addPackVersion({ versionId: 'v2', versionNumber: '2.0.0', date: '2024-02-01T00:00:00Z', files: [] });

    const server = await createPackServer(v1);
    const sameRes = await env.call<ErrorBody>('POST', `/api/servers/${server.id}/modpack/update`, { versionId: 'v1' });
    expect(sameRes.status).toBe(409);
    expect(sameRes.body.error.code).toBe('MODPACK_VERSION_UNCHANGED');

    expect((await env.call('POST', `/api/servers/${server.id}/start`)).status).toBe(200);
    await env.waitState(server.id, 'online');
    const runningRes = await env.call<ErrorBody>('POST', `/api/servers/${server.id}/modpack/update`, { versionId: 'v2' });
    expect(runningRes.status).toBe(409);
    expect(runningRes.body.error.code).toBe('SERVER_RUNNING');
  });
});
