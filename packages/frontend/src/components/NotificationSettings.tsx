import { BellRing, Save } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { notificationsApi } from '../lib/endpoints';
import type { NotificationEvent, NotificationSettings } from '../lib/types';
import { useQuery } from '../lib/useQuery';
import { Button, ErrorNotice, Field, LoadingBlock, Notice, Section, Toggle } from './ui';

const EVENTS: readonly NotificationEvent[] = ['crash', 'crashGaveUp', 'backupFailed', 'backupCopyFailed', 'diskLow', 'loginBlocked', 'update', 'modUpdates'];

// System > Notifications: one webhook (Discord, ntfy or JSON) for what needs attention while nobody looks at the page
export function NotificationsSection(): ReactNode {
  const { t } = useI18n();
  const n = t.system.notifications;
  const query = useQuery((signal) => notificationsApi.get(signal), []);
  const [draft, setDraft] = useState<NotificationSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (query.data !== undefined) setDraft(query.data);
  }, [query.data]);

  if (draft === null) {
    return <Section title={n.title} description={n.description}>{query.error === null ? <LoadingBlock label={n.loading} /> : <ErrorNotice error={query.error} />}</Section>;
  }
  const saved = query.data;
  const dirty = saved !== undefined && JSON.stringify(saved) !== JSON.stringify(draft);

  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      query.setData(await notificationsApi.save({ ...draft, url: draft.url === null || draft.url.trim() === '' ? null : draft.url.trim() }));
      setMessage(n.saved);
    } catch (cause) {
      setError(cause);
    } finally {
      setSaving(false);
    }
  };

  const test = async (): Promise<void> => {
    setTesting(true);
    setError(null);
    setMessage(null);
    try {
      await notificationsApi.test();
      setMessage(n.testSent);
    } catch (cause) {
      setError(cause);
    } finally {
      setTesting(false);
    }
  };

  return (
    <Section title={n.title} description={n.description}>
      <form className="space-y-4" onSubmit={(event) => void save(event)}>
        <Field label={n.url} hint={n.urlHint}>
          {(props) => (
            <input
              {...props}
              className="input"
              type="url"
              inputMode="url"
              autoComplete="off"
              placeholder="https://discord.com/api/webhooks/…"
              value={draft.url ?? ''}
              onChange={(event) => setDraft({ ...draft, url: event.target.value })}
            />
          )}
        </Field>
        <Field label={n.format}>
          {(props) => (
            <select {...props} className="input" value={draft.format} onChange={(event) => setDraft({ ...draft, format: event.target.value as NotificationSettings['format'] })}>
              <option value="discord">{n.formats.discord}</option>
              <option value="ntfy">{n.formats.ntfy}</option>
              <option value="json">{n.formats.json}</option>
            </select>
          )}
        </Field>
        <div className="space-y-3">
          {EVENTS.map((key) => (
            <Toggle key={key} checked={draft.events[key]} onChange={(value) => setDraft({ ...draft, events: { ...draft.events, [key]: value } })} label={n.events[key]} />
          ))}
        </div>
        {error === null ? null : <ErrorNotice error={error} />}
        {message === null ? null : <Notice tone="success">{message}</Notice>}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="primary" icon={Save} loading={saving} disabled={!dirty}>
            {n.save}
          </Button>
          <Button icon={BellRing} loading={testing} disabled={dirty || saved?.url === null} title={dirty ? n.saveFirst : undefined} onClick={() => void test()}>
            {n.test}
          </Button>
        </div>
      </form>
    </Section>
  );
}
