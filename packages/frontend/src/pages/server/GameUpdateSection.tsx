import { ArrowUpCircle, Search } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Button, ErrorNotice, Notice, Section, Toggle } from '../../components/ui';
import { hasMods } from '../../games/ui';
import { renderOptionalRef, useI18n } from '../../i18n';
import { serversApi } from '../../lib/endpoints';
import { formatDateTime } from '../../lib/format';
import type { ProgramUpdateInfo, RuntimeStatus, ServerView } from '../../lib/types';
import { useQuery } from '../../lib/useQuery';
import { useLive } from '../../live/LiveProvider';

// Update in place for the games from Steam and for Terraria. The progress is shown by the install panel of the page.
export function GameUpdateSection({ server, status }: { server: ServerView; status: RuntimeStatus }): ReactNode {
  const { t } = useI18n();
  const u = t.hosted.update;
  const { refresh } = useLive();
  const info = useQuery((signal) => serversApi.programUpdate(server.id, false, signal), [server.id, server.installState]);
  const [checked, setChecked] = useState<ProgramUpdateInfo | null>(null);
  // the answer belongs to the program as it was: after an update, also one started elsewhere, it is asked again
  useEffect(() => setChecked(null), [server.id, server.installState]);
  const [backup, setBackup] = useState(true);
  const [busy, setBusy] = useState<'check' | 'update' | null>(null);
  const [error, setError] = useState<unknown>(null);
  const stopped = status.state === 'offline' || status.state === 'crashed';
  const installed = server.installState === 'installed';
  const data = info.data;

  const run = async (kind: 'check' | 'update'): Promise<void> => {
    setBusy(kind);
    setError(null);
    try {
      if (kind === 'check') setChecked(await serversApi.programUpdate(server.id, true));
      else {
        await serversApi.updateProgram(server.id, backup);
        setChecked(null);
        await refresh();
      }
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(null);
    }
  };

  const version = data?.version == null ? u.unknown : server.game === 'terraria' ? data.version : u.steamBuild(data.version);
  return (
    <Section title={u.title} description={u.intro}>
      <div className="space-y-4">
        {info.error === null ? null : <ErrorNotice error={info.error} />}
        {data === undefined ? null : (
          <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[12rem_1fr]">
            <dt className="text-faint">{u.installed}</dt>
            <dd className="num">{version}</dd>
            {data.updatedAt === null ? null : (
              <>
                <dt className="text-faint">{u.updatedAt}</dt>
                <dd className="num">{formatDateTime(data.updatedAt)}</dd>
              </>
            )}
          </dl>
        )}
        {data === undefined ? null : data.canCheck ? (
          <div className="flex flex-wrap items-center gap-3">
            <Button size="sm" icon={Search} loading={busy === 'check'} disabled={busy !== null || !installed} onClick={() => void run('check')}>
              {u.check}
            </Button>
            <span role="status" className="text-sm">
              {checked?.latest == null ? '' : checked.latest === checked.version ? u.current : u.newer(checked.latest)}
            </span>
          </div>
        ) : (
          <p className="hint">{u.noCheck}</p>
        )}
        {hasMods(server.game) ? <p className="hint">{u.modsHint}</p> : null}
        {installed && server.installError !== null ? (
          <Notice tone="error" title={u.failedTitle}>
            <p className="whitespace-pre-wrap">{renderOptionalRef(server.installErrorRef, t, server.installError)}</p>
            <p>{u.failedText}</p>
          </Notice>
        ) : null}
        <Toggle checked={backup} onChange={setBackup} label={u.backup} description={u.backupHint} />
        {server.installState === 'installing' ? <Notice tone="info">{u.running}</Notice> : stopped ? null : <Notice tone="info">{u.stopFirst}</Notice>}
        {error === null ? null : <ErrorNotice error={error} />}
        <Button variant="primary" icon={ArrowUpCircle} loading={busy === 'update'} disabled={!installed || !stopped || busy !== null} onClick={() => void run('update')}>
          {u.start}
        </Button>
      </div>
    </Section>
  );
}
