import { eq } from 'drizzle-orm';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { appSettings } from '../src/db/schema.js';
import type { Diagnosis } from '../src/diagnosis/types.js';
import { errorMsg } from '../src/http/errors.js';
import type { AppEvent } from '../src/events/bus.js';
import { msg } from '../src/messages.js';
import { ServerEnv, wait, waitFor, type EnvOptions } from './server-env.js';

let env: ServerEnv;
let events: AppEvent[];

async function setup(options: EnvOptions = {}): Promise<void> {
  env = await ServerEnv.create(options);
  events = [];
  env.services.bus.subscribe((event) => events.push(event));
}

afterEach(async () => {
  await env.close();
});

const start = (id: string) => env.call('POST', `/api/servers/${id}/start`);
const HEAP = '[12:00:00] [Server thread/ERROR]: Encountered an unexpected exception\njava.lang.OutOfMemoryError: Java heap space';

// lets the fake server print lines and end
async function crashWith(id: string, log: string, code = 1): Promise<Diagnosis> {
  for (const line of log.split('\n')) await env.services.manager.sendCommand(id, `raw ${line}`);
  await env.services.manager.sendCommand(id, `exit ${code}`);
  const status = await env.waitState(id, 'crashed');
  if (status.diagnosis == null) throw new Error('no diagnosis');
  return status.diagnosis;
}

const stored = async (id: string): Promise<Diagnosis | null> => {
  const row = (await env.t.db.select().from(appSettings).where(eq(appSettings.key, `diagnosis.${id}`)))[0];
  return row === undefined ? null : (JSON.parse(row.value) as Diagnosis);
};

describe('the diagnosis of a crash', () => {
  it('is in the status, the API and the crash event, survives a failed start and is gone once the server is online', async () => {
    await setup();
    const server = await env.addServer();
    await start(server.id);
    const online = await env.waitState(server.id, 'online');
    expect(online.diagnosis ?? null).toBeNull();
    const diagnosis = await crashWith(server.id, HEAP);
    expect(diagnosis).toMatchObject({ startedAt: online.startedAt, exitCode: 1, signal: null, phase: 'running', causes: [{ code: 'memory-heap', confidence: 'sure', action: { code: 'open-memory' } }] });
    expect(events.find((event) => event.type === 'server.crashed')).toMatchObject({ exitCode: 1, diagnosis });
    expect((await env.call<{ server: { status: { diagnosis: Diagnosis } } }>('GET', `/api/servers/${server.id}`)).body.server.status.diagnosis).toEqual(diagnosis);
    await waitFor(async () => (await stored(server.id)) !== null);

    // the next run says nothing about memory: its end is not explained with lines of the run before
    env.spawner.mode = 'silent';
    await start(server.id);
    await env.waitState(server.id, 'starting');
    expect(env.services.manager.status(server.id).diagnosis).toEqual(diagnosis);
    expect((await crashWith(server.id, 'nothing to see')).causes).toMatchObject([{ code: 'stopped-early', confidence: 'likely' }]);

    env.spawner.mode = 'normal';
    await start(server.id);
    expect((await env.waitState(server.id, 'online')).diagnosis).toBeNull();
    await waitFor(async () => (await stored(server.id)) === null);
  });

  it('takes neither typed commands nor chat for the words of the server', async () => {
    await setup();
    const server = await env.addServer();
    await start(server.id);
    await env.waitState(server.id, 'online');
    await env.services.manager.sendCommand(server.id, 'java.lang.OutOfMemoryError: Java heap space');
    expect((await crashWith(server.id, '[12:00:00] [Server thread/INFO]: <Steve> java.lang.OutOfMemoryError: Java heap space')).causes).toEqual([]);
  });

  it('reads the crash report that the server names, but no link and no report of another run', async () => {
    await setup();
    const server = await env.addServer();
    const reports = path.join(env.serverDir(server.id), 'crash-reports');
    await mkdir(reports, { recursive: true });
    const report = '---- Minecraft Crash Report ----\n\nTime: 2026-12-22 10:00:00\nDescription: Exception in server tick loop\n\n-- Head --\nThread: Server thread\nSuspected Mod: \n\tJust Enough Guns (jeg), Version: 0.13.2\nStacktrace:\n';
    await writeFile(path.join(reports, 'crash-1-server.txt'), report);
    const outside = path.join(env.t.dir, 'outside.txt');
    await writeFile(outside, report);
    await symlink(outside, path.join(reports, 'crash-2-server.txt')).catch(() => undefined);
    const crashNaming = async (name: string | null): Promise<string[]> => {
      await start(server.id);
      await env.waitState(server.id, 'online');
      const line = name === null ? 'x' : `[12:00:00] [Server thread/ERROR]: This crash report has been saved to: ${path.join(reports, name)}`;
      return (await crashWith(server.id, line)).causes.map((cause) => cause.code);
    };
    expect(await crashNaming('crash-1-server.txt')).toEqual(['mod-crashed']);
    expect(await crashNaming('crash-2-server.txt')).toEqual([]);
    expect(await crashNaming('crash-3-server.txt')).toEqual([]);
    expect(await crashNaming(null)).toEqual([]);
  });

  it('is made for a start without a process and names no other server', async () => {
    await setup({ portProbe: async () => 'denied' });
    const server = await env.addServer({ port: 25565 });
    const failure = await start(server.id);
    expect(failure.body).toMatchObject({ error: { code: 'PORT_IN_USE' } });
    env.services.manager.markStartFailed(server.id, { text: 'x', ref: { key: 'PORT_IN_USE', params: { port: 25565, serverName: 'Secret' } } });
    const { diagnosis } = env.services.manager.status(server.id);
    expect(diagnosis).toMatchObject({ startedAt: null, causes: [{ code: 'port-in-use', params: { port: 25565 } }] });
    expect(JSON.stringify(diagnosis)).not.toContain('Secret');
  });

  it('keeps the port, but not the name, when another server of WorldFoundry holds it', async () => {
    await setup();
    const holder = await env.addServer({ name: 'Secret' });
    const server = await env.addServer({ port: holder.port });
    await start(holder.id);
    await env.waitState(holder.id, 'online');
    const error: unknown = await env.services.manager.start(server.id).catch((cause: unknown) => cause);
    env.services.manager.markStartFailed(server.id, errorMsg(error, msg('UNEXPECTED_ERROR')));
    const { diagnosis } = env.services.manager.status(server.id);
    expect(diagnosis?.causes).toMatchObject([{ code: 'port-in-use', params: { port: holder.port } }]);
    expect(JSON.stringify(env.services.manager.status(server.id))).not.toContain('Secret');
  });

  it('is saved with the exit code before a shutdown ends, because the database is closed after it', async () => {
    await setup();
    const server = await env.addServer();
    await start(server.id);
    await env.waitState(server.id, 'online');
    const crashed = new Promise<void>((resolve) => {
      env.services.bus.subscribe((event) => event.type === 'server.crashed' && resolve());
    });
    // a slow disk: every write takes longer than the one before
    const { db } = env.t;
    const write = db.transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
    let writes = 0;
    db.transaction = (async (...args: unknown[]) => {
      await wait(++writes * 100);
      return write(...args);
    }) as typeof db.transaction;
    await env.services.manager.sendCommand(server.id, 'exit 7');
    await crashed;
    await env.services.manager.shutdown(1000);
    expect((await env.row(server.id))?.lastExitCode).toBe(7);
    expect(await stored(server.id)).toMatchObject({ exitCode: 7 });
  });

  it('is known again after a restart of WorldFoundry; broken and orphaned entries are dropped', async () => {
    const diagnosis: Diagnosis = {
      at: 2,
      startedAt: 1,
      exitCode: 1,
      signal: null,
      phase: 'start',
      causes: [{ code: 'disk-full', params: {}, confidence: 'sure', action: { code: 'open-storage', target: null } }],
    };
    await setup();
    const server = await env.addServer();
    const broken = await env.addServer();
    await env.t.db.insert(appSettings).values([
      { key: `diagnosis.${server.id}`, value: JSON.stringify(diagnosis), updatedAt: new Date() },
      { key: `diagnosis.${broken.id}`, value: JSON.stringify({ ...diagnosis, causes: [{ code: 'from-the-future' }] }), updatedAt: new Date() },
      { key: 'diagnosis.gone', value: JSON.stringify(diagnosis), updatedAt: new Date() },
    ]);
    await env.services.manager.restoreDiagnoses();
    expect(env.services.manager.status(server.id)).toMatchObject({ state: 'offline', diagnosis });
    expect(env.services.manager.status(broken.id).diagnosis ?? null).toBeNull();
    await waitFor(async () => (await stored(broken.id)) === null && (await stored('gone')) === null);

    expect((await env.call('DELETE', `/api/servers/${server.id}?confirm=true`)).status).toBeLessThan(300);
    await waitFor(async () => (await stored(server.id)) === null);
  });
});
