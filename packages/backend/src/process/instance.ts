import type { Server } from '../db/schema.js';
import type { GameAdapter, PreparationTask } from '../games/types.js';
import { refOf, textOf, type Text } from '../messages.js';
import { RingBuffer, type LineAssembler } from './lines.js';
import type { ServerProcess } from './spawner.js';
import { offlineStatus, type ConsoleLine, type RuntimeStatus, type ServerState } from './types.js';

export const HISTORY_SIZE = 2000;

const ACTIVE_STATES: ReadonlySet<ServerState> = new Set(['preparing', 'starting', 'online', 'stopping']);

export interface ConsoleListener {
  onLine(line: ConsoleLine): void;
  onStatus(status: RuntimeStatus): void;
}

// Phase before the process exists: work of the game (a missing Java runtime) runs in the background
export interface Preparation {
  task: PreparationTask;
  controller: AbortController;
}

// What is known about one server while the application runs. It holds the state and changes it only for itself; the
// modules that work with it tell the console and the rest of the application (output.ts).
export class Instance {
  constructor(readonly serverId: string) {}

  preparation: Preparation | null = null;
  javaPath: string | null = null;
  // the adapter of the running process: console lines and the stop command
  game: GameAdapter | null = null;
  // the row and folder of the running server, for adapters that talk to it (RCON, HTTPS API)
  server: Server | null = null;
  dir = '';
  playerCount: number | null = null;
  playerTimer: NodeJS.Timeout | null = null;
  // never shown in the console (an admin password on the command line)
  redact: string[] = [];
  // Wine: the prefix whose processes belong to the server, and how to end them (LaunchPlan)
  winePrefix: string | null = null;
  afterKill: (() => Promise<void>) | null = null;

  status: RuntimeStatus = offlineStatus();
  readonly buffer = new RingBuffer<ConsoleLine>(HISTORY_SIZE);
  readonly players = new Set<string>();
  readonly listeners = new Set<ConsoleListener>();
  readonly waiters: Array<() => void> = [];
  seq = 0;
  // the last line before the current run
  firstSeq = 0;
  reservedPort: number | null = null;
  child: ServerProcess | null = null;
  expectedExit = false;
  wasOnline = false;
  stopTimer: NodeJS.Timeout | null = null;
  warnTimer: NodeJS.Timeout | null = null;
  closeTimer: NodeJS.Timeout | null = null;
  finalized = true;
  readonly assemblers: LineAssembler[] = [];
  // when the last crashes happened, and the pending restart after one
  crashTimes: number[] = [];
  restartTimer: NodeJS.Timeout | null = null;

  get active(): boolean {
    return ACTIVE_STATES.has(this.status.state);
  }

  snapshot(): RuntimeStatus {
    return { ...this.status, players: [...this.players], playerCount: this.playerCount };
  }

  subscribe(listener: ConsoleListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  // back to the state before a start; what the console showed, the crashes and their diagnosis stay
  reset(port: number | null): void {
    this.players.clear();
    this.playerCount = null;
    if (this.playerTimer !== null) clearTimeout(this.playerTimer);
    this.playerTimer = null;
    this.expectedExit = false;
    this.wasOnline = false;
    this.finalized = false;
    this.child = null;
    this.firstSeq = this.seq;
    this.status = { ...offlineStatus(), port, diagnosis: this.status.diagnosis ?? null };
  }

  clearTimer(name: 'stopTimer' | 'warnTimer' | 'closeTimer'): void {
    const timer = this[name];
    if (timer !== null) clearTimeout(timer);
    this[name] = null;
  }

  clearTimers(): void {
    if (this.playerTimer !== null) clearTimeout(this.playerTimer);
    this.playerTimer = null;
    this.clearTimer('stopTimer');
    this.clearTimer('warnTimer');
    this.clearTimer('closeTimer');
  }

  waitForExit(): Promise<void> {
    if (!this.active) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  // the start or the process has ended: everyone in waitForExit() goes on
  settle(): void {
    for (const resolve of this.waiters.splice(0)) resolve();
  }
}

// status.message together with its reference
export const statusMessage = (value: Text | null): Pick<RuntimeStatus, 'message' | 'messageRef'> => ({
  message: value === null ? null : textOf(value),
  messageRef: refOf(value),
});
