import { open, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { compareModVersions, isModName, readTmod, satisfies, type TmodInfo } from '../src/games/terraria/tmod.js';
import { parseRequiredItems, SteamWorkshopPages } from '../src/steam/workshop-page.js';
import { SteamCmd } from '../src/steam/steamcmd.js';
import { FakeTmlWorkshop, infoOf, int32, lengthOf, text, tmod, type TmodRaw } from './fake-tml-workshop.js';
import { scratchDir } from './server-env.js';

let dir: string;
beforeAll(async () => {
  dir = await scratchDir('wf-tmod-');
});

const read = async (data: Buffer, checksum = true): Promise<TmodInfo> => {
  const file = path.join(dir, 'x.tmod');
  await writeFile(file, data);
  const handle = await open(file, 'r');
  try {
    return await readTmod(handle, { checksum });
  } finally {
    await handle.close();
  }
};
const storage = { name: 'MagicStorage', version: '0.7.0.11', displayName: '[c/FF8800:Magic] Storage [i:3]\u202e', requires: ['SerousCommonLib@1.0.6.2', 'Other'] };

describe('the header of a mod file', () => {
  it('gives name, version, side and what the mod needs, also when the description is packed', async () => {
    expect(await read(tmod(storage))).toEqual({ name: 'MagicStorage', version: '0.7.0.11', displayName: 'Magic Storage', side: 'both', requires: [{ name: 'SerousCommonLib', version: '1.0.6.2' }, { name: 'Other', version: null }] });
    expect(await read(tmod({ name: 'Größe_2', side: 1 }))).toMatchObject({ name: 'Größe_2', displayName: 'Größe_2', side: 'client' });
    const long = tmod({ name: 'Long', displayName: 'x'.repeat(5000), side: 3 });
    expect(await read(long)).toMatchObject({ displayName: 'x'.repeat(100), side: 'nosync' });
  });

  const good = { name: 'Good' };
  const table = (count: number, ...rest: Buffer[]): TmodRaw => ({ data: Buffer.concat([text('Good'), text('1.0'), int32(count), ...rest]) });
  const huge = lengthOf(2 ** 31 - 1);
  it.each<[string, Buffer]>([
    ['nothing', Buffer.alloc(0)],
    ['another beginning', tmod(good, { magic: 'PK\u0003\u0004' })],
    ['a wrong checksum', tmod(good, { checksum: Buffer.alloc(20) })],
    ['data that ends too early', tmod(good).subarray(0, -1)],
    ['more data than it says', Buffer.concat([tmod(good), Buffer.from('x')])],
    ['a file cut in the header', tmod(good).subarray(0, 100)],
    ['a negative length of the data', tmod(good, { dataLength: -1 })],
    ['a huge length of the version', Buffer.concat([Buffer.from('TMOD'), huge])],
    ['a length that never ends', Buffer.concat([Buffer.from('TMOD'), Buffer.alloc(40, 0xff)])],
    ['a huge length of the name', tmod(good, { data: Buffer.concat([huge, Buffer.alloc(50)]) })],
    ['a huge number of files', tmod(good, table(2 ** 31 - 1))],
    ['a negative number of files', tmod(good, table(-1))],
    ['more files than there are', tmod(good, table(3, text('a'), int32(0), int32(0)))],
    ['a negative length of a file', tmod(good, table(1, text('Info'), int32(5), int32(-5)))],
    ['a file behind the end', tmod(good, table(1, text('Info'), int32(5), int32(5)))],
    ['a description of two gigabytes', tmod(good, { infoLength: 2 ** 31 - 1 })],
    ['a description that unpacks to more than it says', tmod({ ...good, displayName: 'x'.repeat(9000) }, { infoLength: 100 })],
    ['a description that unpacks to less than it says', tmod(good, { infoLength: 50_000 })],
    ['no description', tmod(good, table(1, text('a'), int32(1), int32(1), Buffer.from('a')))],
    ['a description without an end', tmod(good, { info: text('version') })],
    ['an unknown side', tmod({ ...good, side: 9 })],
    ['a version that is none', tmod({ ...good, version: '1.0-beta' })],
    ['a name with a path', tmod({ name: '../../evil' })],
    ['a name with a path of Windows', tmod({ name: 'a\\b' })],
    ['a name with a dot', tmod({ name: 'a.b' })],
    ['a needed mod with a path', tmod({ ...good, requires: ['../x@1.0'] })],
    ['a needed mod with a broken version', tmod({ ...good, requires: ['Lib@x'] })],
    ['text that is no UTF-8', tmod(good, { data: Buffer.concat([lengthOf(2), Buffer.from([0xc3, 0x28]), text('1.0')]) })],
  ])('refuses %s', async (_what, data) => {
    await expect(read(data)).rejects.toMatchObject({ statusCode: 422, code: 'TMOD_INVALID' });
  });

  it('takes only names that are safe as a file name on every system', () => {
    expect(['Mod', '_a1', 'Größe', '__proto__'].every(isModName)).toBe(true);
    for (const name of ['', '1a', 'a b', 'a/b', '..', 'a:b', 'CON', 'nul', 'Com1', 'a\u0000', 'a\u202eb', 'a'.repeat(101), '漢'.repeat(70)]) expect(isModName(name), name).toBe(false);
  });

  it('compares versions like tModLoader', () => {
    expect(compareModVersions('1.0.10', '1.0.9')).toBeGreaterThan(0);
    expect(compareModVersions('1.0', '1.0.0')).toBeLessThan(0);
    expect(satisfies('1.5', { name: 'x', version: '1.4' })).toBe(true);
    expect(satisfies('2.0', { name: 'x', version: '1.4' })).toBe(false);
    expect(satisfies('1.3', { name: 'x', version: '1.4' })).toBe(false);
    expect(satisfies('0.1', { name: 'x', version: null })).toBe(true);
    expect(infoOf({ name: 'x' }).length).toBeGreaterThan(0);
  });
});

describe('the required items on the page of a Workshop item', () => {
  const link = (id: string, host = 'https://steamcommunity.com', middle = 'workshop'): string => `\n\t<a href="${host}/${middle}/filedetails/?id=${id}" target="_blank" data-subscribed="0">\n<div class="requiredItem">\nLib </div>\n</a>`;
  const page = (inside: string): string => `<html><a href="https://steamcommunity.com/sharedfiles/filedetails/?id=1">x</a><div class="requiredItemsContainer" id="RequiredItems">${inside}\n</div></div>${link('999')}</html>`;

  it('are the links in their box and no others', () => {
    expect(parseRequiredItems(page(link('2908170107') + link('5', undefined, 'sharedfiles') + link('5')))).toEqual(['2908170107', '5']);
    expect(parseRequiredItems(page(link('7', 'https://evil.example') + link('8')))).toEqual([]);
    expect(parseRequiredItems(page(''))).toEqual([]);
    expect(parseRequiredItems(link('999'))).toEqual([]);
  });

  it('leaves a pause between two requests and tries a refused one again twice', async () => {
    const waits: number[] = [];
    const answers: Array<Response | Error> = [new Response(page(link('5'))), new Response('', { status: 429 }), new TypeError('network'), new Response(page(link('6')))];
    const urls: string[] = [];
    const fetch = ((url: string | URL) => {
      urls.push(String(url));
      const next = answers.shift() ?? new Response('', { status: 429 });
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
    }) as typeof globalThis.fetch;
    const pages = new SteamWorkshopPages(fetch, (ms) => {
      waits.push(ms);
      return Promise.resolve();
    });
    const { signal } = new AbortController();
    expect(await Promise.all([pages.requiredItems('1', signal), pages.requiredItems('2', signal)])).toEqual([['5'], ['6']]);
    expect(urls.map((url) => url.split('=')[1])).toEqual(['1', '2', '2', '2']);
    expect(waits.filter((ms) => ms === 1500)).toHaveLength(4);
    expect(waits.filter((ms) => ms !== 1500)).toEqual([5000, 15_000]);
    urls.length = 0;
    await expect(pages.requiredItems('3', signal)).rejects.toMatchObject({ code: 'UPSTREAM_ERROR', params: { host: 'steamcommunity.com', status: 429 } });
    expect(urls).toHaveLength(3);
    await expect(pages.requiredItems('3', AbortSignal.abort())).rejects.toThrow();
    expect(urls).toHaveLength(3);
  });
});

describe('SteamCMD and the Workshop', () => {
  const steamOf = async (runner: FakeTmlWorkshop['runner']): Promise<SteamCmd> => {
    await writeFile(path.join(dir, 'steamcmd'), '');
    return new SteamCmd({ dir: path.join(dir, 'steam'), configuredPath: path.join(dir, 'steamcmd'), platform: 'linux', runner });
  };
  const request = (ids: string[]) => ({ appId: 1281930, ids, dir: path.join(dir, 'work'), signal: new AbortController().signal, onLine: () => undefined });

  it('downloads without an account and tells which items arrived', async () => {
    const workshop = new FakeTmlWorkshop();
    workshop.add('1', { name: 'One' });
    workshop.add('2', { name: 'Two' });
    workshop.failing.set('2', 1);
    let args: readonly string[] = [];
    const steam = await steamOf((run) => {
      args = run.args;
      return workshop.runner(run);
    });
    expect([...(await steam.workshopDownload(request(['1', '2']))).done]).toEqual(['1']);
    expect(args).toEqual(['+force_install_dir', path.join(dir, 'work'), '+login', 'anonymous', '+workshop_download_item', '1281930', '1', '+workshop_download_item', '1281930', '2', '+quit']);
    await expect(steam.workshopDownload(request(['1 +quit']))).rejects.toMatchObject({ code: 'WORKSHOP_ID_INVALID' });
  });

  it('names the missing 32-bit libraries', async () => {
    const steam = await steamOf(({ onLine }) => {
      onLine('/x/steamcmd.sh: line 39: /x/linux32/steamcmd: No such file or directory');
      return Promise.resolve({ exitCode: 127, timedOut: false, aborted: false });
    });
    await expect(steam.workshopDownload(request(['1']))).rejects.toMatchObject({ code: 'STEAMCMD_FAILED', params: { reason: 'lib32' } });
  });
});
