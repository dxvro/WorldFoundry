import { Save } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Button, ErrorNotice, Notice, Section, Toggle } from '../../components/ui';
import { hostedSettings } from '../../games/hosted';
import { useI18n } from '../../i18n';
import { serversApi } from '../../lib/endpoints';
import type { RuntimeStatus, ServerView } from '../../lib/types';
import { useLive } from '../../live/LiveProvider';

const runningStates: ReadonlySet<string> = new Set(['preparing', 'starting', 'online', 'stopping']);

// ARK: Survival Ascended: crossplay across Steam, Microsoft Store/Game Pass PC, Xbox and PlayStation 5 (-ServerPlatform=PC when off)
export function AsaCrossplayTab({ server, status }: { server: ServerView; status: RuntimeStatus }): ReactNode {
  const { t } = useI18n();
  const c = t.hosted.crossplay;
  const { refresh } = useLive();
  const stored = hostedSettings(server)['crossplay'];
  const [crossplay, setCrossplay] = useState<boolean>(typeof stored === 'boolean' ? stored : true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  const stopped = !runningStates.has(status.state);

  const save = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      await serversApi.updateGameSettings(server.id, { crossplay });
      await refresh();
      setSaved(true);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title={c.title} description={c.intro}>
      <div className="space-y-4">
        {stopped ? null : <Notice tone="info">{t.hosted.stopToEdit}</Notice>}
        <Toggle
          checked={crossplay}
          onChange={(value) => {
            setCrossplay(value);
            setSaved(false);
          }}
          label={c.label}
          description={crossplay ? c.on : c.off}
          disabled={!stopped || busy}
        />
        <p className="hint">{c.modsHint}</p>
        {error === null ? null : <ErrorNotice error={error} />}
        {saved ? <Notice tone="success">{t.hosted.saved}</Notice> : null}
        <Button variant="primary" icon={Save} loading={busy} disabled={!stopped} onClick={() => void save()}>
          {t.hosted.save}
        </Button>
      </div>
    </Section>
  );
}
