import { UserRound } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { authApi } from '../lib/endpoints';
import { useQuery } from '../lib/useQuery';
import { Button, ErrorNotice, Field, LoadingBlock, Notice, Section } from './ui';

// System > Guest access: a second password for friends, who may only start, stop and restart servers
export function GuestSection(): ReactNode {
  const { t } = useI18n();
  const g = t.guest.settings;
  const query = useQuery((signal) => authApi.guest(signal), []);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [message, setMessage] = useState<string | null>(null);

  const apply = async (value: string | null): Promise<void> => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      query.setData(await authApi.setGuest(value));
      setPassword('');
      setMessage(g.saved);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (password.length > 0) void apply(password);
  };

  const state = query.data;
  return (
    <Section title={g.title} description={g.intro}>
      {state === undefined ? (
        query.error === null ? (
          <LoadingBlock label={t.common.loading} />
        ) : (
          <ErrorNotice error={query.error} />
        )
      ) : !state.available ? (
        <Notice>{g.needsLogin}</Notice>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <p className="flex items-center gap-2">
            <UserRound aria-hidden className="size-4 text-dim" />
            {state.enabled ? g.on : g.off}
          </p>
          <Field label={g.label} hint={g.hint}>
            {(props) => <input {...props} type="password" autoComplete="new-password" className="input w-full max-w-sm" value={password} onChange={(event) => setPassword(event.target.value)} />}
          </Field>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" variant="primary" loading={busy} disabled={password.length === 0}>
              {g.save}
            </Button>
            {state.enabled ? (
              <Button disabled={busy} onClick={() => void apply(null)}>
                {g.turnOff}
              </Button>
            ) : null}
            {message === null ? null : <span className="hint">{message}</span>}
          </div>
          {error === null ? null : <ErrorNotice error={error} />}
        </form>
      )}
    </Section>
  );
}
