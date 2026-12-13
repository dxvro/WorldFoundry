import { Skull } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Button, Notice } from '../../components/ui';
import { errorMessage, renderOptionalRef, useI18n } from '../../i18n';
import { logsApi, serversApi } from '../../lib/endpoints';
import { Link, serverPath } from '../../lib/router';
import type { RuntimeStatus } from '../../lib/types';
import { useQuery } from '../../lib/useQuery';
import type { CrashInfo } from '../../live/reducer';

interface CrashPanelProps {
  serverId: string;
  status: RuntimeStatus;
  // when the server was last started: an older crash report belongs to another crash
  startedAt: string | null;
  lastLines: string[];
  restart?: CrashInfo['restart'];
}

export function CrashPanel({ serverId, status, startedAt, lastLines, restart }: CrashPanelProps): ReactNode {
  const { t } = useI18n();
  // an extra: without it the panel simply has no link
  const logs = useQuery((signal) => logsApi.list(serverId, signal), [serverId, startedAt]);
  const since = startedAt === null ? null : Date.parse(startedAt);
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
  return (
    <section aria-label={t.console.crash.label} className="space-y-2 rounded-lg border border-bad/50 bg-bad/10 p-3">
      <h3 className="flex items-center gap-2 text-base text-bad">
        <Skull aria-hidden className="size-4" />
        {status.exitCode === null ? t.console.crash.notStarted : t.console.crash.crashed}
      </h3>
      <p className="num text-dim">
        {status.exitCode === null ? t.console.crash.noExitCode : t.console.crash.exitCode(status.exitCode)} {renderOptionalRef(status.messageRef, t, status.message) ?? ''}
      </p>
      {report === undefined ? null : (
        <p>
          <Link to={`${serverPath(serverId, 'console')}?log=${report.id}`}>{t.console.crash.openReport}</Link>
        </p>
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
      {lastLines.length === 0 ? null : (
        <>
          <p className="label">{t.console.crash.lastLines}</p>
          <pre tabIndex={0} aria-label={t.console.crash.lastLinesLabel} className="console-body max-h-48 overflow-auto whitespace-pre-wrap rounded-md border border-line bg-canvas p-2 text-dim">
            {lastLines.join('\n')}
          </pre>
        </>
      )}
    </section>
  );
}
