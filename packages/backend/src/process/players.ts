import { playerCountMode, supportsPlayerCount } from '../games/types.js';
import type { Instance } from './instance.js';
import { stripColors } from './lines.js';
import type { InstanceOutput } from './output.js';

export interface PlayerTrackerOptions {
  output: InstanceOutput;
  intervalMs: number;
  countQueryTimeoutMs: number;
  // writes a command to the console of the server
  sendCommand: (serverId: string, command: string) => Promise<void>;
}

// Who is on a server: asks the games that do not say so on the console, and confirms the count when it matters
export class PlayerTracker {
  constructor(private readonly options: PlayerTrackerOptions) {}

  // Known player count of an online server, or null when offline/starting or the count cannot be determined right now.
  known(instance: Instance): number | null {
    if (instance.status.state !== 'online' || instance.game === null || instance.server === null) return null;
    if (!supportsPlayerCount(instance.game, instance.server)) return null;
    const mode = playerCountMode(instance.game);
    if (mode === 'console') return instance.players.size;
    if (mode === 'poll') return instance.playerCount === null ? null : Math.max(instance.playerCount, instance.players.size);
    return null;
  }

  // Confirms the current player count before an idle auto-stop. Polling games are asked again, as the last answer
  // may be as old as the interval; console-counted games send the adapter's countQuery command and wait for a parsable reply.
  async confirm(instance: Instance): Promise<number | null> {
    if (instance.status.state !== 'online' || instance.game === null || instance.server === null) return null;
    if (!supportsPlayerCount(instance.game, instance.server)) return null;
    const mode = playerCountMode(instance.game);
    if (mode === 'poll') {
      const asked = instance.child;
      await this.read(instance);
      return instance.child === asked ? this.known(instance) : null;
    }
    if (mode !== 'console') return null;
    const query = instance.game.countQuery;
    if (query === undefined) return null;

    const child = instance.child;
    let finish: (value: number | null) => void = () => undefined;
    const reply = new Promise<number | null>((resolve) => {
      let settled = false;
      finish = (value: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        resolve(value);
      };
      const timer = setTimeout(() => finish(null), this.options.countQueryTimeoutMs);
      timer.unref();
      // subscribed before the command is sent, so that a fast reply is never missed; listeners are only called later
      const unsubscribe = instance.subscribe({
        onLine: (line) => {
          if (line.stream !== 'stdout' && line.stream !== 'stderr') return;
          const count = query.parse(stripColors(line.text));
          if (count !== null && Number.isInteger(count) && count >= 0) finish(count);
        },
        onStatus: (status) => {
          if (status.state !== 'online' || instance.child !== child) finish(null);
        },
      });
    });

    try {
      await this.options.sendCommand(instance.serverId, query.command);
    } catch {
      finish(null);
      return null;
    }
    return reply;
  }

  // Games that report players only when asked (RCON, HTTPS API)
  poll(instance: Instance): void {
    if (instance.game?.playerList === undefined || instance.server === null) return;
    const child = instance.child;
    const tick = (): void => {
      instance.playerTimer = null;
      if (instance.child !== child || instance.status.state !== 'online') return;
      void this.read(instance).finally(() => {
        if (instance.child === child && instance.status.state === 'online') {
          instance.playerTimer = setTimeout(tick, this.options.intervalMs);
          instance.playerTimer.unref?.();
        }
      });
    };
    tick();
  }

  // Asks the game once who is there; a failed or unclear answer makes the count unknown
  private async read(instance: Instance): Promise<void> {
    const child = instance.child;
    let result: { names: string[] | null; count: number | null } = { names: null, count: null };
    try {
      if (instance.game?.playerList !== undefined && instance.server !== null) result = await instance.game.playerList(instance.server, instance.dir);
    } catch {
      // e.g. RCON is down
    }
    if (instance.child !== child || instance.status.state !== 'online') return;
    let changed = instance.playerCount !== result.count;
    if (result.names !== null) {
      const next = new Set(result.names);
      if (next.size !== instance.players.size || [...next].some((name) => !instance.players.has(name))) {
        changed = true;
        instance.players.clear();
        for (const name of next) instance.players.add(name);
      }
    } else if (result.count === 0 && instance.players.size > 0) {
      // Polling confirmed nobody is online (games like Valheim log joins without a leave line)
      changed = true;
      instance.players.clear();
    }
    instance.playerCount = result.count;
    if (changed) this.options.output.update(instance, {});
  }
}
