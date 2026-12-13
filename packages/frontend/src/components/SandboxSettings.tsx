import { useState, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { systemApi } from '../lib/endpoints';
import type { SandboxStatus } from '../lib/types';
import { useQuery } from '../lib/useQuery';
import { Button, ErrorNotice, LoadingBlock, Notice, Section, Toggle } from './ui';

// The general switch; a server can have its own setting (RuntimeSettings)
export function SandboxSection(): ReactNode {
  const { t } = useI18n();
  const s = t.common.sandbox;
  const system = useQuery((signal) => systemApi.system(false, signal), []);
  const [saved, setSaved] = useState<SandboxStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const status = saved ?? system.data?.sandbox;

  const change = async (enabled: boolean): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      setSaved(await systemApi.setSandbox(enabled));
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title={s.title} description={s.description}>
      {status === undefined ? (
        system.error === null ? (
          <LoadingBlock label={s.title} />
        ) : (
          <ErrorNotice error={system.error} action={<Button size="sm" onClick={system.reload}>{t.common.retry}</Button>} />
        )
      ) : (
        <div className="space-y-4">
          {status.available || status.reason === null ? null : (
            <Notice tone={status.enabled ? 'warn' : 'info'} title={s.unavailable.title}>
              {s.unavailable[status.reason]} {status.enabled ? s.unavailable.on : null}
            </Notice>
          )}
          <Toggle checked={status.enabled} disabled={busy || (!status.available && !status.enabled)} onChange={(value) => void change(value)} label={s.toggle} description={s.toggleHint} />
          <p className="hint">{s.network}</p>
          {status.available && !status.signals ? <p className="hint">{s.noSignals}</p> : null}
          {error === null ? null : <ErrorNotice error={error} title={t.common.saveFailed} />}
          {saved === null || error !== null ? null : <Notice tone="success">{s.saved}</Notice>}
        </div>
      )}
    </Section>
  );
}
