import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { describeError, isAbort } from '../lib/api';
import { serversApi, updateApi } from '../lib/endpoints';
import { ReconnectingSocket, websocketUrl } from '../lib/socket';
import type { EventsServerMessage, InstallLogLine, RuntimeStatus, ServerView, SystemUpdateState } from '../lib/types';
import { MAX_INSTALL_LOG_LINES, initialLiveState, liveReducer, needsRefetch, statusOf, type LiveState } from './reducer';

interface LiveContextValue {
  state: LiveState;
  listError: string | null;
  statusFor: (server: ServerView) => RuntimeStatus;
  refresh: () => Promise<void>;
  // Call it before a start or a stop is sent, and the function it returns with the status of the answer. That status is
  // taken over unless the live events told something about the server in the meantime.
  awaitStatus: (serverId: string) => (status: RuntimeStatus) => void;
  setRestartNeeded: (serverId: string, needed: boolean) => void;
  // takes over an answer of the update API (the events deliver later changes)
  setUpdate: (update: SystemUpdateState) => void;
  // reads install.log and merges it with the lines that already arrived as events
  loadInstallLog: (serverId: string) => Promise<{ truncated: boolean }>;
}

const LiveContext = createContext<LiveContextValue | null>(null);

const REFETCH_DELAY_MS = 150;
// collect rapid install.log bursts before applying them to state
export const INSTALL_LOG_BATCH_MS = 100;

function isEventsMessage(value: unknown): value is EventsServerMessage {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}

function serverIdOf(message: EventsServerMessage): string | null {
  return 'serverId' in message ? message.serverId : null;
}

export function LiveProvider({ children }: { children: ReactNode }): ReactNode {
  const { checkSession } = useAuth();
  const [state, dispatch] = useReducer(liveReducer, undefined, initialLiveState);
  const [listError, setListError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const updateAbortRef = useRef<AbortController | null>(null);
  const refetchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const updateEvents = useRef(0);
  // how often the events told the state of a server; '' counts the snapshots, which tell that of all
  const statusEvents = useRef(new Map<string, number>());
  const flushLogsRef = useRef<(serverId: string) => void>(() => undefined);

  const refreshUpdate = useCallback(async (): Promise<void> => {
    updateAbortRef.current?.abort();
    const controller = new AbortController();
    updateAbortRef.current = controller;
    // an event that arrives while the answer is on its way is newer than the answer
    const seen = updateEvents.current;
    try {
      const update = await updateApi.state(controller.signal);
      if (!controller.signal.aborted && seen === updateEvents.current && typeof update?.phase === 'string') dispatch({ type: 'update', update });
    } catch {
      // the banner is optional: without an answer there is simply none
    }
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const servers = await serversApi.list(controller.signal);
      if (!controller.signal.aborted) {
        dispatch({ type: 'servers', servers });
        setListError(null);
      }
    } catch (error) {
      if (!controller.signal.aborted && !isAbort(error)) setListError(describeError(error));
    }
  }, []);

  useEffect(() => {
    const scheduleRefetch = (): void => {
      if (refetchTimer.current !== null) clearTimeout(refetchTimer.current);
      refetchTimer.current = setTimeout(() => void refresh(), REFETCH_DELAY_MS);
    };

    const pendingLogs = new Map<string, InstallLogLine[]>();
    let logTimer: ReturnType<typeof setTimeout> | null = null;
    const clearLogTimer = (): void => {
      if (logTimer !== null) {
        clearTimeout(logTimer);
        logTimer = null;
      }
    };
    const flushServerLogs = (serverId: string): void => {
      const lines = pendingLogs.get(serverId);
      if (lines === undefined || lines.length === 0) return;
      pendingLogs.delete(serverId);
      if (pendingLogs.size === 0) clearLogTimer();
      dispatch({ type: 'install-log', serverId, lines });
    };
    const flushAllLogs = (): void => {
      logTimer = null;
      if (pendingLogs.size === 0) return;
      for (const [serverId, lines] of pendingLogs) {
        if (lines.length > 0) dispatch({ type: 'install-log', serverId, lines });
      }
      pendingLogs.clear();
    };
    const queueInstallLog = (serverId: string, line: InstallLogLine): void => {
      let bucket = pendingLogs.get(serverId);
      if (bucket === undefined) {
        bucket = [];
        pendingLogs.set(serverId, bucket);
      }
      bucket.push(line);
      if (bucket.length > MAX_INSTALL_LOG_LINES * 2) pendingLogs.set(serverId, bucket.slice(-MAX_INSTALL_LOG_LINES));
      if (logTimer === null) logTimer = setTimeout(flushAllLogs, INSTALL_LOG_BATCH_MS);
    };
    flushLogsRef.current = flushServerLogs;

    const socket = new ReconnectingSocket({
      url: () => websocketUrl('/api/events'),
      onState: (connection) => dispatch({ type: 'connection', connection }),
      // events may have been missed while the socket was down, so the list is read again on every open
      onOpen: () => {
        void refresh();
        void refreshUpdate();
      },
      onRejected: () => void checkSession(),
      onMessage: (message) => {
        if (!isEventsMessage(message)) return;
        if (message.type === 'install.log') {
          queueInstallLog(message.serverId, { seq: message.seq, time: message.time, text: message.line });
          return;
        }
        const serverId = serverIdOf(message);
        if (serverId !== null) flushServerLogs(serverId);
        if (message.type === 'update.state') updateEvents.current += 1;
        const told = message.type === 'snapshot' ? '' : message.type === 'server.status' || (message.type === 'server.changed' && message.reason === 'deleted') ? message.serverId : null;
        if (told !== null) statusEvents.current.set(told, (statusEvents.current.get(told) ?? 0) + 1);
        dispatch({ type: 'message', message });
        if (needsRefetch(message)) scheduleRefetch();
      },
    });
    socket.start();
    // not waiting for the socket shows the list sooner; an event before it opens is covered by the load in onOpen
    void refresh();
    void refreshUpdate();
    const retry = (): void => socket.retryNow();
    window.addEventListener('online', retry);
    document.addEventListener('visibilitychange', retry);
    return () => {
      window.removeEventListener('online', retry);
      document.removeEventListener('visibilitychange', retry);
      clearLogTimer();
      pendingLogs.clear();
      flushLogsRef.current = () => undefined;
      if (refetchTimer.current !== null) clearTimeout(refetchTimer.current);
      abortRef.current?.abort();
      updateAbortRef.current?.abort();
      socket.stop();
    };
  }, [refresh, refreshUpdate, checkSession]);

  const awaitStatus = useCallback((serverId: string) => {
    const seen = (): string => `${statusEvents.current.get('') ?? 0}|${statusEvents.current.get(serverId) ?? 0}`;
    const before = seen();
    return (status: RuntimeStatus): void => {
      if (seen() === before) dispatch({ type: 'status-answer', serverId, status });
    };
  }, []);
  const setRestartNeeded = useCallback((serverId: string, needed: boolean) => dispatch({ type: 'restart-needed', serverId, needed }), []);
  const loadInstallLog = useCallback(async (serverId: string): Promise<{ truncated: boolean }> => {
    const view = await serversApi.installLog(serverId, 500);
    flushLogsRef.current(serverId);
    dispatch({ type: 'install-log', serverId, lines: view.lines });
    return { truncated: view.truncated };
  }, []);
  const setUpdate = useCallback((update: SystemUpdateState) => dispatch({ type: 'update', update }), []);
  const statusFor = useCallback((server: ServerView) => statusOf(state, server), [state]);
  const value = useMemo<LiveContextValue>(
    () => ({ state, listError, statusFor, refresh, awaitStatus, setRestartNeeded, setUpdate, loadInstallLog }),
    [state, listError, statusFor, refresh, awaitStatus, setRestartNeeded, setUpdate, loadInstallLog],
  );
  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}

export function useLive(): LiveContextValue {
  const value = useContext(LiveContext);
  if (value === null) throw new Error('useLive must be used inside LiveProvider.');
  return value;
}
