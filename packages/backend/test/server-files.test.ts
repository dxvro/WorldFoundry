import { execFileSync } from 'node:child_process';
import { chmod, link, lstat, mkdir, open, readFile, readdir, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendServerFile,
  assertInServer,
  assertInstallFiles,
  assertInstallFolder,
  copyServerFile,
  inServerFolder,
  keepOrMakeServerFolder,
  makeServerFolder,
  readServerFile,
  readServerText,
  removeFromServer,
  statServerFile,
  writeServerFile,
} from '../src/lib/server-files.js';
import { scratchDir } from './server-env.js';

const OUTSIDE = { statusCode: 409, code: 'SERVER_FILE_OUTSIDE' };
const IRREGULAR = { statusCode: 409, code: 'SERVER_FILE_IRREGULAR' };

let base: string;
let root: string;
let outside: string;
const at = (...parts: string[]): string => path.join(root, ...parts);
const secret = (): string => path.join(outside, 'secret.key');

beforeEach(async () => {
  base = await scratchDir('server-files-');
  root = path.join(base, 'server');
  outside = path.join(base, 'data');
  await mkdir(root);
  await mkdir(outside);
  await writeFile(secret(), 'secret');
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const untouched = async (): Promise<void> => {
  expect(await readdir(outside)).toEqual(['secret.key']);
  expect(await readFile(secret(), 'utf8')).toBe('secret');
};

describe('files of a server without links', () => {
  it('reads, writes, appends, copies and removes, and leaves no temporary file behind', async () => {
    await writeServerFile(root, at('a', 'b.ini'), 'one');
    await writeServerFile(root, at('a', 'b.ini'), Buffer.from('two'));
    await appendServerFile(root, at('a', 'b.ini'), '+');
    await appendServerFile(root, at('log.txt'), 'line\n');
    await copyServerFile(root, secret(), at('a', 'copy'));
    expect(await readServerText(root, at('a', 'b.ini'))).toBe('two+');
    expect((await readServerFile(root, at('log.txt'))).toString()).toBe('line\n');
    expect(await readFile(at('a', 'copy'), 'utf8')).toBe('secret');
    expect((await readdir(at('a'))).sort()).toEqual(['b.ini', 'copy']);
    await removeFromServer(root, at('a'));
    await removeFromServer(root, at('a', 'gone'));
    expect(await readdir(root)).toEqual(['log.txt']);
  });

  it('reports a missing file like node does, or takes the given text', async () => {
    await expect(readServerFile(root, at('x', 'missing'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readServerText(root, at('x', 'missing'), { missing: '' })).toBe('');
    expect(await statServerFile(root, at('missing'))).toBeNull();
    await expect(readServerText(path.join(base, 'no-server'), path.join(base, 'no-server', 'a'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a path outside of the root, a folder in place of a file and a file that is too large', async () => {
    await expect(readServerFile(root, secret())).rejects.toMatchObject(OUTSIDE);
    await expect(writeServerFile(root, at('..', 'x'), '')).rejects.toMatchObject(OUTSIDE);
    await mkdir(at('folder'));
    await expect(readServerFile(root, at('folder'))).rejects.toMatchObject(IRREGULAR);
    await expect(writeServerFile(root, at('folder'), 'x')).rejects.toMatchObject(IRREGULAR);
    await writeFile(at('big'), '12345');
    await expect(readServerFile(root, at('big'), { maxBytes: 4 })).rejects.toMatchObject({ statusCode: 413 });
    expect(await readdir(root)).toEqual(['big', 'folder']);
  });

  it('does not read more than the limit of a file that grows meanwhile', async () => {
    await writeFile(at('grows.txt'), 'x'.repeat(5000));
    // the size as it was when the file was opened
    const probe = await open(at('grows.txt'), 'r');
    const handles = Object.getPrototypeOf(probe) as typeof probe;
    const small = Object.assign(await probe.stat(), { size: 10 });
    await probe.close();
    const looked = vi.spyOn(handles, 'stat').mockResolvedValue(small);
    try {
      await expect(readServerFile(root, at('grows.txt'), { maxBytes: 4999 })).rejects.toMatchObject({ statusCode: 413, code: 'SERVER_FILE_TOO_LARGE' });
      expect((await readServerFile(root, at('grows.txt'), { maxBytes: 5000 })).length).toBe(5000);
    } finally {
      looked.mockRestore();
    }
  });

  it('names the real place in an error of the file system', async () => {
    await writeFile(at('file'), '');
    const error = await inServerFolder(root, at('sub'), (folder) => readFile(path.join(folder, 'missing'))).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'ENOENT', path: path.join(await realpath(root), 'sub', 'missing') });
    expect((error as Error).message).not.toContain('/proc/');
  });
});

describe.skipIf(process.platform === 'win32')('links and pipes in a server folder', () => {
  it('follows neither the file itself nor one of its folders out of the server', async () => {
    await symlink(secret(), at('final'));
    await symlink(outside, at('folder'));
    await symlink('../data', at('relative'));
    await mkdir(at('deep'));
    await symlink('../folder', at('deep', 'chain'));
    for (const file of [at('final'), at('folder', 'secret.key'), at('relative', 'secret.key'), at('deep', 'chain', 'secret.key')]) {
      await expect(readServerFile(root, file), file).rejects.toMatchObject(OUTSIDE);
      await expect(readServerText(root, file, { missing: '' }), file).rejects.toMatchObject(OUTSIDE);
      await expect(statServerFile(root, file), file).rejects.toMatchObject(OUTSIDE);
      await expect(writeServerFile(root, file, 'x'), file).rejects.toMatchObject(OUTSIDE);
      await expect(appendServerFile(root, file, 'x'), file).rejects.toMatchObject(OUTSIDE);
      await expect(copyServerFile(root, secret(), file), file).rejects.toMatchObject(OUTSIDE);
      await expect(copyServerFile(root, file, at('stolen'), root), file).rejects.toMatchObject(OUTSIDE);
    }
    await expect(writeServerFile(root, at('folder', 'new', 'x'), 'x')).rejects.toMatchObject(OUTSIDE);
    await expect(makeServerFolder(root, at('folder', 'new'))).rejects.toMatchObject(OUTSIDE);
    await expect(removeFromServer(root, at('folder', 'secret.key'))).rejects.toMatchObject(OUTSIDE);
    await expect(assertInServer(root, at('folder', 'x'))).rejects.toMatchObject({ ...OUTSIDE, params: { file: 'folder/x' } });
    await untouched();
    expect((await readdir(root)).sort()).toEqual(['deep', 'final', 'folder', 'relative']);
  });

  it('refuses a link that leads to nothing', async () => {
    await symlink(path.join(outside, 'later'), at('dangling'));
    await expect(readServerText(root, at('dangling'), { missing: '' })).rejects.toMatchObject(OUTSIDE);
    await expect(writeServerFile(root, at('dangling'), 'x')).rejects.toMatchObject(OUTSIDE);
    await expect(appendServerFile(root, at('dangling'), 'x')).rejects.toMatchObject(OUTSIDE);
    await expect(makeServerFolder(root, at('dangling', 'x'))).rejects.toMatchObject(OUTSIDE);
    await untouched();
  });

  it('removes a link itself and not what it leads to', async () => {
    await symlink(outside, at('folder'));
    await removeFromServer(root, at('folder'));
    expect(await readdir(root)).toEqual([]);
    await untouched();
  });

  it('keeps links inside the server folder working, for reading and writing', async () => {
    await mkdir(at('shared'));
    await writeFile(at('shared', 'real.ini'), 'one');
    await symlink('shared', at('config'));
    await symlink(at('shared', 'real.ini'), at('settings.ini'));
    expect(await readServerText(root, at('settings.ini'))).toBe('one');
    expect(await readServerText(root, at('config', 'real.ini'))).toBe('one');
    await writeServerFile(root, at('settings.ini'), 'two');
    await writeServerFile(root, at('config', 'sub', 'new.ini'), 'new');
    expect(await readFile(at('shared', 'real.ini'), 'utf8')).toBe('two');
    expect(await readFile(at('shared', 'sub', 'new.ini'), 'utf8')).toBe('new');
    expect(await readlink(at('settings.ini'))).toBe(at('shared', 'real.ini'));
  });

  it('works when the server folder itself is or lies behind a link', async () => {
    await symlink(root, path.join(base, 'linked'));
    await symlink(base, path.join(base, 'around'));
    for (const other of [path.join(base, 'linked'), path.join(base, 'around', 'server')]) {
      await writeServerFile(other, path.join(other, 'a', 'x'), other);
      expect(await readFile(at('a', 'x'), 'utf8')).toBe(other);
      expect(await readServerText(other, path.join(other, 'a', 'x'))).toBe(other);
    }
  });

  it('is not misled by a prepared temporary file', async () => {
    for (const name of ['a.ini.part', 'a.ini.tmp', '.a.ini.tmp']) await symlink(secret(), at(name));
    await writeServerFile(root, at('a.ini'), 'x');
    expect(await readFile(at('a.ini'), 'utf8')).toBe('x');
    await untouched();
  });

  it('neither waits for a pipe nor writes into one', async () => {
    execFileSync('mkfifo', [at('pipe')]);
    await expect(readServerFile(root, at('pipe'))).rejects.toMatchObject(IRREGULAR);
    await expect(appendServerFile(root, at('pipe'), 'x')).rejects.toMatchObject(IRREGULAR);
    // nor is anything of that kind a folder
    await writeFile(at('file'), 'file');
    for (const name of ['pipe', 'file']) {
      await expect(makeServerFolder(root, at(name)), name).rejects.toMatchObject(IRREGULAR);
      await expect(keepOrMakeServerFolder(root, at(name)), name).rejects.toMatchObject(IRREGULAR);
    }
    await expect(writeServerFile(root, at('pipe'), 'x')).rejects.toMatchObject(IRREGULAR);
    expect((await lstat(at('pipe'))).isFIFO()).toBe(true);
  }, 5_000);

  it('keeps the mode of a file it replaces and takes over that of a copied one', async () => {
    await writeFile(at('private.ini'), 'x');
    await chmod(at('private.ini'), 0o600);
    await writeServerFile(root, at('private.ini'), 'y');
    expect((await stat(at('private.ini'))).mode & 0o777).toBe(0o600);
    await chmod(secret(), 0o700);
    await copyServerFile(root, secret(), at('program'));
    expect((await stat(at('program'))).mode & 0o777).toBe(0o700);
  });

  it('leaves an existing folder alone, also one on another disk, and makes a missing one only inside', async () => {
    await symlink(outside, at('worlds'));
    await keepOrMakeServerFolder(root, at('worlds'));
    await keepOrMakeServerFolder(root, at('data', 'saves'));
    expect((await stat(at('data', 'saves'))).isDirectory()).toBe(true);
    await expect(keepOrMakeServerFolder(root, at('worlds', 'new'))).rejects.toMatchObject(OUTSIDE);
    await untouched();
  });
});

describe.skipIf(process.platform === 'win32')('a file with a second name elsewhere', () => {
  it('is replaced and removed, but never written into', async () => {
    await link(secret(), at('hard'));
    await expect(appendServerFile(root, at('hard'), 'x')).rejects.toMatchObject(IRREGULAR);
    await writeServerFile(root, at('hard'), 'own');
    expect(await readFile(at('hard'), 'utf8')).toBe('own');
    await rm(at('hard'));
    await link(secret(), at('hard'));
    await removeFromServer(root, at('hard'));
    expect(await readFile(secret(), 'utf8')).toBe('secret');
  });
});

describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a link to the server folder itself', () => {
  it('is no file, and the folder above is not touched', async () => {
    await symlink('.', at('self'));
    // the folder of all servers may be closed for reading
    await chmod(base, 0o311);
    try {
      await expect(writeServerFile(root, at('self'), 'x')).rejects.toMatchObject(IRREGULAR);
      await expect(appendServerFile(root, at('self'), 'x')).rejects.toMatchObject(IRREGULAR);
    } finally {
      await chmod(base, 0o755);
    }
  });
});

describe('a folder a program is installed into', () => {
  const refused = (file: string) => ({ ...OUTSIDE, message: expect.stringContaining('move the whole folder of all servers') as string, params: { file, use: 'install' } });

  it('may be missing, or hold links that stay in the server folder', async () => {
    await assertInstallFolder(root, at('server'));
    await assertInstallFolder(path.join(base, 'none'), path.join(base, 'none', 'server'));
    await mkdir(at('server', 'lib'), { recursive: true });
    await symlink('..', at('server', 'lib', 'up'));
    await symlink('lib', at('server', 'alias'));
    await symlink(at('server', 'lib'), at('server', 'absolute'));
    // links to nothing, as some games ship them
    await symlink('missing.so.1', at('server', 'lib', 'missing.so'));
    await symlink('missing.so', at('server', 'lib', 'again.so'));
    await assertInstallFolder(root, at('server'));
    await assertInstallFiles(root);
  });

  it('is refused with every kind of link that leads out', async () => {
    await mkdir(at('server', 'a', 'b'), { recursive: true });
    await mkdir(at('other'));
    const link = at('server', 'a', 'b', 'link');
    for (const target of [outside, secret(), path.join(outside, 'new.txt'), '../../../../nothing', '/', 'loop/../../../../../x']) {
      await symlink(target, link);
      await expect(assertInstallFolder(root, at('server')), target).rejects.toMatchObject(refused('server/a/b/link'));
      await rm(link);
    }
    // through a second link, that leads to nothing or into another folder of the server
    await symlink(path.join(outside, 'new.txt'), at('other', 'out'));
    await symlink('../../../other/out', link);
    await expect(assertInstallFolder(root, at('server'))).rejects.toMatchObject(refused('server/a/b/link'));
    await rm(link);
    await symlink('../../../other', link);
    await expect(assertInstallFolder(root, at('server'))).rejects.toMatchObject(refused('server/a/b/link/out'));
    await rm(link);
    await symlink('link', link);
    await expect(assertInstallFolder(root, at('server'))).rejects.toMatchObject(refused('server/a/b/link'));
    await rm(at('server'), { recursive: true });
    await symlink(outside, at('server'));
    await expect(assertInstallFolder(root, at('server'))).rejects.toMatchObject(refused('server'));
  });

  it('is not searched where the worlds lie', async () => {
    await mkdir(at('server', 'Saved', 'Real'), { recursive: true });
    await symlink(outside, at('server', 'Saved', 'Worlds'));
    await symlink(outside, at('server', 'Saved', 'Real', 'map'));
    await assertInstallFolder(root, at('server'), [at('server', 'Saved', 'Worlds'), at('server', 'Saved', 'Real')]);
    await expect(assertInstallFolder(root, at('server'), [at('server', 'Saved', 'Worlds')])).rejects.toMatchObject(refused('server/Saved/Real/map'));
  });

  it('may be the server folder itself, whose files must not lead out while its folders may', async () => {
    await symlink(outside, at('world'));
    await assertInstallFiles(root);
    await symlink(secret(), at('run.sh'));
    await expect(assertInstallFiles(root)).rejects.toMatchObject(refused('run.sh'));
  });

  it('is accepted when all servers lie on another disk', async () => {
    const linked = path.join(base, 'linked');
    await symlink(root, linked);
    await mkdir(at('server', 'lib'), { recursive: true });
    await symlink(at('server', 'lib'), at('server', 'alias'));
    await assertInstallFolder(linked, path.join(linked, 'server'));
  });
});
