import { eq } from 'drizzle-orm';
import path from 'node:path';
import type { Db } from '../db/client.js';
import { servers, type Server } from '../db/schema.js';
import { Diagnoses } from '../diagnosis/service.js';
import type { EventBus } from '../events/bus.js';
import { AppError } from '../http/errors.js';
import { msg, refsOf, textsOf, type MessageRef, type Text } from '../messages.js';
import type { GameAdapters } from '../games/adapters.js';
import type { KeyedLock } from '../lib/keyed-lock.js';
import { silentLogger, type Logger } from '../lib/logger.js';
import type { ServerRuntimeGuard } from '../mods/runtime-guard.js';
import { ServerConsole, notRunning } from './console.js';
import { CRASH_RESTART_DELAYS_MS, CrashRestarter } from './crash-restart.js';
import { ExitHandler } from './exit.js';
import { HISTORY_SIZE, Instance, statusMessage, type ConsoleListener, type Preparation } from './instance.js';
import { activePids, applyMetrics, winePrefixes } from './instance-metrics.js';
import { ServerLauncher } from './launcher.js';
import { LimitControl } from './limit-control.js';
import { NoLimiter, type ResourceLimiter, type ResourceLimits } from './limits.js';
import { MetricsSampler, type SampleReader } from './metrics.js';
import { InstanceOutput } from './output.js';
import { PlayerTracker } from './players.js';
import { assertPortFree } from './port-check.js';
import { probePort, type PortProbe } from './ports.js';
import { Preparations } from './preparation.js';
import { ReadinessWatch } from './readiness.js';
import type { CommandWrap, SandboxService } from './sandbox.js';
import type { ProcessSpawner } from './spawner.js';
import { ServerStopper } from './stopping.js';
import { offlineStatus, type ConsoleLine, type RuntimeStatus } from './types.js';

export { MAX_COMMAND_LENGTH } from './console.js';
export { CRASH_RESTART_DELAYS_MS, CRASH_WINDOW_MS } from './crash-restart.js';
export type { ConsoleListener } from './instance.js';

export interface ProcessManagerOptions {
  db: Db;
  serversDir: string;
  lock: KeyedLock;
  spawner: ProcessSpawner;
  games: GameAdapters;
  bus: EventBus;
  probePort?: PortProbe;
  platform?: NodeJS.Platform;
  stopTimeoutMs?: number;
  readinessIntervalMs?: number;
  startWarningMs?: number;
  closeGraceMs?: number;
  // how long a console player-count query waits for a parsable reply before treating the count as unknown
  countQueryTimeoutMs?: number;
  metricsIntervalMs?: number;
  readSamples?: SampleReader;
  logger?: Logger;
  onStarted?: (server: Server) => void;
  // waits before the 1st, 2nd and 3rd restart after a crash (servers with restartOnCrash); their count is the limit
  crashRestartDelaysMs?: readonly number[];
  // memory and CPU limits per server (Linux cgroup v2); without one servers run unlimited
  limiter?: ResourceLimiter;
  sandbox?: SandboxService;
}

export interface StartResult {
  status: RuntimeStatus;
  warnings: string[];
  // key and params per warning, same order (null where a warning has no key)
  warningRefs: Array<MessageRef | null>;
}

const notFound = (): AppError => new AppError(404, 'SERVER_NOT_FOUND', 'The server was not found.');

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });

// Starts, stops and restarts the servers, and answers what is known about them
export class ProcessManager implements ServerRuntimeGuard {
  private readonly instances = new Map<string, Instance>();
  private readonly sampler: MetricsSampler;
  private readonly logger: Logger;
  private readonly output: InstanceOutput;
  private readonly limits: LimitControl;
  private readonly players: PlayerTracker;
  private readonly readiness: ReadinessWatch;
  private readonly preparations: Preparations;
  private readonly launcher: ServerLauncher;
  private readonly stopper: ServerStopper;
  private readonly console: ServerConsole;
  private readonly crashRestarter: CrashRestarter;
  private readonly diagnoses: Diagnoses;
  private readonly probe: PortProbe;
  private shuttingDown = false;
  private startGuard: (() => AppError | null) | null = null;

  constructor(private readonly options: ProcessManagerOptions) {
    this.logger = options.logger ?? silentLogger;
    this.probe = options.probePort ?? probePort;
    const { bus, spawner, lock } = options;
    const logger = this.logger;
    const output = new InstanceOutput(bus, logger);
    this.output = output;
    const diagnoses = new Diagnoses(options.db, logger);
    this.diagnoses = diagnoses;
    this.limits = new LimitControl(options.limiter ?? new NoLimiter(), output, logger);
    this.players = new PlayerTracker({
      output,
      intervalMs: options.readinessIntervalMs === undefined ? 15_000 : options.readinessIntervalMs * 4,
      countQueryTimeoutMs: options.countQueryTimeoutMs ?? 10_000,
      sendCommand: (serverId, command) => this.sendCommand(serverId, command),
    });
    this.readiness = new ReadinessWatch({
      output,
      players: this.players,
      intervalMs: options.readinessIntervalMs ?? 2_000,
      warningMs: options.startWarningMs ?? 5 * 60_000,
      onOnline: (instance) => diagnoses.keep(instance.serverId, null),
    });
    this.preparations = new Preparations({ output, diagnoses, lock, logger, startPrepared: (serverId, preparation) => this.startLocked(serverId, preparation) });
    const isShuttingDown = (): boolean => this.shuttingDown;
    const exits = new ExitHandler({
      db: options.db,
      bus,
      output,
      limits: this.limits,
      diagnoses,
      logger,
      isShuttingDown,
      onSettled: (instance, crashed) => {
        if (this.activeServerIds().length === 0) this.sampler.stop();
        if (crashed) void this.crashRestarter.schedule(instance);
      },
    });
    this.launcher = new ServerLauncher({
      output,
      limits: this.limits,
      diagnoses,
      spawner,
      logger,
      closeGraceMs: options.closeGraceMs ?? 1500,
      onLine: (instance, stream, line) => this.console.handleLine(instance, stream, line),
      onExit: (instance, child, code, signal) => exits.finalize(instance, child, code, signal),
    });
    this.stopper = new ServerStopper({ output, preparations: this.preparations, spawner, logger, timeoutMs: options.stopTimeoutMs ?? 60_000 });
    this.console = new ServerConsole(output, this.readiness, this.stopper);
    this.crashRestarter = new CrashRestarter({
      output,
      bus,
      logger,
      delaysMs: options.crashRestartDelaysMs ?? CRASH_RESTART_DELAYS_MS,
      loadServer: (serverId) => this.loadServer(serverId),
      start: (serverId) => this.start(serverId),
      isShuttingDown,
    });
    this.sampler = new MetricsSampler(
      () => activePids(this.instances.values()),
      (metrics) => applyMetrics(this.instances, bus, metrics),
      {
        ...(options.readSamples === undefined ? {} : { read: options.readSamples }),
        ...(options.metricsIntervalMs === undefined ? {} : { intervalMs: options.metricsIntervalMs }),
        adopt: () => winePrefixes(this.instances.values()),
        log: (error) => logger.warn({ err: error }, 'Measuring CPU and memory failed'),
      },
    );
  }

  // lets the self-update veto new starts while it stops and replaces the application
  setStartGuard(guard: (() => AppError | null) | null): void {
    this.startGuard = guard;
  }

  // ---- queries -----------------------------------------------------------------------------

  isRunning(serverId: string): boolean {
    return this.instances.get(serverId)?.active ?? false;
  }

  status(serverId: string): RuntimeStatus {
    const instance = this.instances.get(serverId);
    return instance === undefined ? offlineStatus() : instance.snapshot();
  }

  statuses(): Array<{ serverId: string; status: RuntimeStatus }> {
    return [...this.instances].map(([serverId, instance]) => ({ serverId, status: instance.snapshot() }));
  }

  knownPlayerCount(serverId: string): number | null {
    const instance = this.instances.get(serverId);
    return instance === undefined ? null : this.players.known(instance);
  }

  async confirmPlayerCount(serverId: string): Promise<number | null> {
    const instance = this.instances.get(serverId);
    return instance === undefined ? null : this.players.confirm(instance);
  }

  history(serverId: string, limit = HISTORY_SIZE): ConsoleLine[] {
    return this.instances.get(serverId)?.buffer.last(limit) ?? [];
  }

  activeServerIds(): string[] {
    return [...this.instances].filter(([, instance]) => instance.active).map(([id]) => id);
  }

  listenerCount(serverId: string): number {
    return this.instances.get(serverId)?.listeners.size ?? 0;
  }

  get metricsActive(): boolean {
    return this.sampler.active;
  }

  subscribe(serverId: string, listener: ConsoleListener): () => void {
    return this.instanceOf(serverId).subscribe(listener);
  }

  forget(serverId: string): void {
    const instance = this.instances.get(serverId);
    if (instance !== undefined) this.crashRestarter.cancel(instance);
    if (instance !== undefined && !instance.active) this.instances.delete(serverId);
    this.diagnoses.keep(serverId, null);
  }

  // After a restart of WorldFoundry: what was wrong with the servers that have not been online since
  async restoreDiagnoses(): Promise<void> {
    for (const [serverId, diagnosis] of await this.diagnoses.load()) {
      const instance = this.instanceOf(serverId);
      if (!instance.active) this.output.update(instance, { diagnosis });
    }
  }

  // ---- lifecycle ---------------------------------------------------------------------------

  async start(serverId: string): Promise<StartResult> {
    if (this.shuttingDown) throw new AppError(503, 'SHUTTING_DOWN', 'The application is shutting down.');
    const blocked = this.startGuard?.() ?? null;
    if (blocked !== null) throw blocked;
    if (this.isRunning(serverId)) throw this.alreadyRunning();
    // answered before queueing on the lock, so a running installation gives an immediate error instead of a wait
    this.assertInstalled(await this.loadServer(serverId));
    this.options.lock.assertFree(serverId);
    return this.options.lock.run(serverId, () => this.startLocked(serverId, null));
  }

  async stop(serverId: string): Promise<RuntimeStatus> {
    const instance = this.instances.get(serverId);
    // "stop" during the wait for a restart after a crash cancels that restart
    if (instance !== undefined && !instance.active && instance.restartTimer !== null) {
      this.crashRestarter.cancel(instance);
      this.output.pushSystem(instance, msg('SERVER_CRASH_RESTART_CANCELLED'));
      return instance.snapshot();
    }
    if (instance === undefined || !instance.active) throw notRunning();
    this.stopper.requestStop(instance, msg('SERVER_STOPPING'));
    return instance.snapshot();
  }

  async restart(serverId: string): Promise<StartResult> {
    const instance = this.instances.get(serverId);
    if (instance?.active === true) {
      this.stopper.requestStop(instance, msg('SERVER_RESTARTING'));
      await instance.waitForExit();
    }
    return this.start(serverId);
  }

  async kill(serverId: string): Promise<RuntimeStatus> {
    const instance = this.instances.get(serverId);
    if (instance === undefined || !instance.active) throw notRunning();
    this.output.pushSystem(instance, msg('SERVER_KILLING'));
    await this.stopper.forceKill(instance);
    return instance.snapshot();
  }

  async sendCommand(serverId: string, command: string): Promise<void> {
    await this.console.send(this.instances.get(serverId), command);
  }

  // Shows a message to everyone in the game with the command its game has for that; nothing happens without one
  async tellPlayers(serverId: string, text: string): Promise<void> {
    // some games quote the text in their command
    const command = this.instances.get(serverId)?.game?.announce?.(text.replace(/["\r\n]/g, ''));
    if (command !== undefined) await this.sendCommand(serverId, command);
  }

  // Graceful stop of everything, force kill of whatever is left. Safe to call more than once.
  async shutdown(timeoutMs: number): Promise<void> {
    this.shuttingDown = true;
    for (const instance of this.instances.values()) this.crashRestarter.cancel(instance);
    const active = [...this.instances.values()].filter((instance) => instance.active);
    for (const instance of active) this.stopper.requestStop(instance, msg('SERVER_STOPPING_APP_SHUTDOWN'));
    const settled = Promise.all(active.map((instance) => instance.waitForExit()));
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs);
    });
    const outcome = await Promise.race([settled.then(() => 'done' as const), timedOut]);
    clearTimeout(timer);
    if (outcome === 'timeout') {
      const leftovers = active.filter((instance) => instance.active);
      await Promise.all(leftovers.map((instance) => this.stopper.forceKill(instance)));
      await Promise.race([Promise.all(leftovers.map((instance) => instance.waitForExit())), delay(5000)]);
    }
    this.sampler.stop();
    await this.diagnoses.settled();
  }

  // ---- start -------------------------------------------------------------------------------

  private alreadyRunning(): AppError {
    return new AppError(409, 'SERVER_ALREADY_RUNNING', 'The server is already running or starting.');
  }

  private instanceOf(serverId: string): Instance {
    let instance = this.instances.get(serverId);
    if (instance === undefined) {
      instance = new Instance(serverId);
      this.instances.set(serverId, instance);
    }
    return instance;
  }

  private async loadServer(serverId: string): Promise<Server> {
    const server = (await this.options.db.select().from(servers).where(eq(servers.id, serverId)))[0];
    if (server === undefined) throw notFound();
    return server;
  }

  private assertInstalled(server: Server): void {
    if (server.installState === 'installed') return;
    const reason: Record<Server['installState'], string> = {
      pending: 'The server is not installed yet.',
      installing: 'The installation is still running. Please wait until it has finished.',
      failed: 'The installation failed. Please start the installation again.',
      installed: '',
    };
    throw new AppError(409, 'SERVER_NOT_INSTALLED', reason[server.installState]);
  }

  private cancelled(): AppError {
    return new AppError(409, 'START_CANCELLED', 'The start was cancelled.');
  }

  private async startLocked(serverId: string, resume: Preparation | null): Promise<StartResult> {
    const { db, serversDir } = this.options;
    if (resume === null) {
      if (this.isRunning(serverId)) throw this.alreadyRunning();
    } else if (this.instances.get(serverId)?.preparation !== resume) {
      throw this.cancelled();
    }
    const server = await this.loadServer(serverId);
    this.assertInstalled(server);
    const serverDir = path.join(serversDir, server.id);
    const adapter = this.options.games.forServer(server);
    const start = await adapter.planStart(server, serverDir, { resumed: resume !== null });
    if (start.kind === 'prepare') {
      if (resume !== null) throw start.task.stillMissing();
      const preparing = this.instanceOf(serverId);
      this.preparations.begin(preparing, start.port, start.task);
      return { status: preparing.snapshot(), warnings: textsOf(start.notes), warningRefs: refsOf(start.notes) };
    }
    const { plan } = start;
    const port = plan.port;
    const instance = this.instanceOf(serverId);
    // reserved until the process runs, so two starts racing for one port cannot both pass the check
    instance.reservedPort = port;
    let notes = plan.notes;
    try {
      await assertPortFree(serverId, port, this.instances, db, this.probe);
      const sandbox = await this.options.sandbox?.prepare(server, adapter, serverDir, plan);
      const wrap: CommandWrap = sandbox?.wrap ?? ((line) => line);
      if (sandbox != null && sandbox.note !== null) notes = [...notes, sandbox.note];
      await plan.beforeSpawn(wrap);
      if (resume !== null && (resume.controller.signal.aborted || instance.preparation !== resume)) throw this.cancelled();
      instance.preparation = null;
      instance.reset(port);
      instance.javaPath = plan.javaPath;
      instance.game = adapter;
      instance.server = server;
      instance.dir = serverDir;
      instance.redact = plan.redact ?? [];
      instance.winePrefix = plan.winePrefix ?? null;
      instance.afterKill = plan.afterKill ?? null;
      this.output.pushSystem(instance, plan.startLine);
      for (const warning of notes) this.output.pushSystem(instance, msg('START_NOTE', { note: warning }));
      const line = wrap({ command: plan.command, args: plan.args, ...(plan.env === undefined ? {} : { env: plan.env }) });
      await this.launcher.spawn(instance, line.command, line.args, plan.cwd ?? serverDir, port, line.env);
      if (plan.readiness !== undefined) this.readiness.poll(instance, plan.readiness);
    } finally {
      instance.reservedPort = null;
    }

    await db
      .transaction((tx) => tx.update(servers).set({ lastStartedAt: new Date(), updatedAt: new Date() }).where(eq(servers.id, serverId)))
      .catch((error: unknown) => this.logger.error({ err: error, serverId }, 'Start time could not be saved'));
    this.readiness.armStartWarning(instance);
    this.sampler.start();
    try {
      this.options.onStarted?.(server);
    } catch (error) {
      this.logger.error({ err: error, serverId }, 'Post-start processing after the server start failed');
    }
    return { status: instance.snapshot(), warnings: textsOf(notes), warningRefs: refsOf(notes) };
  }

  // New limits for a running server take effect at once; a stopped server gets them at its next start.
  async updateLimits(serverId: string, limits: ResourceLimits): Promise<boolean> {
    const instance = this.instances.get(serverId);
    if (instance === undefined || !instance.active) return false;
    return this.limits.change(instance, limits);
  }

  // Game settings a running server has taken over already, without a restart
  updateGameSettings(serverId: string, gameSettings: string): void {
    const instance = this.instances.get(serverId);
    if (instance !== undefined && instance.server !== null) instance.server = { ...instance.server, gameSettings };
  }

  limitsStatus(): ReturnType<ResourceLimiter['status']> {
    return this.limits.status();
  }

  // Autostart and other background starters: shows a failure that happened before a process existed
  markStartFailed(serverId: string, reason: Text): void {
    const instance = this.instanceOf(serverId);
    if (instance.active) return;
    const failure = typeof reason === 'string' ? { text: reason, ref: null } : reason;
    this.output.pushSystem(instance, failure.ref === null ? `The server could not be started: ${failure.text}` : msg('START_FAILED_REASON', { reason: failure }));
    const diagnosis = this.diagnoses.ofStartFailure(instance, failure.ref);
    this.diagnoses.keep(serverId, diagnosis);
    this.output.update(instance, { state: 'crashed', pid: null, exitCode: null, ...statusMessage(reason), diagnosis });
  }

  announce(serverId: string, text: Text): void {
    const instance = this.instances.get(serverId);
    if (instance !== undefined) this.output.pushSystem(instance, text);
  }

  waitWhilePreparing(serverId: string): Promise<void> {
    if (this.instances.get(serverId)?.status.state !== 'preparing') return Promise.resolve();
    return new Promise((resolve) => {
      const unsubscribe = this.options.bus.subscribe((event) => {
        if (event.type !== 'server.status' || event.serverId !== serverId || event.status.state === 'preparing') return;
        unsubscribe();
        resolve();
      });
    });
  }

  // which running or preparing servers depend on which Java, for refusing the removal of a managed runtime
  javaUsage(): Array<{ serverId: string; javaPath: string | null; preparingMajor: number | null }> {
    return [...this.instances.values()]
      .filter((instance) => instance.active)
      .map((instance) => ({ serverId: instance.serverId, javaPath: instance.javaPath, preparingMajor: instance.preparation?.task.javaMajor ?? null }));
  }

  pendingCrashRestart(serverId: string): boolean {
    return (this.instances.get(serverId)?.restartTimer ?? null) !== null;
  }
}
