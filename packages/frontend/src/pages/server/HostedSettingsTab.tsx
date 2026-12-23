import { RuntimeSettingsSection } from '../../components/RuntimeSettings';
import { Eye, EyeOff, Save } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Button, ErrorNotice, Notice, Section, Toggle } from '../../components/ui';
import { HostedFieldInput } from '../../games/HostedField';
import { HOSTED_FIELDS, hostedSettings, visible, type FieldValue, type HostedField, type HostedGame } from '../../games/hosted';
import { useI18n } from '../../i18n';
import { serversApi, systemApi } from '../../lib/endpoints';
import type { RuntimeStatus, ServerView } from '../../lib/types';
import { useQuery } from '../../lib/useQuery';
import { useLive } from '../../live/LiveProvider';
import { DeleteServerSection } from './DeleteServerSection';
import { SettingsPart } from './SettingsPart';
import { GameUpdateSection } from './GameUpdateSection';

const runningStates: ReadonlySet<string> = new Set(['preparing', 'starting', 'online', 'stopping']);

// Settings of the newer games: the game settings of the create wizard (changeable while stopped), the admin password
// where the game has one, autostart, and deleting the server
export function HostedSettingsTab({ server, status, game }: { server: ServerView; status: RuntimeStatus; game: HostedGame }): ReactNode {
  const { t } = useI18n();
  const { refresh } = useLive();
  const current = hostedSettings(server);
  const fields = HOSTED_FIELDS[game].filter((field) => field.edit);
  const [values, setValues] = useState<Record<string, FieldValue>>(() => Object.fromEntries(fields.map((field) => [field.key, (current[field.key] as FieldValue | undefined) ?? field.default])));
  const [reveal, setReveal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<'start' | 'install' | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [autoStart, setAutoStart] = useState(server.autoStart);
  const system = useQuery((signal) => systemApi.system(false, signal), [], fields.some((field) => field.windowsOnly));
  // why a field for Windows hosts cannot be changed
  const windowsNote = system.data === undefined ? (system.error === null ? t.hosted.windowsOnly.loading : t.hosted.windowsOnly.failed) : system.data.platform === 'win32' ? '' : t.hosted.windowsOnly.unavailable;
  const noteOf = (field: HostedField): string => (field.windowsOnly ? windowsNote : '');
  const shown = (field: HostedField): FieldValue => (field.windowsOnly && system.data !== undefined && system.data.platform !== 'win32' ? field.default : (values[field.key] ?? field.default));
  const stopped = !runningStates.has(status.state);
  const admin = typeof current['adminPassword'] === 'string' ? current['adminPassword'] : null;

  const save = async (): Promise<void> => {
    setBusy(true);
    setSaved(null);
    setError(null);
    try {
      const changed = Object.fromEntries(fields.filter((field) => noteOf(field) === '' && values[field.key] !== (current[field.key] ?? field.default)).map((field) => [field.key, values[field.key]]));
      const after = Object.keys(changed).length > 0 ? await serversApi.updateGameSettings(server.id, changed) : server;
      if (autoStart !== server.autoStart) await serversApi.update(server.id, { autoStart });
      await refresh();
      // also after an installation that failed: the other program is not there either
      setSaved('program' in changed && after.installState === 'pending' ? 'install' : 'start');
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <Section title={t.hosted.settingsTitle} description={t.hosted.settingsIntro}>
        <div className="space-y-5">
          {stopped ? null : <Notice tone="info">{t.hosted.stopToEdit}</Notice>}
          {fields
            .filter((field) => visible(field, values))
            .map((field) => (
              <HostedFieldInput key={field.key} game={game} field={field} value={shown(field)} disabled={!stopped || noteOf(field) !== ''} note={noteOf(field)} onChange={(value) => setValues((before) => ({ ...before, [field.key]: value }))} />
            ))}
          {admin === null ? null : (
            <div className="space-y-1">
              <p className="label">{t.hosted.adminPassword}</p>
              <span className="inline-flex items-center gap-2">
                <code className="num">{reveal ? admin : '••••••••••••'}</code>
                <Button size="sm" variant="ghost" icon={reveal ? EyeOff : Eye} onClick={() => setReveal((value) => !value)}>
                  {reveal ? t.hosted.hide : t.hosted.show}
                </Button>
              </span>
              <p className="hint">{t.hosted.adminPasswordHint}</p>
            </div>
          )}
          <Toggle checked={autoStart} onChange={setAutoStart} label={t.ark.settings.autostart} description={t.ark.settings.autostartHint} />
          {error === null ? null : <ErrorNotice error={error} />}
          {saved === null ? null : <Notice tone="success">{saved === 'install' ? t.hosted.savedInstall : t.hosted.saved}</Notice>}
          <Button variant="primary" icon={Save} loading={busy} disabled={!stopped} onClick={() => void save()}>
            {t.hosted.save}
          </Button>
        </div>
      </Section>
      <SettingsPart names={['version']}>
        <GameUpdateSection server={server} status={status} />
      </SettingsPart>
      <SettingsPart names={['limits']}>
        <RuntimeSettingsSection server={server} />
      </SettingsPart>
      <DeleteServerSection server={server} status={status} />
    </div>
  );
}
