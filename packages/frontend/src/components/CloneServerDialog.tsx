import { Copy } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { renderOptionalRef, useI18n } from '../i18n';
import { serversApi } from '../lib/endpoints';
import { formatBytes } from '../lib/format';
import { Link, serverPath } from '../lib/router';
import type { CloneJob, ServerView } from '../lib/types';
import { useQuery } from '../lib/useQuery';
import { useLive } from '../live/LiveProvider';
import { Dialog } from './Dialog';
import { Button, ErrorNotice, Field, Notice, ProgressBar } from './ui';

const POLL_MS = 1500;

interface CloneServerDialogProps {
  server: Pick<ServerView, 'id' | 'name' | 'game'>;
  offline: boolean;
  onClose: () => void;
}

// Rendered only while it is open, so every opening starts with a fresh look at the server
export function CloneServerDialog({ server, offline, onClose }: CloneServerDialogProps): ReactNode {
  const { t } = useI18n();
  const c = t.overview.clone;
  const { refresh } = useLive();
  const [name, setName] = useState(() => c.defaultName(server.name));
  const [world, setWorld] = useState(true);
  const [job, setJob] = useState<CloneJob | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const preview = useQuery((signal) => serversApi.clonePreview(server.id, signal), [server.id]);

  // a copy that was started earlier (this window was closed, another tab) is shown until it ends, and why it failed
  useEffect(() => {
    const controller = new AbortController();
    serversApi.cloneJob(server.id, controller.signal).then(
      (found) => {
        if (found !== null && found.status !== 'done') setJob((current) => current ?? found);
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [server.id]);

  useEffect(() => {
    if (job?.status !== 'running') return;
    const timer = setInterval(() => {
      serversApi.cloneJob(server.id).then(
        (next) => {
          if (next === null) return;
          setJob(next);
          if (next.status !== 'running') void refresh();
        },
        () => undefined,
      );
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [job?.status, server.id, refresh]);

  const start = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      setJob(await serversApi.clone(server.id, { name: name.trim(), world }));
      void refresh();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  const size = preview.data === undefined ? null : preview.data.totalBytes - (world ? 0 : preview.data.worldBytes);
  const free = preview.data?.freeBytes ?? null;
  const form = job === null || job.status === 'failed';

  return (
    <Dialog
      open
      title={c.title(server.name)}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{form ? t.common.cancel : t.common.close}</Button>
          {form ? (
            <Button variant="primary" icon={Copy} loading={busy} disabled={!offline || name.trim() === ''} onClick={() => void start()}>
              {c.start}
            </Button>
          ) : null}
        </>
      }
    >
      {form ? (
        <>
          <p>{c.intro}</p>
          {offline ? null : <Notice tone="warn">{c.stopFirst}</Notice>}
          <Field label={c.name}>{(props) => <input {...props} className="input w-full" maxLength={60} value={name} onChange={(event) => setName(event.target.value)} />}</Field>
          <label className="flex cursor-pointer items-start gap-3">
            <input type="checkbox" checked={world} onChange={(event) => setWorld(event.target.checked)} className="mt-1 size-5 shrink-0 accent-[var(--color-accent)]" />
            <span>
              {c.world}
              <span className="hint block">{server.game === 'satisfactory' ? c.worldHintSatisfactory : c.worldHint}</span>
            </span>
          </label>
          <p className="hint">
            {size !== null ? (free === null ? c.size(formatBytes(size)) : c.sizeFree(formatBytes(size), formatBytes(free))) : preview.loading ? c.sizeLoading : null} {c.off}
          </p>
        </>
      ) : job.status === 'running' ? (
        <div className="space-y-2" aria-live="polite">
          <p>{c.copying(job.cloneName)}</p>
          <ProgressBar label={c.progress} percent={job.totalBytes === 0 ? null : Math.min(100, (job.copiedBytes / job.totalBytes) * 100)} />
          {job.totalBytes === 0 ? null : <p className="num hint">{c.copied(formatBytes(job.copiedBytes), formatBytes(job.totalBytes))}</p>}
          <p className="hint">{c.background}</p>
        </div>
      ) : (
        <Notice tone="success" title={c.done(job.cloneName)}>
          {job.warnings.map((warning, index) => (
            <p key={warning}>{renderOptionalRef(job.warningRefs[index] ?? null, t, warning)}</p>
          ))}
          <Link to={serverPath(job.cloneId)} className="link-btn font-medium" onClick={onClose}>
            {c.open}
          </Link>
        </Notice>
      )}
      {job?.status === 'failed' ? (
        <Notice tone="error" title={c.failed}>
          {renderOptionalRef(job.errorRef, t, job.error)}
        </Notice>
      ) : null}
      {error === null ? null : <ErrorNotice error={error} />}
    </Dialog>
  );
}
