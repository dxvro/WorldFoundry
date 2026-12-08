import { useEffect, useState, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { serversApi } from '../lib/endpoints';
import type { ServerView } from '../lib/types';
import { ErrorNotice, Toggle } from './ui';

// Saved at once, apart from the save button of the settings around it: it only matters after the next crash.
export function RestartOnCrashToggle({ server }: { server: ServerView }): ReactNode {
  const { t } = useI18n();
  const [checked, setChecked] = useState(server.restartOnCrash);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => setChecked(server.restartOnCrash), [server.restartOnCrash]);

  const change = async (value: boolean): Promise<void> => {
    setChecked(value);
    setBusy(true);
    setError(null);
    try {
      await serversApi.update(server.id, { restartOnCrash: value });
    } catch (cause) {
      setChecked(!value);
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2">
      <Toggle checked={checked} disabled={busy} onChange={(value) => void change(value)} label={t.common.restartOnCrash} description={t.common.restartOnCrashHint} />
      {error === null ? null : <ErrorNotice error={error} title={t.common.saveFailed} />}
    </div>
  );
}
