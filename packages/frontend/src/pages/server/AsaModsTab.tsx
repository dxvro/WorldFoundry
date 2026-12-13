import { Plus, Trash2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Button, ErrorNotice, Field, Notice, Section } from '../../components/ui';
import { hostedSettings } from '../../games/hosted';
import { useI18n } from '../../i18n';
import { serversApi } from '../../lib/endpoints';
import type { RuntimeStatus, ServerView } from '../../lib/types';
import { useLive } from '../../live/LiveProvider';

const runningStates: ReadonlySet<string> = new Set(['preparing', 'starting', 'online', 'stopping']);

// ARK: Survival Ascended: the CurseForge project ids the server downloads itself
export function AsaModsTab({ server, status }: { server: ServerView; status: RuntimeStatus }): ReactNode {
  const { t } = useI18n();
  const m = t.hosted.modIds;
  const { refresh } = useLive();
  const stored = hostedSettings(server)['mods'];
  const [mods, setMods] = useState<string[]>(Array.isArray(stored) ? stored.filter((id): id is string => typeof id === 'string') : []);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  const stopped = !runningStates.has(status.state);
  const valid = /^\d{1,12}$/.test(input.trim());

  const store = async (next: string[]): Promise<void> => {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      await serversApi.updateGameSettings(server.id, { mods: next });
      setMods(next);
      await refresh();
      setSaved(true);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title={m.title} description={m.intro}>
      <div className="space-y-4">
        {stopped ? null : <Notice tone="info">{t.hosted.stopToEdit}</Notice>}
        {mods.length === 0 ? (
          <p className="text-dim">{m.empty}</p>
        ) : (
          <ul className="divide-y divide-line" aria-label={m.title}>
            {mods.map((id) => (
              <li key={id} className="flex items-center justify-between gap-3 py-2">
                <a className="num" href={`https://www.curseforge.com/ark-survival-ascended/search?search=${id}`} target="_blank" rel="noopener noreferrer">
                  {id}
                </a>
                <Button size="sm" variant="danger" icon={Trash2} aria-label={m.remove(id)} disabled={!stopped || busy} onClick={() => void store(mods.filter((entry) => entry !== id))} />
              </li>
            ))}
          </ul>
        )}
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid && !mods.includes(input.trim())) void store([...mods, input.trim()]).then(() => setInput(''));
          }}
        >
          <Field label={m.label} className="min-w-48 flex-1" {...(input === '' || valid ? {} : { error: m.invalid })}>
            {(props) => <input {...props} className="input num" inputMode="numeric" value={input} disabled={!stopped} onChange={(event) => setInput(event.target.value)} />}
          </Field>
          <Button type="submit" icon={Plus} loading={busy} disabled={!stopped || !valid}>
            {m.add}
          </Button>
        </form>
        {error === null ? null : <ErrorNotice error={error} />}
        {saved ? <Notice tone="success">{t.hosted.saved}</Notice> : null}
      </div>
    </Section>
  );
}
