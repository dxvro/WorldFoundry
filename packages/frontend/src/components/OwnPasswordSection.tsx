import { useState, type FormEvent, type ReactNode } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { authApi } from '../lib/endpoints';
import { Button, ErrorNotice, Field, Section } from './ui';

// a friend's own password; the session continues with the new cookie the answer brings
export function OwnPasswordSection(): ReactNode {
  const { t } = useI18n();
  const p = t.accounts.ownPassword;
  const { apply } = useAuth();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState(false);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setDone(false);
    try {
      apply(await authApi.changeOwnPassword({ currentPassword: current, newPassword: next }));
      setCurrent('');
      setNext('');
      setDone(true);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title={p.title}>
      <form onSubmit={(event) => void submit(event)} className="max-w-sm space-y-4">
        <Field label={p.current}>
          {(props) => <input {...props} className="input w-full" type="password" autoComplete="current-password" value={current} onChange={(event) => setCurrent(event.target.value)} />}
        </Field>
        <Field label={p.next} hint={p.hint}>
          {(props) => <input {...props} className="input w-full" type="password" autoComplete="new-password" value={next} onChange={(event) => setNext(event.target.value)} />}
        </Field>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" variant="primary" loading={busy} disabled={current === '' || next === ''}>
            {p.submit}
          </Button>
          {done ? <span className="hint">{p.done}</span> : null}
        </div>
        {error === null ? null : <ErrorNotice error={error} />}
      </form>
    </Section>
  );
}
