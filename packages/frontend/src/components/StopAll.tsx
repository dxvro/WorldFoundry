import { Square } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { errorMessage, useI18n } from '../i18n';
import { ApiError } from '../lib/api';
import { serversApi } from '../lib/endpoints';
import type { RuntimeStatus, ServerState, ServerView } from '../lib/types';
import { useLive } from '../live/LiveProvider';
import { Dialog } from './Dialog';
import { Button, Notice } from './ui';

// A stop waits until the game has saved; a few at a time keep the disk responsive
const PARALLEL = 3;

const canStop = (state: ServerState): boolean => state === 'online' || state === 'starting' || state === 'preparing';
const playersOf = (status: RuntimeStatus): number => (status.players.length > 0 ? status.players.length : (status.playerCount ?? 0));

interface Progress {
  done: number;
  total: number;
}

// "Stop all running": every running server this account sees, whatever the filters of the page show
export function StopAll({ servers, filtered }: { servers: readonly ServerView[]; filtered: boolean }): ReactNode {
  const { t } = useI18n();
  const s = t.overview.stopAll;
  const { statusFor, awaitStatus } = useLive();
  const latest = useRef(statusFor);
  latest.current = statusFor;
  const [open, setOpen] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [failed, setFailed] = useState<{ id: string; name: string; error: unknown }[]>([]);
  const running = servers.filter((server) => canStop(statusFor(server).state));

  const stop = async (): Promise<void> => {
    const queue = [...running];
    const total = queue.length;
    setFailed([]);
    setProgress({ done: 0, total });
    const work = async (): Promise<void> => {
      for (let server = queue.shift(); server !== undefined; server = queue.shift()) {
        const current = server;
        // stopped by someone else, or crashed, while it waited for its turn
        if (canStop(latest.current(current).state)) {
          try {
            const settle = awaitStatus(current.id);
            settle((await serversApi.stop(current.id)).status);
          } catch (error) {
            if (!(error instanceof ApiError && error.code === 'SERVER_NOT_RUNNING')) setFailed((before) => [...before, { id: current.id, name: current.name, error }]);
          }
        }
        setProgress((before) => (before === null ? null : { ...before, done: before.done + 1 }));
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, work));
    setProgress(null);
    setOpen(false);
  };

  return (
    <>
      {running.length === 0 && progress === null ? null : (
        <Button icon={Square} loading={progress !== null} onClick={() => setOpen(true)}>
          {progress === null ? s.button : s.progress(progress.done, progress.total)}
        </Button>
      )}
      {failed.length === 0 ? null : (
        <Notice tone="error" title={s.failed} className="basis-full" action={<Button size="sm" onClick={() => setFailed([])}>{t.common.close}</Button>}>
          <ul>
            {failed.map((entry) => (
              <li key={entry.id}>
                <strong>{entry.name}</strong>: {errorMessage(entry.error, t)}
              </li>
            ))}
          </ul>
        </Notice>
      )}
      <Dialog
        open={open}
        title={progress === null ? s.title(running.length) : s.progress(progress.done, progress.total)}
        onClose={() => setOpen(false)}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>{progress === null ? t.common.cancel : t.common.close}</Button>
            <Button variant="danger-solid" loading={progress !== null} disabled={running.length === 0} onClick={() => void stop()}>
              {progress === null ? s.confirm : s.progress(progress.done, progress.total)}
            </Button>
          </>
        }
      >
        <p>{s.text}</p>
        {filtered ? <Notice tone="warn">{s.filtered}</Notice> : null}
        <ul aria-label={s.list} className="max-h-60 space-y-1 overflow-y-auto">
          {running.map((server) => {
            const players = playersOf(statusFor(server));
            return (
              <li key={server.id} className="flex justify-between gap-3">
                <span className="min-w-0 truncate font-semibold">{server.name}</span>
                <span className={players > 0 ? 'num shrink-0 text-warn' : 'num shrink-0 text-faint'}>{players > 0 ? t.overview.playersOnline(players) : s.nobody}</span>
              </li>
            );
          })}
        </ul>
      </Dialog>
    </>
  );
}
