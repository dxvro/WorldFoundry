import { useState, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { backupCheckApi } from '../lib/endpoints';
import { useQuery } from '../lib/useQuery';
import { Button, ErrorNotice, LoadingBlock, Notice, Section, Toggle } from './ui';

// Whether scheduled backups are tried out after they were made, for all servers
export function BackupCheckSection(): ReactNode {
  const { t } = useI18n();
  const c = t.backups.check;
  const query = useQuery((signal) => backupCheckApi.get(signal), []);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const change = async (automatic: boolean): Promise<void> => {
    setBusy(true);
    setSaved(false);
    setError(null);
    try {
      query.setData(await backupCheckApi.set({ automatic }));
      setSaved(true);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title={c.title} description={c.description}>
      {query.data === undefined ? (
        query.error === null ? (
          <LoadingBlock label={c.title} />
        ) : (
          <ErrorNotice error={query.error} action={<Button size="sm" onClick={query.reload}>{t.common.retry}</Button>} />
        )
      ) : (
        <div className="space-y-4">
          <Toggle checked={query.data.automatic} disabled={busy} onChange={(value) => void change(value)} label={c.toggle} description={c.toggleHint} />
          <p className="hint">{c.brokenHint}</p>
          {error === null ? null : <ErrorNotice error={error} title={t.common.saveFailed} />}
          {saved ? <Notice tone="success">{c.saved}</Notice> : null}
        </div>
      )}
    </Section>
  );
}
