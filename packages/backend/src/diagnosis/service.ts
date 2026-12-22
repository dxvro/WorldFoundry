import { like } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { appSettings, servers } from '../db/schema.js';
import type { Logger } from '../lib/logger.js';
import type { MessageRef } from '../messages.js';
import type { Instance } from '../process/instance.js';
import { SettingsStore } from '../settings/store.js';
import { diagnoseExit, diagnoseStartFailure } from './diagnose.js';
import { crashReportName, readCrashReport } from './report.js';
import { MAX_LINES } from './text.js';
import { DIAGNOSIS_ACTIONS, DIAGNOSIS_CODES, type Diagnosis } from './types.js';

const KEY_PREFIX = 'diagnosis.';

const StoredDiagnosis = z.object({
  at: z.number(),
  startedAt: z.number().nullable(),
  exitCode: z.number().nullable(),
  signal: z.string().nullable(),
  phase: z.enum(['start', 'running']),
  causes: z.array(
    z.object({
      code: z.enum(DIAGNOSIS_CODES),
      params: z.record(z.string(), z.union([z.string(), z.number()])),
      confidence: z.enum(['sure', 'likely']),
      action: z.object({ code: z.enum(DIAGNOSIS_ACTIONS), target: z.string().nullable() }),
    }),
  ),
});

function parse(raw: string): Diagnosis | null {
  try {
    return StoredDiagnosis.parse(JSON.parse(raw));
  } catch {
    // written by another version
    return null;
  }
}

// Finds out why a server ended and remembers it until the server is online again, also across a restart of WorldFoundry
export class Diagnoses {
  private readonly store: SettingsStore;
  private readonly stored = new Set<string>();
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: Db,
    private readonly logger: Logger,
  ) {
    this.store = new SettingsStore(db);
  }

  // Answers at once unless there is a crash report to read
  ofExit(instance: Instance, exitCode: number | null, signal: string | null): Diagnosis | Promise<Diagnosis> {
    const { server, wasOnline, dir, status } = instance;
    // the buffer also holds earlier runs, lines of WorldFoundry and typed commands
    const lines = instance.buffer
      .last()
      .filter((line) => line.seq > instance.firstSeq && (line.stream === 'stdout' || line.stream === 'stderr'))
      .slice(-MAX_LINES)
      .map((line) => line.text);
    const phase = wasOnline ? 'running' : 'start';
    const base = { at: Date.now(), startedAt: status.startedAt, exitCode, signal, phase } as const;
    if (server === null) return { ...base, causes: [] };
    const conclude = (report: string[]): Diagnosis => {
      try {
        return { ...base, causes: diagnoseExit({ game: server.game, exitCode, signal, memoryLimitMb: server.memoryLimitMb, phase, port: status.port, lines, report }) };
      } catch (error) {
        // the end of the process must be handled whatever the log holds
        this.logger.error({ err: error, serverId: instance.serverId }, 'A crash could not be diagnosed');
        return { ...base, causes: [] };
      }
    };
    const report = server.game === 'minecraft' ? crashReportName(lines) : null;
    return report === null ? conclude([]) : readCrashReport(dir, report).then(conclude);
  }

  // A start that failed before there was a process; `ref` is the message shown for it
  ofStartFailure(instance: Instance, ref: MessageRef | null): Diagnosis {
    return { at: Date.now(), startedAt: null, exitCode: null, signal: null, phase: 'start', causes: diagnoseStartFailure(ref, instance.game?.definition.id ?? null) };
  }

  // null forgets it
  keep(serverId: string, diagnosis: Diagnosis | null): void {
    // the message of a failed start is gone after a restart: without a cause there would be nothing left to tell
    const value = diagnosis === null || (diagnosis.startedAt === null && diagnosis.causes.length === 0) ? null : JSON.stringify(diagnosis);
    if (value === null && !this.stored.delete(serverId)) return;
    if (value !== null) this.stored.add(serverId);
    this.writes = this.writes
      .then(() => this.store.set(KEY_PREFIX + serverId, value))
      .catch((error: unknown) => this.logger.warn({ err: error, serverId }, 'The diagnosis of a crash could not be saved'));
  }

  // everything saved so far is in the database
  settled(): Promise<void> {
    return this.writes;
  }

  // What the last run of WorldFoundry left; entries of deleted servers are removed
  async load(): Promise<Map<string, Diagnosis>> {
    const rows = await this.db.select().from(appSettings).where(like(appSettings.key, `${KEY_PREFIX}%`));
    const known = new Set((await this.db.select({ id: servers.id }).from(servers)).map((row) => row.id));
    const found = new Map<string, Diagnosis>();
    for (const row of rows) {
      const serverId = row.key.slice(KEY_PREFIX.length);
      this.stored.add(serverId);
      const diagnosis = known.has(serverId) ? parse(row.value) : null;
      if (diagnosis === null) this.keep(serverId, null);
      else found.set(serverId, diagnosis);
    }
    return found;
  }
}
