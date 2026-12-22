import type { AuthMethod } from './auth.js';
import { actorOf, seesServer, type Principal } from './permissions.js';
import websocket, { type WebSocket } from '@fastify/websocket';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../app.js';
import type { ConsoleServerMessage, EventsServerMessage } from '../contract.js';
import { AppError } from './errors.js';

export const MAX_BUFFERED_BYTES = 1024 * 1024;
const MAX_MESSAGE_BYTES = 64 * 1024;
const HEARTBEAT_MS = 30_000;
const WS_OPEN = 1;

export type SendTarget = Pick<WebSocket, 'readyState' | 'bufferedAmount' | 'send' | 'close'>;

// Sends unless the client cannot keep up: a socket with too much unsent data is closed instead of
// letting the server buffer without bound.
export function safeSend(socket: SendTarget, message: unknown): boolean {
  try {
    if (socket.readyState !== WS_OPEN) return false;
    if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      socket.close(1013, 'Client too slow');
      return false;
    }
    socket.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

const serverParams = z.object({ serverId: z.string().min(1).max(100) });
const consoleQuery = z.object({ history: z.coerce.number().int().min(0).max(2000).default(1000) });
const clientMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('command'), command: z.string(), id: z.string().max(64).optional() }),
  z.object({ type: z.literal('ping') }),
]);

const errorMessage = (code: string, message: string, id?: string): Extract<ConsoleServerMessage, { type: 'error' }> => ({
  type: 'error',
  code,
  message,
  ...(id === undefined ? {} : { id }),
});

function keepAlive(socket: WebSocket, intervalMs: number, checkLive?: () => Promise<boolean>): () => void {
  let alive = true;
  let stopped = false;
  socket.on('pong', () => {
    alive = true;
  });
  const timer = setInterval(() => {
    void (async () => {
      try {
        if (checkLive !== undefined && !(await checkLive())) {
          if (!stopped && socket.readyState === WS_OPEN) socket.close(4401, 'Session invalid');
          clearInterval(timer);
          return;
        }
        if (stopped) return;
        if (!alive) {
          socket.terminate();
          return;
        }
        alive = false;
        socket.ping();
      } catch {
        clearInterval(timer);
      }
    })();
  }, intervalMs);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

const sendConsole = (socket: SendTarget, message: ConsoleServerMessage): boolean => safeSend(socket, message);
const sendEvent = (socket: SendTarget, message: EventsServerMessage): boolean => safeSend(socket, message);

export interface WebSocketRegistry {
  closeSession(sessionId: string): void;
  closeAll(): void;
}

export function registerWebSocketRoutes(app: FastifyInstance, { services }: AppContext, heartbeatMs = HEARTBEAT_MS): WebSocketRegistry {
  const { manager, bus, servers, auth } = services;
  void app.register(websocket, { options: { maxPayload: MAX_MESSAGE_BYTES } });

  // every open socket (closed on credential changes) and session sockets grouped by session id (closed on single-session logout)
  const openSockets = new Set<WebSocket>();
  const sessionSockets = new Map<string, Set<WebSocket>>();
  const closeInvalid = (socket: WebSocket): void => {
    try {
      if (socket.readyState === WS_OPEN) socket.close(4401, 'Session invalid');
    } catch {
      // already closing or closed
    }
  };
  const trackSocket = (socket: WebSocket, sessionId: string | null): (() => void) => {
    openSockets.add(socket);
    let group: Set<WebSocket> | undefined;
    if (sessionId !== null) {
      group = sessionSockets.get(sessionId);
      if (group === undefined) {
        group = new Set();
        sessionSockets.set(sessionId, group);
      }
      group.add(socket);
    }
    return () => {
      openSockets.delete(socket);
      if (group !== undefined) {
        group.delete(socket);
        if (group.size === 0 && sessionId !== null) sessionSockets.delete(sessionId);
      }
    };
  };
  const closeSession = (sessionId: string): void => {
    const group = sessionSockets.get(sessionId);
    if (group === undefined) return;
    for (const socket of [...group]) closeInvalid(socket);
  };
  const closeAll = (): void => {
    for (const socket of [...openSockets]) closeInvalid(socket);
  };
  const isSocketLiveSync = (authMethod: AuthMethod | null, sessionId: string | null): boolean => {
    if (authMethod === 'bearer') return true;
    if (authMethod === 'session') return sessionId !== null && auth.isSessionLive(sessionId);
    return !auth.enabled;
  };
  // checks liveness without extending session expiry; non-bearer sockets without a session fail once a login is in place
  const isSocketLive = async (authMethod: AuthMethod | null, sessionId: string | null): Promise<boolean> => {
    if (!isSocketLiveSync(authMethod, sessionId)) return false;
    if (authMethod === 'bearer') return true;
    await auth.refreshIfStale();
    return isSocketLiveSync(authMethod, sessionId);
  };

  void app.register(async (scope) => {
    scope.get(
      '/api/servers/:serverId/console',
      {
        websocket: true,
        // runs before the upgrade, so bad input is answered with a plain HTTP 400 and an unknown server with a 404
        preHandler: async (request) => {
          const { serverId } = serverParams.parse(request.params);
          consoleQuery.parse(request.query);
          await servers.get(serverId);
        },
      },
      (socket, request) => {
        const { sessionId, authMethod } = request;
        if (!isSocketLiveSync(authMethod, sessionId)) {
          closeInvalid(socket);
          return;
        }
        const { serverId } = serverParams.parse(request.params);
        const { history } = consoleQuery.parse(request.query);
        const untrack = trackSocket(socket, sessionId);
        const stopBeat = keepAlive(socket, heartbeatMs, authMethod === 'bearer' ? undefined : () => isSocketLive(authMethod, sessionId));
        // status and history go out in the same tick the listener is added, so no line can slip between them
        sendConsole(socket, { type: 'status', status: manager.status(serverId) });
        sendConsole(socket, { type: 'history', lines: manager.history(serverId, history) });
        const unsubscribe = manager.subscribe(serverId, {
          onLine: (line) => sendConsole(socket, { type: 'line', line }),
          onStatus: (status) => sendConsole(socket, { type: 'status', status }),
        });
        let cleaned = false;
        const cleanup = (): void => {
          if (cleaned) return;
          cleaned = true;
          untrack();
          unsubscribe();
          stopBeat();
        };
        socket.on('close', cleanup);
        socket.on('error', cleanup);
        socket.on('message', (data, isBinary) => {
          handleMessage(socket, serverId, data, isBinary, request.principal, authMethod, sessionId).catch((error: unknown) => {
            app.log.error({ err: error, serverId }, 'WebSocket message could not be processed');
          });
        });
      },
    );

    scope.get('/api/events', { websocket: true }, (socket, request) => {
      const { sessionId, authMethod } = request;
      if (!isSocketLiveSync(authMethod, sessionId)) {
        closeInvalid(socket);
        return;
      }
      const untrack = trackSocket(socket, sessionId);
      const stopBeat = keepAlive(socket, heartbeatMs, authMethod === 'bearer' ? undefined : () => isSocketLive(authMethod, sessionId));
      // an account limited to some servers hears only of those
      const principal = request.principal;
      const visible = (serverId: string): boolean => principal === null || seesServer(principal, serverId);
      sendEvent(socket, { type: 'snapshot', serverTime: Date.now(), servers: manager.statuses().filter((entry) => visible(entry.serverId)) });
      const unsubscribe = bus.subscribe((event) => {
        if ('serverId' in event && typeof event.serverId === 'string' && !visible(event.serverId)) return;
        // addresses of failed sign-ins are for the owner only
        if (event.type === 'auth.blocked' && principal !== null && principal.role !== 'owner') return;
        sendEvent(socket, event);
      });
      let cleaned = false;
      const cleanup = (): void => {
        if (cleaned) return;
        cleaned = true;
        untrack();
        unsubscribe();
        stopBeat();
      };
      socket.on('close', cleanup);
      socket.on('error', cleanup);
      socket.on('message', (data, isBinary) => {
        void (async () => {
          if (!(await isSocketLive(authMethod, sessionId))) {
            closeInvalid(socket);
            return;
          }
          if (socket.readyState !== WS_OPEN) return;
          const parsed = parseMessage(data, isBinary);
          if (parsed.type === 'ping') sendEvent(socket, { type: 'pong' });
          else if (parsed.type === 'invalid') sendEvent(socket, errorMessage('INVALID_MESSAGE', parsed.message));
        })().catch((error: unknown) => {
          app.log.error({ err: error }, 'WebSocket message could not be processed');
        });
      });
    });
  });

  type Parsed = { type: 'ping' } | { type: 'command'; command: string; id?: string } | { type: 'invalid'; message: string };

  function parseMessage(data: unknown, isBinary: boolean): Parsed {
    if (isBinary) return { type: 'invalid', message: 'Binary messages are not supported.' };
    let raw: unknown;
    try {
      raw = JSON.parse(String(data));
    } catch {
      return { type: 'invalid', message: 'The message is not valid JSON.' };
    }
    const parsed = clientMessage.safeParse(raw);
    return parsed.success ? parsed.data : { type: 'invalid', message: 'Unknown or incomplete message.' };
  }

  async function handleMessage(
    socket: WebSocket,
    serverId: string,
    data: unknown,
    isBinary: boolean,
    principal: Principal | null,
    authMethod: AuthMethod | null,
    sessionId: string | null,
  ): Promise<void> {
    if (!(await isSocketLive(authMethod, sessionId))) {
      closeInvalid(socket);
      return;
    }
    if (socket.readyState !== WS_OPEN) return;
    const parsed = parseMessage(data, isBinary);
    if (parsed.type === 'invalid') {
      sendConsole(socket, errorMessage('INVALID_MESSAGE', parsed.message));
    } else if (parsed.type === 'ping') {
      sendConsole(socket, { type: 'pong' });
    } else {
      try {
        await manager.sendCommand(serverId, parsed.command);
        sendConsole(socket, { type: 'ack', ...(parsed.id === undefined ? {} : { id: parsed.id }) });
        await services.activity.record({ ...actorOf(principal), action: 'console.command', serverId, detail: { command: parsed.command.slice(0, 200) } });
      } catch (error) {
        if (error instanceof AppError) sendConsole(socket, errorMessage(error.code, error.message, parsed.id));
        else sendConsole(socket, errorMessage('INTERNAL_ERROR', 'The command could not be sent.', parsed.id));
      }
    }
  }

  return { closeSession, closeAll };
}
