import { CloudDownload } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { renderOptionalRef, useI18n } from '../i18n';
import { backupTargetApi } from '../lib/endpoints';
import { formatBytes, formatDateTime } from '../lib/format';
import type { RemoteArchive, RemoteFetchJob, RemoteServerCopies, ServerView } from '../lib/types';
import { useQuery } from '../lib/useQuery';
import { useLive } from '../live/LiveProvider';
import { Dialog } from './Dialog';
import { Button, ErrorNotice, Field, LoadingBlock } from './ui';

const POLL_MS = 1500;

function JobLine({ job }: { job: RemoteFetchJob }): ReactNode {
  const { t } = useI18n();
  const c = t.backups.copies;
  if (job.status === 'failed') return <p className="text-sm text-warn">{c.failed(renderOptionalRef(job.errorRef, t, job.error) ?? t.common.unknownError)}</p>;
  if (job.status === 'done') return <p className="hint break-all">{job.localFile === null ? c.done : c.databaseDone(job.localFile)}</p>;
  return <p className="hint num">{job.phase === 'check' ? c.checking : c.running(job.doneBytes === null ? null : formatBytes(job.doneBytes), formatBytes(job.sizeBytes))}</p>;
}

// One server of the target. The copies of a deleted server go into another server of the same game.
function ServerCopies({ copies, jobs, heading, start }: { copies: RemoteServerCopies; jobs: readonly RemoteFetchJob[]; heading: boolean; start: (archive: RemoteArchive, target: string | undefined) => void }): ReactNode {
  const { t } = useI18n();
  const c = t.backups.copies;
  const { state } = useLive();
  const [target, setTarget] = useState('');
  const targets = (state.servers ?? []).filter((server) => copies.game === null || server.game === copies.game);
  const into = copies.exists ? copies.id : target;
  const busy = jobs.some((job) => job.status === 'running' && job.serverId === into);
  return (
    <section className="space-y-2">
      {heading ? (
        <h3 className="text-sm font-medium">
          {copies.name ?? c.unknown(copies.id)} {copies.exists ? null : <span className="chip">{c.deleted}</span>}
        </h3>
      ) : null}
      {copies.exists ? null : targets.length === 0 ? (
        <p className="hint">{c.noTarget}</p>
      ) : (
        <Field label={c.into} hint={c.otherServer}>
          {(props) => (
            <select {...props} className="input" value={target} onChange={(event) => setTarget(event.target.value)}>
              <option value="">{c.choose}</option>
              {targets.map((server) => (
                <option key={server.id} value={server.id}>
                  {server.name}
                </option>
              ))}
            </select>
          )}
        </Field>
      )}
      <ul className="divide-y divide-line rounded-lg border border-line">
        {copies.archives.map((archive) => {
          const when = formatDateTime(archive.createdAt);
          const job = jobs.findLast((entry) => entry.folder === copies.id && entry.name === archive.name);
          return (
            <li key={archive.name} className="space-y-1 p-3">
              <div className="flex flex-wrap items-center gap-3">
                <span className="num min-w-40 flex-1 text-sm">
                  {when} <span className="hint">{[archive.kind === null ? null : t.backups.kind[archive.kind], formatBytes(archive.sizeBytes)].filter(Boolean).join(' · ')}</span>
                </span>
                {archive.local ? (
                  <span className="chip chip-ok">{c.local}</span>
                ) : (
                  <Button size="sm" icon={CloudDownload} aria-label={c.fetchLabel(when)} loading={job?.status === 'running'} disabled={into === '' || busy} onClick={() => start(archive, copies.exists ? undefined : target)}>
                    {c.fetch}
                  </Button>
                )}
              </div>
              {job === undefined ? null : <JobLine job={job} />}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Copies({ server, onFetched }: { server?: ServerView | undefined; onFetched?: (() => void) | undefined }): ReactNode {
  const { t } = useI18n();
  const c = t.backups.copies;
  const copies = useQuery((signal) => backupTargetApi.copies(server?.id, signal), [server?.id]);
  const [jobs, setJobs] = useState<RemoteFetchJob[]>([]);
  const [error, setError] = useState<unknown>(null);
  const running = jobs.some((job) => job.status === 'running');

  // jobs that were started before the dialog was opened are shown as well
  useEffect(() => {
    backupTargetApi.fetchJobs().then(setJobs, () => undefined);
  }, []);
  const ended = useRef({ reload: copies.reload, onFetched });
  ended.current = { reload: copies.reload, onFetched };
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      backupTargetApi.fetchJobs().then(
        (next) => {
          setJobs(next);
          if (next.some((job) => job.status === 'running')) return;
          ended.current.reload();
          ended.current.onFetched?.();
        },
        () => undefined,
      );
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [running]);

  const begin = async (request: Promise<RemoteFetchJob>): Promise<void> => {
    setError(null);
    try {
      const job = await request;
      setJobs((before) => [...before, job]);
    } catch (cause) {
      setError(cause);
    }
  };

  const data = copies.data;
  if (data === undefined) {
    return copies.error === null ? (
      <LoadingBlock label={c.loading} />
    ) : (
      <ErrorNotice error={copies.error} action={<Button size="sm" onClick={copies.reload}>{t.common.retry}</Button>} />
    );
  }
  // for one server only what is missing here, and what was just brought back
  const shown =
    server === undefined
      ? data.servers
      : data.servers.map((entry) => ({ ...entry, archives: entry.archives.filter((archive) => !archive.local || jobs.some((job) => job.name === archive.name)) })).filter((entry) => entry.archives.length > 0);
  return (
    <>
      <p className="hint">{server === undefined ? c.introAll : c.introServer}</p>
      {error === null ? null : <ErrorNotice error={error} />}
      {shown.length === 0 && (server !== undefined || data.databases.length === 0) ? <p className="text-dim">{server === undefined ? c.emptyAll : c.emptyServer}</p> : null}
      {shown.map((entry) => (
        <ServerCopies key={entry.id} copies={entry} jobs={jobs} heading={server === undefined} start={(archive, target) => void begin(backupTargetApi.fetchCopy(entry.id, archive.name, target))} />
      ))}
      {server !== undefined || data.databases.length === 0 ? null : (
        <section className="space-y-2">
          <h3 className="text-sm font-medium">{c.databases}</h3>
          <p className="hint">{c.databaseHint}</p>
          <ul className="divide-y divide-line rounded-lg border border-line">
            {data.databases.map((copy) => {
              const when = formatDateTime(copy.createdAt);
              const job = jobs.findLast((entry) => entry.serverId === null && entry.name === copy.name);
              return (
                <li key={copy.name} className="space-y-1 p-3">
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="num min-w-40 flex-1 text-sm">
                      {when} <span className="hint">{formatBytes(copy.sizeBytes)}</span>
                    </span>
                    {copy.localFile === null ? (
                      <Button size="sm" icon={CloudDownload} aria-label={c.fetchLabel(when)} loading={job?.status === 'running'} disabled={jobs.some((entry) => entry.status === 'running' && entry.serverId === null)} onClick={() => void begin(backupTargetApi.fetchDatabase(copy.name))}>
                        {c.fetch}
                      </Button>
                    ) : (
                      <span className="chip chip-ok">{c.local}</span>
                    )}
                  </div>
                  {job === undefined ? null : <JobLine job={job} />}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </>
  );
}

// The copies on the backup target: those of one server that are missing here, or everything (System)
export function RemoteCopiesDialog({ open, onClose, server, onFetched }: { open: boolean; onClose: () => void; server?: ServerView; onFetched?: () => void }): ReactNode {
  const { t } = useI18n();
  return (
    <Dialog open={open} title={t.backups.copies.title} onClose={onClose}>
      <Copies server={server} onFetched={onFetched} />
    </Dialog>
  );
}
