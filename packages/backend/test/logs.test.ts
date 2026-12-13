import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LogFileInfo, LogFileText } from '../src/contract.js';
import { servers } from '../src/db/schema.js';
import { LogFilesService, passwordsInText } from '../src/logs/service.js';
import { permits, type Principal } from '../src/http/permissions.js';
import { ServerEnv } from './server-env.js';

interface ErrorBody {
  error: { code: string };
}

let env: ServerEnv;
let id: string;
let dir: string;
beforeEach(async () => {
  env = await ServerEnv.create();
  id = (await env.addServer()).id;
  dir = env.serverDir(id);
  await mkdir(path.join(dir, 'logs'), { recursive: true });
  await mkdir(path.join(dir, 'crash-reports'), { recursive: true });
});
afterEach(async () => {
  await env.close();
});

const posix = process.platform !== 'win32';

async function put(name: string, content: string | Buffer, minute = 0): Promise<void> {
  const file = path.join(dir, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  const at = new Date(Date.UTC(2026, 0, 1, 12, minute));
  await utimes(file, at, at);
}
const list = async (): Promise<LogFileInfo[]> => (await env.call<{ files: LogFileInfo[] }>('GET', `/api/servers/${id}/logs`)).body.files;
const idOf = async (name: string): Promise<string> => {
  const found = (await list()).find((file) => file.name === name);
  if (found === undefined) throw new Error(`${name} is not listed`);
  return found.id;
};
const read = async (name: string, query = ''): Promise<LogFileText> => {
  const res = await env.call<LogFileText>('GET', `/api/servers/${id}/logs/${await idOf(name)}${query}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};

describe('listing log files', () => {
  it('finds logs, crash reports and Java crash files, newest first, and nothing else', async () => {
    await put('logs/latest.log', 'a', 3);
    await put('logs/2026-01-01-1.log.gz', gzipSync('b'), 2);
    await put('crash-reports/crash-2026.txt', 'c', 4);
    await put('hs_err_pid123.log', 'd', 1);
    await put('install.log', 'e', 0);
    await put('logs/notes.json', '{}', 5);
    await put('server.properties', 'rcon.password=abcdef', 6);
    const files = await list();
    expect(files.map((file) => [file.name, file.kind, file.compressed])).toEqual([
      ['crash-reports/crash-2026.txt', 'crash', false],
      ['logs/latest.log', 'log', false],
      ['logs/2026-01-01-1.log.gz', 'log', true],
      ['hs_err_pid123.log', 'crash', false],
      ['install.log', 'log', false],
    ]);
    expect(files[0]).toMatchObject({ sizeBytes: 1, modifiedAt: Date.UTC(2026, 0, 1, 12, 4) });
    expect(JSON.stringify(files)).not.toContain(dir);
  });

  it('answers unknown servers, unknown ids and paths in place of an id with an error', async () => {
    expect((await env.call('GET', '/api/servers/nope/logs')).status).toBe(404);
    const unknown = await env.call<ErrorBody>('GET', `/api/servers/${id}/logs/${'A'.repeat(24)}`);
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe('LOG_FILE_NOT_FOUND');
    for (const bad of ['..%2F..%2Fserver.properties', 'latest.log', '%2Fetc%2Fpasswd']) {
      expect((await env.call('GET', `/api/servers/${id}/logs/${bad}`)).status, bad).toBe(400);
      expect((await env.call('GET', `/api/servers/${id}/logs/${bad}/download`)).status, bad).toBe(400);
    }
  });

  it('does not accept the id of another server', async () => {
    await put('logs/only-here.log', 'a');
    const other = await env.addServer({ port: 25599 });
    expect((await env.call('GET', `/api/servers/${other.id}/logs/${await idOf('logs/only-here.log')}`)).status).toBe(404);
  });

  it('is open to operators like the console, not to guests', () => {
    const operator: Principal = { role: 'operator', kind: 'member', userId: 'u', name: 'Ann', servers: null };
    const guest: Principal = { ...operator, role: 'guest' };
    for (const route of ['/api/servers/:serverId/logs', '/api/servers/:serverId/logs/:logId', '/api/servers/:serverId/logs/:logId/download']) {
      expect(permits(operator, 'GET', route)).toBe(true);
      expect(permits(guest, 'GET', route)).toBe(false);
    }
  });

  it.runIf(posix)('ignores links, folders that are links, and pipes', async () => {
    const outside = path.join(env.serverDir('outside'), 'logs');
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, 'secret.log'), 'secret');
    await symlink(path.join(outside, 'secret.log'), path.join(dir, 'logs', 'link.log'));
    execFileSync('mkfifo', [path.join(dir, 'logs', 'pipe.log')]);
    expect((await list()).map((file) => file.name)).toEqual([]);
    await rm(path.join(dir, 'logs'), { recursive: true });
    await symlink(outside, path.join(dir, 'logs'));
    expect(await list()).toEqual([]);
  });

  it.runIf(posix)('does not follow a link to another folder or file of the same server', async () => {
    await put('logs/latest.log', 'fine');
    await put('notes/private.txt', 'private');
    await rm(path.join(dir, 'crash-reports'), { recursive: true });
    await symlink('notes', path.join(dir, 'crash-reports'));
    expect((await list()).map((file) => file.name)).toEqual(['logs/latest.log']);
    const logId = await idOf('logs/latest.log');
    await rename(path.join(dir, 'logs'), path.join(dir, 'moved'));
    await symlink('moved', path.join(dir, 'logs'));
    expect((await env.call('GET', `/api/servers/${id}/logs/${logId}`)).status).toBe(404);
  });

  it.runIf(posix)('does not follow a link that replaced a listed file', async () => {
    await put('logs/latest.log', 'fine');
    const secret = path.join(env.serverDir('outside'), 'secret.log');
    await mkdir(path.dirname(secret), { recursive: true });
    await writeFile(secret, 'secret');
    const logId = await idOf('logs/latest.log');
    await rename(path.join(dir, 'logs', 'latest.log'), path.join(dir, 'logs', 'old.txt'));
    await symlink(secret, path.join(dir, 'logs', 'latest.log'));
    expect((await env.call('GET', `/api/servers/${id}/logs/${logId}`)).status).toBe(404);
    expect((await env.call('GET', `/api/servers/${id}/logs/${logId}/download`)).status).toBe(404);
  });
});

describe('reading a log', () => {
  it('returns a small file completely, without colour codes and control characters', async () => {
    await put('logs/latest.log', '﻿\u001b[31mred\u001b[0m\r\nBell\u0007 Grüße\r\n');
    expect(await read('logs/latest.log')).toMatchObject({ text: 'red\nBell Grüße\n', truncated: false, file: { name: 'logs/latest.log' } });
  });

  it('cuts at a line and never inside a character', async () => {
    await put('logs/lines.log', Array.from({ length: 300 }, (_, i) => `line ${String(i).padStart(3, '0')} ä`).join('\n'));
    const cut = await read('logs/lines.log', '?tailKb=1');
    expect(cut.truncated).toBe(true);
    expect(cut.text).toMatch(/^line \d{3} ä\n/);
    expect(cut.text.endsWith('line 299 ä')).toBe(true);
    // one endless line of three-byte characters
    await put('logs/one.log', '€'.repeat(2000));
    const one = await read('logs/one.log', '?tailKb=1');
    expect(one.text).toMatch(/^€+$/);
  });

  it('unpacks archives and keeps their end', async () => {
    await put('logs/old.log.gz', gzipSync(Array.from({ length: 50_000 }, (_, i) => `row ${i}`).join('\n')));
    const cut = await read('logs/old.log.gz', '?tailKb=2');
    expect(cut.truncated).toBe(true);
    expect(cut.text).toMatch(/^row \d+\n/);
    expect(cut.text.endsWith('row 49999')).toBe(true);
    expect(cut.text.length).toBeLessThanOrEqual(2048);
  });

  it('stops at the limit for unpacked bytes and reports damaged archives', async () => {
    await put('logs/bomb.log.gz', gzipSync(Buffer.alloc(3 * 1024 * 1024, 0x61)));
    const small = new LogFilesService({ db: env.t.db, serversDir: path.dirname(dir), games: env.services.games, maxUnpackedBytes: 1024 * 1024 });
    await expect(small.read(id, await idOf('logs/bomb.log.gz'))).rejects.toMatchObject({ statusCode: 413, code: 'LOG_FILE_TOO_LARGE' });
    await put('logs/broken.log.gz', 'not an archive');
    const res = await env.call<ErrorBody>('GET', `/api/servers/${id}/logs/${await idOf('logs/broken.log.gz')}`);
    expect([res.status, res.body.error.code]).toEqual([422, 'LOG_FILE_DAMAGED']);
    // the queue goes on after both
    await put('logs/good.log.gz', gzipSync('good'));
    expect((await read('logs/good.log.gz')).text).toBe('good');
  });

  it('checks the length that was asked for', async () => {
    await put('logs/latest.log', 'a');
    for (const bad of ['0', '2049', 'x', '1.5']) expect((await env.call('GET', `/api/servers/${id}/logs/${await idOf('logs/latest.log')}?tailKb=${bad}`)).status, bad).toBe(400);
  });

  it('masks the passwords of the server in the text, and leaves the download as it is', async () => {
    await put('server.properties', 'motd=Hi\nrcon.password=s3cret$1\nrcon.port=25575\n');
    await env.t.db.update(servers).set({ gameSettings: JSON.stringify({ nested: { joinPassword: 'joinme!' }, adminPassword: 'abc' }) }).where(eq(servers.id, id));
    await put('logs/latest.log', 'rcon s3cret$1 used\njoinme! abc');
    expect((await read('logs/latest.log')).text).toBe('rcon *** used\n*** abc');
    const res = await env.app.inject({ method: 'GET', url: `/api/servers/${id}/logs/${await idOf('logs/latest.log')}/download` });
    expect(res.body).toBe('rcon s3cret$1 used\njoinme! abc');
  });

  it('masks a password that server.properties writes with escapes', async () => {
    await put('server.properties', 'rcon.password=MyPass\\!20,26\n');
    await put('logs/latest.log', 'login with MyPass!20,26 done');
    expect((await read('logs/latest.log')).text).toBe('login with *** done');
  });

  it('finds passwords in the formats of the games', () => {
    expect(passwordsInText('ServerAdminPassword=one1\r\nOther=x\nOptionSettings=(AdminPassword="two2",Port=1,ServerPassword="")\n<property name="TelnetPassword" value="three"/>\npassword: four')).toEqual(['one1', 'two2', 'four', 'three']);
  });
});

describe('downloading a log', () => {
  it('sends the file as an attachment that no browser renders', async () => {
    await put("logs/a b;c'd.log", '<script>alert(1)</script>');
    const res = await env.app.inject({ method: 'GET', url: `/api/servers/${id}/logs/${await idOf("logs/a b;c'd.log")}/download` });
    expect(res.statusCode).toBe(200);
    expect(res.headers).toMatchObject({ 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'content-disposition': 'attachment; filename="logs_a_b_c_d.log"', 'content-length': '25' });
    expect(res.body).toBe('<script>alert(1)</script>');
  });

  it('sends archives and empty files', async () => {
    await put('logs/old.log.gz', gzipSync('packed'));
    await put('logs/empty.log', '');
    const packed = await env.app.inject({ method: 'GET', url: `/api/servers/${id}/logs/${await idOf('logs/old.log.gz')}/download` });
    expect(packed.headers['content-type']).toBe('application/gzip');
    expect(packed.rawPayload.equals(await readFile(path.join(dir, 'logs/old.log.gz')))).toBe(true);
    const empty = await env.app.inject({ method: 'GET', url: `/api/servers/${id}/logs/${await idOf('logs/empty.log')}/download` });
    expect([empty.statusCode, empty.body]).toEqual([200, '']);
    expect((await read('logs/empty.log')).text).toBe('');
  });
});
