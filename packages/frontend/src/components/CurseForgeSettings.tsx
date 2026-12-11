import { Eye, EyeOff, KeyRound, Trash2 } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { curseforgeApi } from '../lib/endpoints';
import { useQuery } from '../lib/useQuery';
import { Button, ErrorNotice, Field, LoadingBlock, Notice, Section } from './ui';

// copied text sometimes carries invisible characters (zero-width space, byte order mark) or spaces
export const cleanKey = (raw: string): string => raw.replace(/[\u200B-\u200D\u2060\uFEFF\s]/g, '');

// The user's own CurseForge API key: write-only, the page only learns whether one is set.
export function CurseForgeSection(): ReactNode {
  const { t } = useI18n();
  const status = useQuery((signal) => curseforgeApi.status(signal), []);
  const [key, setKey] = useState('');
  const [reveal, setReveal] = useState(false);
  const [busy, setBusy] = useState<'save' | 'remove' | null>(null);
  const [error, setError] = useState<{ cause: unknown; title: string } | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [configured, setConfigured] = useState<boolean | null>(null);
  const isSet = configured ?? status.data?.configured ?? false;

  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (cleanKey(key) === '' || busy !== null) return;
    setBusy('save');
    setError(null);
    setDone(null);
    try {
      setConfigured((await curseforgeApi.setKey(cleanKey(key))).configured);
      setKey('');
      setDone(t.curseforge.settings.saved);
    } catch (cause) {
      setError({ cause, title: t.curseforge.settings.saveFailed });
    } finally {
      setBusy(null);
    }
  };

  const remove = async (): Promise<void> => {
    setBusy('remove');
    setError(null);
    setDone(null);
    try {
      setConfigured((await curseforgeApi.clearKey()).configured);
      setDone(t.curseforge.settings.removed);
    } catch (cause) {
      setError({ cause, title: t.curseforge.settings.removeFailed });
    } finally {
      setBusy(null);
    }
  };

  return (
    <Section title={t.curseforge.settings.title} description={t.curseforge.settings.description}>
      {status.loading ? (
        <LoadingBlock label={t.curseforge.settings.title} />
      ) : status.error !== null ? (
        <ErrorNotice
          error={status.error}
          title={t.curseforge.settings.loadFailed}
          action={
            <Button size="sm" onClick={status.reload}>
              {t.common.retry}
            </Button>
          }
        />
      ) : (
        <div className="space-y-4">
          <p className="flex flex-wrap items-center gap-2">
            <span className={isSet ? 'chip chip-ok' : 'chip'}>{isSet ? t.curseforge.settings.configured : t.curseforge.settings.notConfigured}</span>
          </p>
          {isSet ? null : <p className="hint">{t.curseforge.settings.howTo}</p>}
          <form className="flex flex-wrap items-end gap-3" onSubmit={(event) => void save(event)}>
            <div className="min-w-64 flex-1">
              <Field label={isSet ? t.curseforge.settings.keyReplaceLabel : t.curseforge.settings.keyLabel}>
                {(props) => (
                  <div className="flex gap-2">
                    <input
                      {...props}
                      // "new-password" and a name of its own keep browsers from filling in the saved login password
                      type={reveal ? 'text' : 'password'}
                      name="curseforge-api-key"
                      autoComplete="new-password"
                      data-1p-ignore
                      data-lpignore="true"
                      spellCheck={false}
                      maxLength={200}
                      className="input font-mono"
                      value={key}
                      onChange={(event) => setKey(event.target.value)}
                    />
                    <Button
                      variant="ghost"
                      iconOnly
                      icon={reveal ? EyeOff : Eye}
                      aria-label={reveal ? t.curseforge.settings.hideKey : t.curseforge.settings.showKey}
                      aria-pressed={reveal}
                      onClick={() => setReveal((value) => !value)}
                    />
                  </div>
                )}
              </Field>
            </div>
            <Button type="submit" variant="primary" icon={KeyRound} loading={busy === 'save'} disabled={cleanKey(key) === '' || busy !== null}>
              {t.curseforge.settings.save}
            </Button>
            {isSet ? (
              <Button variant="danger" icon={Trash2} loading={busy === 'remove'} disabled={busy !== null} onClick={() => void remove()}>
                {t.curseforge.settings.remove}
              </Button>
            ) : null}
          </form>
          {error === null ? null : <ErrorNotice error={error.cause} title={error.title} />}
          {done === null ? null : <Notice tone="success" title={done} />}
        </div>
      )}
    </Section>
  );
}
