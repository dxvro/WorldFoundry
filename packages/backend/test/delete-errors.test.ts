import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hook = vi.hoisted(() => ({ fail: null as (() => Error) | null }));
vi.mock('../src/lib/remove-tree.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/remove-tree.js')>();
  return {
    ...actual,
    removeTree: async (...args: Parameters<typeof actual.removeTree>) => {
      if (hook.fail !== null) {
        args[2]?.throwIfAborted();
        throw hook.fail();
      }
      return actual.removeTree(...args);
    },
  };
});

import { chmod, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { mods, type Mod } from '../src/db/schema.js';
import { AppError } from '../src/http/errors.js';
import { deleteError, removeFromServer } from '../src/lib/server-files.js';
import { ModEnv } from './mod-env.js';
import { ServerEnv, scratchDir } from './server-env.js';

interface ErrorBody {
  error: { code: string; message: string; params?: Record<string, unknown> };
}

const errno = (code: string, target = '/secret/abs/path'): NodeJS.ErrnoException =>
  Object.assign(new Error(`${code}: failed on ${target}`), { code, path: target });

afterEach(() => {
  hook.fail = null;
});

describe('deleteError', () => {
  it.each(['ENOTEMPTY', 'EEXIST', 'ELOOP', 'ENOTDIR'])('maps %s to 409 DELETE_KEEPS_FILLING with cause and relative name', (code) => {
    const raw = errno(code);
    const mapped = deleteError(raw, 'mods/busy');
    expect(mapped).toBeInstanceOf(AppError);
    expect(mapped).toMatchObject({
      statusCode: 409,
      code: 'DELETE_KEEPS_FILLING',
      params: { name: 'mods/busy' },
    });
    expect(mapped?.message).toBe(
      '"mods/busy" could not be deleted completely, because a program keeps creating files in it. Stop the server and try again. Files deleted so far are gone.',
    );
    expect(mapped?.message).not.toContain('/secret/abs/path');
    expect(mapped?.cause).toBe(raw);
  });

  it.each([
    ['EACCES', 'permission', 'missing permission'],
    ['EPERM', 'permission', 'missing permission'],
    ['EBUSY', 'in-use', 'file in use'],
    ['EROFS', 'read-only', 'read-only drive'],
    ['EIO', 'io', 'drive error'],
  ] as const)('maps %s to 409 DELETE_REFUSED (%s) with cause and relative name', (code, reason, text) => {
    const raw = errno(code);
    const mapped = deleteError(raw, 'world');
    expect(mapped).toBeInstanceOf(AppError);
    expect(mapped).toMatchObject({
      statusCode: 409,
      code: 'DELETE_REFUSED',
      params: { name: 'world', reason },
    });
    expect(mapped?.message).toBe(`"world" could not be deleted (${text}).`);
    expect(mapped?.message).not.toContain('/secret/abs/path');
    expect(mapped?.cause).toBe(raw);
  });

  it('leaves AppErrors, AbortSignal reasons and unrelated errors untouched', () => {
    expect(deleteError(new AppError(409, 'FILE_LOCKED', 'locked'), 'a')).toBeNull();
    expect(deleteError(new AppError(409, 'SERVER_FILE_OUTSIDE', 'outside'), 'a')).toBeNull();
    expect(deleteError(AbortSignal.abort().reason, 'a')).toBeNull();
    expect(deleteError(AbortSignal.abort(new Error('stop')).reason, 'a')).toBeNull();
    expect(deleteError(errno('ENOENT'), 'a')).toBeNull();
    expect(deleteError(new Error('boom'), 'a')).toBeNull();
    expect(deleteError(null, 'a')).toBeNull();
  });
});

describe('removeFromServer error conversion', () => {
  let base: string;
  let root: string;
  const at = (...parts: string[]): string => path.join(root, ...parts);

  beforeEach(async () => {
    base = await scratchDir('wf-delete-errors-');
    root = path.join(base, 'server');
    await mkdir(root);
  });

  afterEach(async () => {
    hook.fail = null;
    await rm(base, { recursive: true, force: true });
  });

  it('converts a folder that keeps filling into 409 DELETE_KEEPS_FILLING without an absolute path', async () => {
    await mkdir(at('mods', 'busy'), { recursive: true });
    await writeFile(at('mods', 'busy', 'a.txt'), 'x');
    const raw = errno('ENOTEMPTY', at('mods', 'busy'));
    hook.fail = () => raw;

    const caught = await removeFromServer(root, at('mods', 'busy')).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(AppError);
    expect(caught).toMatchObject({
      statusCode: 409,
      code: 'DELETE_KEEPS_FILLING',
      params: { name: 'mods/busy' },
    });
    const appError = caught as AppError;
    expect(appError.message).toContain('mods/busy');
    expect(appError.message).toContain('keeps creating files');
    expect(appError.message).not.toContain(base);
    expect(appError.message).not.toContain(root);
    expect(appError.cause).toBe(raw);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'converts a folder without write permission into 409 DELETE_REFUSED without an absolute path',
    async () => {
      await mkdir(at('locked'), { recursive: true });
      await writeFile(at('locked', 'file.txt'), 'x');
      await chmod(at('locked'), 0o555);
      try {
        const caught = await removeFromServer(root, at('locked')).catch((error: unknown) => error);
        expect(caught).toBeInstanceOf(AppError);
        expect(caught).toMatchObject({
          statusCode: 409,
          code: 'DELETE_REFUSED',
          params: { name: 'locked', reason: 'permission' },
        });
        const appError = caught as AppError;
        expect(appError.message).toContain('locked');
        expect(appError.message).toContain('missing permission');
        expect(appError.message).not.toContain(base);
        expect(appError.message).not.toContain(root);
        expect((appError.cause as NodeJS.ErrnoException | undefined)?.code).toBe('EACCES');
      } finally {
        await chmod(at('locked'), 0o755);
      }
    },
  );

  it('passes AbortSignal reasons through unchanged and leaves files untouched', async () => {
    await mkdir(at('stay'), { recursive: true });
    await writeFile(at('stay', 'file.txt'), 'x');
    const plain = new Error('stop');
    await expect(removeFromServer(root, at('stay'), AbortSignal.abort(plain))).rejects.toBe(plain);
    const coded = Object.assign(new Error('cancelled'), { code: 'EACCES' });
    await expect(removeFromServer(root, at('stay'), AbortSignal.abort(coded))).rejects.toBe(coded);
    expect(await readdir(at('stay'))).toEqual(['file.txt']);
  });

  it('passes AppErrors such as SERVER_FILE_OUTSIDE through unchanged', async () => {
    await expect(removeFromServer(root, path.join(base, 'outside'))).rejects.toMatchObject({
      statusCode: 409,
      code: 'SERVER_FILE_OUTSIDE',
    });
  });
});

describe('deleting a server through the API', () => {
  let env: ServerEnv;

  beforeEach(async () => {
    env = await ServerEnv.create();
  });

  afterEach(async () => {
    hook.fail = null;
    await env.close();
  });

  it('answers 409 DELETE_KEEPS_FILLING without an absolute path when the server folder keeps filling', async () => {
    const server = await env.addServer();
    hook.fail = () => errno('ENOTEMPTY', env.serverDir(server.id));

    const res = await env.call<ErrorBody>('DELETE', `/api/servers/${server.id}?confirm=true`);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'DELETE_KEEPS_FILLING',
      params: { name: server.name },
    });
    expect(res.body.error.message).toContain(server.name);
    expect(res.body.error.message).not.toContain(server.id);
    expect(res.body.error.message).toContain('keeps creating files');
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain(env.config.serversDir);
    expect(serialized).not.toContain(env.t.dir);
    expect(await env.row(server.id)).toBeDefined();
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'answers 409 DELETE_REFUSED without an absolute path when a subfolder has no write permission',
    async () => {
      const server = await env.addServer();
      const locked = path.join(env.serverDir(server.id), 'locked');
      await mkdir(locked, { recursive: true });
      await writeFile(path.join(locked, 'file.txt'), 'x');
      await chmod(locked, 0o555);
      try {
        const res = await env.call<ErrorBody>('DELETE', `/api/servers/${server.id}?confirm=true`);
        expect(res.status).toBe(409);
        expect(res.body.error).toMatchObject({
          code: 'DELETE_REFUSED',
          params: { name: server.name, reason: 'permission' },
        });
        expect(res.body.error.message).toContain(server.name);
        expect(res.body.error.message).not.toContain(server.id);
        expect(res.body.error.message).toContain('missing permission');
        const serialized = JSON.stringify(res.body);
        expect(serialized).not.toContain(env.config.serversDir);
        expect(serialized).not.toContain(env.t.dir);
        expect(await env.row(server.id)).toBeDefined();
      } finally {
        await chmod(locked, 0o755);
      }
    },
  );
});

describe('deleting a mod through the API', () => {
  let env: ModEnv;

  beforeEach(async () => {
    env = await ModEnv.create();
    await env.addServer('s1');
    env.fake.addProject('A', 'Alpha');
    env.fake.addVersion({ id: 'a1', projectId: 'A', number: '1', date: '2024-01-01T00:00:00Z' });
    await env.call('POST', '/api/servers/s1/mods', { projectId: 'A' });
  });

  afterEach(async () => {
    hook.fail = null;
    await env.close();
  });

  it('answers 409 with DELETE_KEEPS_FILLING and DELETE_REFUSED without absolute paths, and keeps FILE_LOCKED for EBUSY', async () => {
    const mod = (await env.t.db.select().from(mods))[0] as Mod;
    const modFile = path.join(env.serverDir('s1'), 'mods', mod.fileName);

    hook.fail = () => errno('ENOTEMPTY', modFile);
    const filling = await env.call<ErrorBody>('DELETE', `/api/servers/s1/mods/${mod.id}`);
    expect(filling.status).toBe(409);
    expect(filling.body.error).toMatchObject({ code: 'DELETE_KEEPS_FILLING', params: { name: `mods/${mod.fileName}` } });
    expect(JSON.stringify(filling.body)).not.toContain(env.serversDir);
    expect(JSON.stringify(filling.body)).not.toContain(env.t.dir);

    hook.fail = () => errno('EROFS', modFile);
    const readOnly = await env.call<ErrorBody>('DELETE', `/api/servers/s1/mods/${mod.id}`);
    expect(readOnly.status).toBe(409);
    expect(readOnly.body.error).toMatchObject({ code: 'DELETE_REFUSED', params: { name: `mods/${mod.fileName}`, reason: 'read-only' } });
    expect(JSON.stringify(readOnly.body)).not.toContain(env.serversDir);
    expect(JSON.stringify(readOnly.body)).not.toContain(env.t.dir);

    hook.fail = () => errno('EBUSY', modFile);
    const busy = await env.call<ErrorBody>('DELETE', `/api/servers/s1/mods/${mod.id}`);
    expect(busy.status).toBe(409);
    expect(busy.body.error.code).toBe('FILE_LOCKED');

    expect(await env.t.db.select().from(mods)).toHaveLength(1);
  });
});
