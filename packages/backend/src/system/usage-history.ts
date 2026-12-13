import { lt, sql } from 'drizzle-orm';
import type { UsageHistoryPoint, UsageHistoryResponse, UsageRange } from '../contract.js';
import type { Db } from '../db/client.js';
import { usageHistory } from '../db/schema.js';
import { silentLogger, type Logger } from '../lib/logger.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
export const HISTORY_KEEP_MS = 30 * DAY;
export const HOST_ID = '';

// how far back each range reaches and how wide one point of it is
export const RANGES: Readonly<Record<UsageRange, { spanMs: number; bucketMs: number }>> = {
  day: { spanMs: DAY, bucketMs: 5 * MINUTE },
  week: { spanMs: 7 * DAY, bucketMs: HOUR },
  month: { spanMs: 30 * DAY, bucketMs: 6 * HOUR },
};

interface Minute {
  cpuSum: number;
  cpuCount: number;
  cpuMax: number | null;
  memorySum: number;
  memoryCount: number;
  players: number | null;
}

export interface Reading {
  cpuPercent: number | null;
  memoryBytes: number | null;
  players?: number | null;
}

const round = (value: number): number => Math.round(value * 10) / 10;

// The load of the machine and of each server, one row per minute, kept for 30 days: the usage page shows when the
// machine was busy and when friends played, also after a restart of WorldFoundry.
export class UsageHistory {
  private readonly logger: Logger;
  // key: serverId and start of the minute
  private readonly open = new Map<string, { serverId: string; at: number; minute: Minute }>();
  private lastPrune = 0;
  private writing: Promise<void> = Promise.resolve();
  // cached query answers per range, valid until new rows are flushed or the clock enters a new minute
  private readonly cache = new Map<UsageRange, { minute: number; value: UsageHistoryResponse }>();
  private cacheVersion = 0;

  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
    logger?: Logger,
  ) {
    this.logger = logger ?? silentLogger;
  }

  add(at: number, serverId: string, reading: Reading): void {
    const start = Math.floor(at / MINUTE) * MINUTE;
    const key = `${serverId}\u0000${start}`;
    let entry = this.open.get(key);
    if (entry === undefined) {
      entry = { serverId, at: start, minute: { cpuSum: 0, cpuCount: 0, cpuMax: null, memorySum: 0, memoryCount: 0, players: null } };
      this.open.set(key, entry);
    }
    const minute = entry.minute;
    if (reading.cpuPercent !== null) {
      minute.cpuSum += reading.cpuPercent;
      minute.cpuCount += 1;
      minute.cpuMax = Math.max(minute.cpuMax ?? 0, reading.cpuPercent);
    }
    if (reading.memoryBytes !== null) {
      minute.memorySum += reading.memoryBytes;
      minute.memoryCount += 1;
    }
    if (reading.players !== undefined && reading.players !== null) minute.players = Math.max(minute.players ?? 0, reading.players);
  }

  // Writes the minutes that are over (all of them with `all`, when WorldFoundry stops) and drops rows older than 30 days
  flush(all = false): Promise<void> {
    const current = Math.floor(this.now() / MINUTE) * MINUTE;
    const done = [...this.open].filter(([, entry]) => all || entry.at < current);
    for (const [key] of done) this.open.delete(key);
    const rows = done.map(([, { serverId, at, minute }]) => ({
      serverId,
      at: new Date(at),
      cpuAvg: minute.cpuCount === 0 ? null : round(minute.cpuSum / minute.cpuCount),
      cpuMax: minute.cpuMax === null ? null : round(minute.cpuMax),
      memoryBytes: minute.memoryCount === 0 ? null : Math.round(minute.memorySum / minute.memoryCount),
      players: minute.players,
    }));
    const prune = this.now() - this.lastPrune >= HOUR;
    if (rows.length === 0 && !prune) return this.writing;
    this.writing = this.writing.then(async () => {
      try {
        if (rows.length > 0) {
          await this.db.transaction((tx) =>
            tx
              .insert(usageHistory)
              .values(rows)
              .onConflictDoUpdate({
                target: [usageHistory.serverId, usageHistory.at],
                set: {
                  cpuAvg: sql`excluded.cpu_avg`,
                  cpuMax: sql`excluded.cpu_max`,
                  memoryBytes: sql`excluded.memory_bytes`,
                  players: sql`excluded.players`,
                },
              }),
          );
          this.cache.clear();
          this.cacheVersion++;
        }
        if (prune) {
          this.lastPrune = this.now();
          await this.db.transaction((tx) => tx.delete(usageHistory).where(lt(usageHistory.at, new Date(this.now() - HISTORY_KEEP_MS))));
          this.cache.clear();
          this.cacheVersion++;
        }
      } catch (error) {
        this.logger.warn({ err: error }, 'The usage history could not be saved');
      }
    });
    return this.writing;
  }

  async query(range: UsageRange): Promise<UsageHistoryResponse> {
    const now = this.now();
    const minute = Math.floor(now / MINUTE);
    const cached = this.cache.get(range);
    if (cached !== undefined && cached.minute === minute) return cached.value;
    const version = this.cacheVersion;
    const { spanMs, bucketMs } = RANGES[range];
    const to = Math.floor(now / bucketMs) * bucketMs;
    const from = to - spanMs + bucketMs;
    // integer division: bound parameters may arrive as REAL, so the width goes in as a literal
    const width = sql.raw(String(Math.trunc(bucketMs)));
    const bucket = sql<number>`(${usageHistory.at} / ${width}) * ${width}`;
    const rows = await this.db
      .select({
        serverId: usageHistory.serverId,
        at: bucket,
        cpuAvg: sql<number | null>`avg(${usageHistory.cpuAvg})`,
        cpuMax: sql<number | null>`max(${usageHistory.cpuMax})`,
        memoryBytes: sql<number | null>`avg(${usageHistory.memoryBytes})`,
        players: sql<number | null>`max(${usageHistory.players})`,
      })
      .from(usageHistory)
      .where(sql`${usageHistory.at} >= ${from}`)
      .groupBy(usageHistory.serverId, bucket);

    const byServer = new Map<string, Map<number, UsageHistoryPoint>>();
    for (const row of rows) {
      let points = byServer.get(row.serverId);
      if (points === undefined) {
        points = new Map();
        byServer.set(row.serverId, points);
      }
      const at = Number(row.at);
      points.set(at, {
        at,
        cpuAvg: row.cpuAvg === null ? null : round(Number(row.cpuAvg)),
        cpuMax: row.cpuMax === null ? null : round(Number(row.cpuMax)),
        memoryBytes: row.memoryBytes === null ? null : Math.round(Number(row.memoryBytes)),
        players: row.players === null ? null : Number(row.players),
      });
    }
    // every bucket of the range, empty ones as gaps
    const series = (points: Map<number, UsageHistoryPoint> | undefined): UsageHistoryPoint[] => {
      const out: UsageHistoryPoint[] = [];
      for (let at = from; at <= to; at += bucketMs) out.push(points?.get(at) ?? { at, cpuAvg: null, cpuMax: null, memoryBytes: null, players: null });
      return out;
    };
    const result: UsageHistoryResponse = {
      range,
      bucketMs,
      from,
      to,
      host: series(byServer.get(HOST_ID)),
      servers: [...byServer.keys()].filter((id) => id !== HOST_ID).map((serverId) => ({ serverId, points: series(byServer.get(serverId)) })),
    };
    if (this.cacheVersion === version && Math.floor(this.now() / MINUTE) === minute) {
      this.cache.set(range, { minute, value: result });
    }
    return result;
  }
}
