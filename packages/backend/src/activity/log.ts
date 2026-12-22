import { and, desc, eq, inArray, isNotNull, lt } from 'drizzle-orm';
import type { ActivityEntry, ActivityPage } from '../contract.js';
import type { Db } from '../db/client.js';
import { activity, type ActivityRow } from '../db/schema.js';

// How long entries are kept. Old ones go at start-up and then once a day.
export const ACTIVITY_KEEP_DAYS = 90;
const DAY_MS = 24 * 3600 * 1000;
export const ACTIVITY_PAGE_MAX = 200;

export type ActorKind = ActivityEntry['actorKind'];

export interface ActivityInput {
  actorKind: ActorKind;
  actorName?: string | null;
  action: string;
  serverId?: string | null;
  detail?: Record<string, unknown> | null;
}

export interface ActivityQuery {
  serverId?: string | undefined;
  // only these servers (an account with a server list); null: all
  servers?: readonly string[] | null;
  // only entries that belong to a server (non-owners never see global entries such as sign-ins or account changes)
  serverOnly?: boolean | undefined;
  // entries with an id below this one (the next page)
  before?: number | undefined;
  limit?: number | undefined;
}

const ACTOR_KINDS: ReadonlySet<string> = new Set(['owner', 'guest', 'member', 'discord', 'anonymous', 'system']);

const toEntry = (row: ActivityRow): ActivityEntry => ({
  id: row.id,
  at: row.at.getTime(),
  actorKind: ACTOR_KINDS.has(row.actorKind) ? (row.actorKind as ActorKind) : 'system',
  actorName: row.actorName,
  action: row.action,
  serverId: row.serverId,
  detail: row.detail,
});

interface Logger {
  warn(obj: object, msg: string): void;
}

// The activity log: who signed in (or failed to) and every change made through the API.
export class ActivityLog {
  private lastPrune = 0;

  constructor(
    private readonly db: Db,
    private readonly logger: Logger | null = null,
    private readonly now: () => number = Date.now,
  ) {}

  // never throws: a full disk must not turn a successful action into an error
  async record(input: ActivityInput): Promise<void> {
    try {
      await this.db.transaction((tx) =>
        tx.insert(activity).values({
          at: new Date(this.now()),
          actorKind: input.actorKind,
          actorName: input.actorName ?? null,
          action: input.action.slice(0, 200),
          serverId: input.serverId ?? null,
          detail: input.detail === undefined || input.detail === null ? null : JSON.stringify(input.detail).slice(0, 2000),
        }),
      );
      if (this.now() - this.lastPrune >= DAY_MS) await this.prune();
    } catch (error) {
      this.logger?.warn({ err: error }, 'Activity entry could not be written');
    }
  }

  async prune(): Promise<number> {
    this.lastPrune = this.now();
    const cutoff = new Date(this.now() - ACTIVITY_KEEP_DAYS * DAY_MS);
    const removed = await this.db.transaction((tx) => tx.delete(activity).where(lt(activity.at, cutoff)).returning({ id: activity.id }));
    return removed.length;
  }

  async list(query: ActivityQuery = {}): Promise<ActivityPage> {
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), ACTIVITY_PAGE_MAX);
    if (query.servers !== undefined && query.servers !== null) {
      if (query.servers.length === 0) return { entries: [], nextBefore: null };
      if (query.serverId !== undefined && !query.servers.includes(query.serverId)) return { entries: [], nextBefore: null };
    }
    const conditions = [
      query.serverId === undefined ? undefined : eq(activity.serverId, query.serverId),
      query.servers === undefined || query.servers === null ? undefined : inArray(activity.serverId, [...query.servers]),
      query.serverOnly === true ? isNotNull(activity.serverId) : undefined,
      query.before === undefined ? undefined : lt(activity.id, query.before),
    ].filter((condition) => condition !== undefined);
    const rows = await this.db
      .select()
      .from(activity)
      .where(conditions.length === 0 ? undefined : and(...conditions))
      .orderBy(desc(activity.id))
      .limit(limit + 1);
    const entries = rows.slice(0, limit).map(toEntry);
    return { entries, nextBefore: rows.length > limit ? (entries.at(-1)?.id ?? null) : null };
  }
}
