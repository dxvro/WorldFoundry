import { beforeEach, describe, expect, it, vi } from 'vitest';

const hook = vi.hoisted(() => ({ removed: null as ((name: string) => void) | null }));
vi.mock('../src/lib/remove-tree.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/remove-tree.js')>();
  return {
    ...actual,
    removeTree: async (...args: Parameters<typeof actual.removeTree>) => {
      await actual.removeTree(...args);
      hook.removed?.(args[1]);
    },
  };
});

import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Leftovers } from '../src/lib/leftovers.js';
import { silentLogger } from '../src/lib/logger.js';
import { removeTree } from '../src/lib/remove-tree.js';
import { contains } from '../src/lib/server-files.js';
import { scratchDir } from './server-env.js';

let root: string;
let leftovers: Leftovers;
beforeEach(async () => {
  hook.removed = null;
  root = await scratchDir('wf-leftovers-');
  leftovers = new Leftovers(silentLogger);
});
const put = async (...names: string[]): Promise<string> => {
  const folder = path.join(root, ...names);
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'file'), 'x');
  return folder;
};

describe('leftovers that are handed over', () => {
  it('are those in the folder, also with two dots in front of the name, and no others', async () => {
    const server = path.join(root, 'a');
    for (const names of [['a', '..new'], ['a', 'old'], ['b', 'old'], ['ab']]) leftovers.add(root, await put(...names));
    await leftovers.forget(server);
    leftovers.start();
    await leftovers.idle();
    expect((await readdir(server)).sort()).toEqual(['..new', 'old']);
    expect((await readdir(root)).sort()).toEqual(['a', 'b']);
    expect(await readdir(path.join(root, 'b'))).toEqual([]);
  });

  it('are not looked for on another drive', () => {
    expect(contains('C:\\servers\\a', 'D:\\tmp\\old', path.win32)).toBe(false);
    expect(contains('C:\\servers\\a', 'C:\\servers\\b', path.win32)).toBe(false);
    expect(contains('C:\\servers\\a', 'C:\\servers\\a\\..new', path.win32)).toBe(true);
    expect(contains('C:\\servers\\a', 'c:\\Servers\\A\\old', path.win32)).toBe(true);
  });

  it('are left alone from the next target on', async () => {
    const targets = [await put('a', '1'), await put('a', '2')];
    const handedOver: Array<Promise<void>> = [];
    hook.removed = () => {
      handedOver.push(leftovers.forget(path.join(root, 'a')));
    };
    leftovers.add(root, ...targets);
    leftovers.start();
    await leftovers.idle();
    expect(handedOver).toHaveLength(1);
    await Promise.all(handedOver);
    expect(await readdir(path.join(root, 'a'))).toEqual(['2']);
  });
});

it('nothing is deleted after the signal, also where rm does the work', async () => {
  await put('a');
  await expect(removeTree(root, 'a', AbortSignal.abort(new Error('stop')))).rejects.toThrow('stop');
  expect(await readdir(root)).toEqual(['a']);
});
