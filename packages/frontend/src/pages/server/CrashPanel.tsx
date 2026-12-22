import { ChevronRight, Skull } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useAuth } from '../../auth/AuthProvider';
import { Button, Notice } from '../../components/ui';
import { errorMessage, renderOptionalRef, useI18n } from '../../i18n';
import { headlineOf, knownCauses, solutionOf, whyOf } from '../../lib/diagnosis';
import { logsApi, serversApi } from '../../lib/endpoints';
import { Link, serverPath, useRouter } from '../../lib/router';
import type { RuntimeStatus, ServerView } from '../../lib/types';
import { useQuery } from '../../lib/useQuery';
import type { CrashInfo } from '../../live/reducer';

interface CrashPanelProps {
  server: ServerView;
  status: RuntimeStatus;
  lastLines: string[];
  restart?: CrashInfo['restart'];
}

// What is wrong with a server that crashed or could not be started: the cause in plain words, the way to the solution,
// and folded below what the process and the console said
export function CrashPanel({ server, status, lastLines, restart }: CrashPanelProps): ReactNode {
  const { t } = useI18n();
  const d = t.diagnosis;
  const auth = useAuth();
  const { route } = useRouter();
  const serverId = server.id;
  const { diagnosis } = status;
  // the start of the run that crashed: an older crash report belongs to another crash
  const since = diagnosis == null ? status.startedAt : diagnosis.startedAt;
  // an extra: without it the panel simply has no link
  const logs = useQuery((signal) => logsApi.list(serverId, signal), [serverId, since]);
  const report = since === null ? undefined : logs.data?.find((file) => file.kind === 'crash' && file.modifiedAt >= since);
  const [cancelled, setCancelled] = useState(false);
  const [cancelError, setCancelError] = useState<unknown>(null);
  // a new restart announcement (the next attempt) shows the cancel button again
  useEffect(() => setCancelled(false), [restart?.attempt]);
  const cancel = async (): Promise<void> => {
    setCancelError(null);
    try {
      await serversApi.stop(serverId);
      setCancelled(true);
    } catch (error) {
      setCancelError(error);
    }
  };
  const causes = knownCauses(status, t);
  const [first, ...others] = causes;
  const solutions = causes.map((cause) => solutionOf(cause.action, cause, server, auth, t));
  const [solution] = solutions;
  const exitCode = diagnosis == null ? status.exitCode : diagnosis.exitCode;
  const signal = diagnosis?.signal ?? null;
  const notStarted = exitCode === null && signal === null;
  const message = renderOptionalRef(status.messageRef, t, status.message);
  // a start that WorldFoundry refused has a message that says why
  const messageIsReason = first === undefined && notStarted && message !== undefined;
  const link = (to: string, label: string, main = false): ReactNode => (
    <Link to={to} className={`btn btn-sm no-underline${main ? ' btn-primary' : ''}`}>
      {label}
      <ChevronRight aria-hidden className="size-4" />
    </Link>
  );
  return (
    <section aria-label={t.console.crash.label} className="space-y-3 rounded-2xl tint-bad p-4">
      <div className="space-y-1">
        <p className="flex items-center gap-2 text-sm text-bad">
          <Skull aria-hidden className="size-4 shrink-0" />
          {notStarted ? t.console.crash.notStarted : t.console.crash.crashed}
        </p>
        <h3 className="text-base break-words">{first === undefined ? d.notRecognised : headlineOf(first, t)}</h3>
        <p className="break-words text-dim">{first !== undefined ? whyOf(first, server, t) : messageIsReason ? message : d.notRecognisedWhy}</p>
        {solution === 'forbidden' ? <p className="text-dim">{d.ownerOnly}</p> : null}
      </div>
      <div className="flex flex-wrap gap-2">
        {solution == null || solution === 'forbidden' ? null : link(solution.to, solution.label, true)}
        {report === undefined ? null : link(`${serverPath(serverId, 'console')}?log=${report.id}`, d.actions.report)}
        {route.name === 'server' && route.tab === 'console' ? null : link(serverPath(serverId, 'console'), d.actions.console)}
      </div>
      {others.length === 0 ? null : (
        <div className="space-y-1">
          <p className="text-sm text-dim">{d.alternatives}</p>
          <ul className="m-0 list-none space-y-2 p-0">
            {others.map((cause, index) => {
              const other = solutions[index + 1];
              return (
                <li key={`${cause.code}-${index}`} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="min-w-0 break-words">{headlineOf(cause, t)}</span>
                  {other == null || other === 'forbidden' || (typeof solution === 'object' && other.to === solution?.to) ? null : <Link to={other.to}>{other.label}</Link>}
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {restart === undefined || cancelled ? null : restart.attempt === null ? (
        <p>{t.console.crash.gaveUp(restart.max)}</p>
      ) : (
        <p className="flex flex-wrap items-center gap-3">
          <span>{t.console.crash.restarting(restart.delaySeconds ?? 0, restart.attempt, restart.max)}</span>
          <Button size="sm" onClick={() => void cancel()}>
            {t.console.crash.cancelRestart}
          </Button>
        </p>
      )}
      {cancelError === null ? null : <Notice tone="error">{errorMessage(cancelError, t)}</Notice>}
      <details>
        <summary className="cursor-pointer text-sm text-dim">{d.technical}</summary>
        <div className="mt-2 space-y-2">
          <p className="num text-dim">
            {signal !== null ? d.signal(signal) : exitCode === null ? t.console.crash.noExitCode : t.console.crash.exitCode(exitCode)} {messageIsReason ? '' : (message ?? '')}
          </p>
          {lastLines.length === 0 ? null : (
            <>
              <p className="label">{t.console.crash.lastLines}</p>
              <pre tabIndex={0} aria-label={t.console.crash.lastLinesLabel} className="console-body max-h-48 overflow-auto whitespace-pre-wrap rounded-md border border-line log-ground p-2">
                {lastLines.join('\n')}
              </pre>
            </>
          )}
        </div>
      </details>
    </section>
  );
}
