import { afterEach, describe, expect, it } from 'vitest';
import type { UsageHistoryResponse } from '../src/contract.js';
import { usageHistory } from '../src/db/schema.js';
import { HOST_ID, UsageHistory } from '../src/system/usage-history.js';
import { diskLowLevel, UsageMonitor, type UsageSources } from '../src/system/usage.js';
import { createTestDb, type TestDb } from './helpers.js';
import { ServerEnv } from './server-env.js';

const MINUTE = 60_000;
// a Monday, 10:00 UTC
const START = Date.parse('2026-12-07T10:00:00Z');

describe('the usage history', () => {
  let t: TestDb;
  afterEach(async () => {
    await t.cleanup();
  });

  it('keeps one row per minute with average, peak and the most players', async () => {
    t = await createTestDb();
    let now = START;
    const history = new UsageHistory(t.db, () => now);
    history.add(START + 1000, HOST_ID, { cpuPercent: 10, memoryBytes: 1000 });
    history.add(START + 6000, HOST_ID, { cpuPercent: 30, memoryBytes: 3000 });
    history.add(START + 1000, 's1', { cpuPercent: 5, memoryBytes: 500, players: 2 });
    history.add(START + 6000, 's1', { cpuPercent: null, memoryBytes: null, players: 3 });
    // the minute is still open: nothing is written yet
    await history.flush();
    expect(await t.db.select().from(usageHistory)).toEqual([]);

    now = START + MINUTE + 1000;
    history.add(now, HOST_ID, { cpuPercent: 50, memoryBytes: 5000 });
    await history.flush();
    const rows = await t.db.select().from(usageHistory);
    expect(rows.map((row) => ({ ...row, at: row.at.getTime() })).sort((a, b) => a.serverId.localeCompare(b.serverId))).toEqual([
      { serverId: HOST_ID, at: START, cpuAvg: 20, cpuMax: 30, memoryBytes: 2000, players: null, diskFreeBytes: null, diskTotalBytes: null },
      { serverId: 's1', at: START, cpuAvg: 5, cpuMax: 5, memoryBytes: 500, players: 3, diskFreeBytes: null, diskTotalBytes: null },
    ]);
    // stopping writes the open minute too
    await history.flush(true);
    expect(await t.db.select().from(usageHistory)).toHaveLength(3);
  });

  it('answers each range with fixed buckets and gaps where nothing was measured', async () => {
    t = await createTestDb();
    let now = START;
    const history = new UsageHistory(t.db, () => now);
    for (let minute = 0; minute < 10; minute++) {
      history.add(START + minute * MINUTE, HOST_ID, { cpuPercent: minute * 10, memoryBytes: 100 });
      history.add(START + minute * MINUTE, 's1', { cpuPercent: 1, memoryBytes: 10, players: minute < 5 ? 1 : 4 });
    }
    now = START + 10 * MINUTE;
    await history.flush();

    const day = await history.query('day');
    expect(day.bucketMs).toBe(5 * MINUTE);
    expect(day.host).toHaveLength(288);
    expect(day.to).toBe(START + 10 * MINUTE);
    const first = day.host.find((point) => point.at === START);
    expect(first).toEqual({ at: START, cpuAvg: 20, cpuMax: 40, memoryBytes: 100, players: null, diskFreeBytes: null, diskTotalBytes: null });
    expect(day.host.find((point) => point.at === START + 5 * MINUTE)?.cpuMax).toBe(90);
    expect(day.host[0]).toEqual({ at: day.from, cpuAvg: null, cpuMax: null, memoryBytes: null, players: null, diskFreeBytes: null, diskTotalBytes: null });
    expect(day.servers).toHaveLength(1);
    expect(day.servers[0]?.points.filter((point) => point.players !== null).map((point) => point.players)).toEqual([1, 4]);

    const week = await history.query('week');
    expect(week.host).toHaveLength(168);
    expect(week.host.find((point) => point.at === START)?.cpuAvg).toBe(45);
    expect((await history.query('month')).host).toHaveLength(120);
  });

  it('drops rows older than 30 days', async () => {
    t = await createTestDb();
    let now = START;
    const history = new UsageHistory(t.db, () => now);
    history.add(START, HOST_ID, { cpuPercent: 1, memoryBytes: 1 });
    now = START + MINUTE;
    await history.flush();
    now = START + 31 * 24 * 60 * MINUTE;
    history.add(now - MINUTE, HOST_ID, { cpuPercent: 2, memoryBytes: 2 });
    await history.flush();
    const rows = await t.db.select().from(usageHistory);
    expect(rows.map((row) => row.cpuAvg)).toEqual([2]);
  });

  it('is fed by the usage monitor', async () => {
    t = await createTestDb();
    let now = START;
    const history = new UsageHistory(t.db, () => now);
    let idle = 0;
    const sources: UsageSources = {
      cpuTimes: () => ({ idle: (idle += 50), total: idle * 2 }),
      totalMemory: () => 1000,
      freeMemory: () => 400,
      loadAverage: () => [0, 0, 0],
      uptimeSeconds: () => 1,
      disk: async () => null,
      servers: () => [{ serverId: 's1', cpuPercent: 12, rssBytes: 300, players: 2 }],
      ownMemory: () => 1,
      now: () => now,
    };
    const monitor = new UsageMonitor(sources, 5000, 120, history);
    monitor.start();
    monitor.stop();
    now += 5000;
    await monitor.sample();
    await monitor.flush();
    const rows = await t.db.select().from(usageHistory);
    expect(rows.find((row) => row.serverId === 's1')).toMatchObject({ cpuAvg: 12, memoryBytes: 300, players: 2 });
    expect(rows.find((row) => row.serverId === HOST_ID)).toMatchObject({ memoryBytes: 600 });
  });

  it('caches query() per range within a minute and invalidates on flush or when the minute changes', async () => {
    t = await createTestDb();
    let now = START + 5 * MINUTE + 10_000;
    const history = new UsageHistory(t.db, () => now);
    history.add(START, HOST_ID, { cpuPercent: 10, memoryBytes: 100 });
    await history.flush();

    let selects = 0;
    const realSelect = t.db.select.bind(t.db) as (...args: unknown[]) => unknown;
    t.db.select = ((...args: unknown[]) => {
      selects++;
      return realSelect(...args);
    }) as typeof t.db.select;

    // first query hits the database; a second one in the same minute reuses the cache
    const first = await history.query('day');
    const perQuery = selects;
    expect(perQuery).toBeGreaterThan(0);
    const cached = await history.query('day');
    expect(selects).toBe(perQuery);
    expect(cached).toBe(first);

    // another range has its own cache entry
    await history.query('week');
    expect(selects).toBe(2 * perQuery);
    await history.query('week');
    expect(selects).toBe(2 * perQuery);

    // flushing new rows in the same minute invalidates the cache immediately
    history.add(now, HOST_ID, { cpuPercent: 80, memoryBytes: 800 });
    await history.flush(true);
    const afterFlush = await history.query('day');
    expect(selects).toBe(3 * perQuery);
    expect(afterFlush.host.find((point) => point.at === START + 5 * MINUTE)?.cpuAvg).toBe(80);

    // advancing to the next minute invalidates the cache even without a flush
    now += MINUTE;
    await history.query('day');
    expect(selects).toBe(4 * perQuery);
  });
});

describe('the disk in the history', () => {
  const GB = 1024 ** 3;
  const HOUR = 60 * MINUTE;
  let t: TestDb;
  afterEach(async () => {
    await t.cleanup();
  });
  const load = { cpuPercent: 1, memoryBytes: 1 };
  const monitorSources = (now: () => number, disk: UsageSources['disk']): UsageSources => ({
    cpuTimes: () => ({ idle: 1, total: 2 }),
    totalMemory: () => 1000,
    freeMemory: () => 400,
    loadAverage: () => [0, 0, 0],
    uptimeSeconds: () => 1,
    disk,
    servers: () => [],
    ownMemory: () => 1,
    now,
  });

  it('is stored once per minute with its last value, for the machine only', async () => {
    t = await createTestDb();
    let now = START;
    let free = 50 * GB;
    const history = new UsageHistory(t.db, () => now);
    const monitor = new UsageMonitor({ ...monitorSources(() => now, async () => ({ totalBytes: 100 * GB, freeBytes: free })), servers: () => [{ serverId: 's1', cpuPercent: 1, rssBytes: 1 }] }, 5000, 120, history);
    await monitor.sample();
    now += 5000;
    free = 40 * GB;
    await monitor.sample();
    await monitor.flush();
    const rows = await t.db.select().from(usageHistory);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.serverId === HOST_ID)).toMatchObject({ memoryBytes: 600, diskFreeBytes: 40 * GB, diskTotalBytes: 100 * GB });
    expect(rows.find((row) => row.serverId === 's1')).toMatchObject({ diskFreeBytes: null, diskTotalBytes: null });
  });

  it('gives the last value of each bucket, also when the disk was enlarged in it, and null where it was not measured', async () => {
    t = await createTestDb();
    let now = START;
    const history = new UsageHistory(t.db, () => now);
    history.add(START, HOST_ID, { ...load, disk: { totalBytes: 100 * GB, freeBytes: 10 * GB } });
    history.add(START + MINUTE, HOST_ID, { ...load, disk: { totalBytes: 200 * GB, freeBytes: 110 * GB } });
    // reading the disk failed, the load was measured
    history.add(START + 2 * MINUTE, HOST_ID, load);
    history.add(START + 5 * MINUTE, HOST_ID, load);
    // the clock was ahead for a moment
    history.add(START + 9 * MINUTE, HOST_ID, { ...load, disk: { totalBytes: 1, freeBytes: 1 } });
    await history.flush(true);
    now = START + 6 * MINUTE;

    for (const range of ['day', 'week', 'month'] as const) {
      const { host, servers, diskFullInDays } = await history.query(range);
      const measured = host.filter((point) => point.diskTotalBytes !== null);
      expect(measured.map((point) => [point.diskFreeBytes, point.diskTotalBytes])).toEqual([[110 * GB, 200 * GB]]);
      expect(host.at(-1)?.cpuAvg).toBe(1);
      expect(diskFullInDays).toBeNull();
      expect(servers).toEqual([]);
    }
    expect((await history.query('day')).host.at(-1)).toMatchObject({ at: START + 5 * MINUTE, diskFreeBytes: null, diskTotalBytes: null });
  });

  it('estimates from all stored days, whatever the range is', async () => {
    t = await createTestDb();
    const now = START + 5 * 24 * HOUR;
    const history = new UsageHistory(t.db, () => now);
    // 10 GB a day, 100 GB free at the end
    for (let hour = 0; hour <= 120; hour++) history.add(START + hour * HOUR, HOST_ID, { ...load, disk: { totalBytes: 500 * GB, freeBytes: Math.round((150.5 - (hour * 10) / 24) * GB) } });
    await history.flush(true);
    expect((await history.query('day')).diskFullInDays).toBe(10);
    expect((await history.query('month')).diskFullInDays).toBe(10);
  });

  it('goes on with CPU and memory while reading the disk hangs, asks only once, and takes a late answer', async () => {
    t = await createTestDb();
    let now = START;
    let calls = 0;
    let answer!: (disk: { totalBytes: number; freeBytes: number }) => void;
    const history = new UsageHistory(t.db, () => now);
    const monitor = new UsageMonitor(
      monitorSources(() => now, () => {
        calls++;
        return calls === 1 ? Promise.resolve({ totalBytes: 100, freeBytes: 60 }) : new Promise((resolve) => (answer = resolve));
      }),
      20,
      120,
      history,
    );
    for (let i = 0; i < 4; i++) {
      await monitor.sample();
      now += MINUTE;
    }
    expect(calls).toBe(2);
    expect(monitor.snapshot().samples).toHaveLength(4);
    // the value from before is not passed off as the present one
    expect(monitor.snapshot().host.disk).toBeNull();
    answer({ totalBytes: 100, freeBytes: 30 });
    await new Promise((resolve) => setImmediate(resolve));
    expect(monitor.snapshot().host.disk).toEqual({ totalBytes: 100, freeBytes: 30 });
    await monitor.flush();
    const rows = await t.db.select().from(usageHistory).orderBy(usageHistory.at);
    expect(rows.map((row) => [row.memoryBytes, row.diskFreeBytes])).toEqual([[600, 60], [600, null], [600, null], [600, null], [null, 30]]);
  });

  it('records the load when reading the disk fails', async () => {
    t = await createTestDb();
    const history = new UsageHistory(t.db, () => START);
    const monitor = new UsageMonitor(monitorSources(() => START, async () => Promise.reject(new Error('EIO'))), 5000, 120, history);
    await monitor.sample();
    await monitor.flush();
    expect(await t.db.select().from(usageHistory)).toEqual([expect.objectContaining({ memoryBytes: 600, diskFreeBytes: null, diskTotalBytes: null })]);
  });
});

describe('the history route', () => {
  let env: ServerEnv;
  afterEach(async () => {
    await env?.close();
  });

  it('answers the three ranges and refuses others', async () => {
    env = await ServerEnv.create();
    for (const [range, points] of [
      ['day', 288],
      ['week', 168],
      ['month', 120],
    ] as const) {
      const response = await env.call<UsageHistoryResponse>('GET', `/api/system/usage/history?range=${range}`);
      expect(response.status).toBe(200);
      expect(response.body.host).toHaveLength(points);
      expect(response.body.host[0]).toMatchObject({ diskFreeBytes: null, diskTotalBytes: null });
      expect(response.body.diskFullInDays).toBeNull();
    }
    expect((await env.call('GET', '/api/system/usage/history?range=year')).status).toBe(400);
  });
});

describe('a disk that gets full', () => {
  it('is reported once when it falls below the level, and again only after it had room in between', async () => {
    const GB = 1024 ** 3;
    let free = 50 * GB;
    const reports: number[] = [];
    const sources: UsageSources = {
      cpuTimes: () => ({ idle: 1, total: 2 }),
      totalMemory: () => 1,
      freeMemory: () => 1,
      loadAverage: () => [0, 0, 0],
      uptimeSeconds: () => 1,
      disk: async () => ({ totalBytes: 100 * GB, freeBytes: free }),
      servers: () => [],
      ownMemory: () => 1,
      now: () => START,
    };
    const monitor = new UsageMonitor(sources, 5000, 120, null, (disk) => reports.push(disk.freeBytes));
    expect(diskLowLevel(100 * GB)).toBe(5 * GB);
    expect(diskLowLevel(40 * GB)).toBe(2 * GB);
    await monitor.sample();
    free = 4 * GB;
    await monitor.sample();
    await monitor.sample();
    free = 5.5 * GB;
    await monitor.sample();
    free = 4 * GB;
    await monitor.sample();
    expect(reports).toEqual([4 * GB]);
    free = 7 * GB;
    await monitor.sample();
    free = 3 * GB;
    await monitor.sample();
    expect(reports).toEqual([4 * GB, 3 * GB]);
  });
});
