import { Eye, EyeOff } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Button, ErrorNotice, Field, Notice, Section } from '../../components/ui';
import { satisfactorySettings } from '../../games/satisfactory';
import { useI18n, type Dictionary } from '../../i18n';
import { ApiError } from '../../lib/api';
import { satisfactoryApi } from '../../lib/endpoints';
import type { RuntimeStatus, SatisfactoryAccess, ServerView } from '../../lib/types';
import { useQuery } from '../../lib/useQuery';
import { useLive } from '../../live/LiveProvider';

const MAX_LENGTH = 64;
const MIN_NEW_ADMIN_LENGTH = 8;

// Nothing is cut off or trimmed: what does not work is said, and a space at an end is pointed out
function check(value: string, t: Dictionary): { error?: string; hint?: string } {
  const a = t.satisfactory.access;
  if (value.length > MAX_LENGTH) return { error: a.tooLong(MAX_LENGTH) };
  if (/\p{Cc}/u.test(value)) return { error: a.controlCharacters };
  return value === value.trim() ? {} : { hint: a.outerSpace };
}

interface PasswordFieldProps {
  label: string;
  hint?: string;
  error?: string | undefined;
  secret?: boolean;
  value: string;
  onChange: (value: string) => void;
}

function PasswordField({ label, hint, error, secret = false, value, onChange }: PasswordFieldProps): ReactNode {
  const { t } = useI18n();
  const found = check(value, t);
  const hints = [hint, found.hint].filter((text) => text !== undefined).join(' ');
  return (
    <Field label={label} error={found.error ?? error} {...(hints === '' ? {} : { hint: hints })}>
      {(props) => <input {...props} className="input" type={secret ? 'password' : 'text'} autoComplete={secret ? 'new-password' : 'off'} spellCheck={false} value={value} onChange={(event) => onChange(event.target.value)} />}
    </Field>
  );
}

interface FormProps {
  busy: boolean;
  // answers whether it worked
  run: (action: () => Promise<SatisfactoryAccess>, done: string) => Promise<boolean>;
  serverId: string;
}

function ClaimForm({ busy, serverId, serverName, onClaim }: { busy: boolean; serverId: string; serverName: string; onClaim: (action: () => ReturnType<typeof satisfactoryApi.claim>) => void }): ReactNode {
  const { t } = useI18n();
  const a = t.satisfactory.access;
  const [admin, setAdmin] = useState('');
  const [repeat, setRepeat] = useState('');
  const [password, setPassword] = useState('');
  const same = password !== '' && password === admin;
  const valid = admin.length >= MIN_NEW_ADMIN_LENGTH && admin === repeat && !same && [admin, password].every((value) => check(value, t).error === undefined);
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (valid && !busy) onClaim(() => satisfactoryApi.claim(serverId, { adminPassword: admin, ...(password === '' ? {} : { password }) }));
  };
  return (
    <form onSubmit={submit} className="max-w-sm space-y-4">
      <p className="hint">{a.claimIntro(serverName)}</p>
      <PasswordField label={a.newAdmin} hint={a.newAdminHint(MIN_NEW_ADMIN_LENGTH)} secret value={admin} onChange={setAdmin} />
      <PasswordField label={a.repeatAdmin} error={repeat !== '' && repeat !== admin ? a.repeatDiffers : undefined} secret value={repeat} onChange={setRepeat} />
      <PasswordField label={a.optionalPassword} hint={a.optionalPasswordHint} error={same ? t.errors.codes.SATISFACTORY_PASSWORD_IN_USE : undefined} value={password} onChange={setPassword} />
      <Button type="submit" variant="primary" loading={busy} disabled={!valid}>
        {a.claim}
      </Button>
    </form>
  );
}

// The password was set in the game: WorldFoundry needs it to count the players
function KnownPasswordForm({ busy, run, serverId }: FormProps): ReactNode {
  const { t } = useI18n();
  const a = t.satisfactory.access;
  const [password, setPassword] = useState('');
  const valid = password !== '' && check(password, t).error === undefined;
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (valid && !busy) void run(() => satisfactoryApi.checkPassword(serverId, password), a.checked);
  };
  return (
    <div className="space-y-4">
      <Notice tone="warn" title={a.unknownTitle}>
        {a.unknownText}
      </Notice>
      <form onSubmit={submit} className="max-w-sm space-y-4">
        <PasswordField label={a.currentPassword} value={password} onChange={setPassword} />
        <Button type="submit" loading={busy} disabled={!valid}>
          {a.check}
        </Button>
      </form>
    </div>
  );
}

function ChangeForm({ busy, run, serverId, removable }: FormProps & { removable: boolean }): ReactNode {
  const { t } = useI18n();
  const a = t.satisfactory.access;
  const [admin, setAdmin] = useState('');
  const [password, setPassword] = useState('');
  const same = password !== '' && password === admin;
  const adminValid = admin !== '' && check(admin, t).error === undefined;
  const valid = adminValid && password !== '' && !same && check(password, t).error === undefined;
  const change = async (next: string | null): Promise<void> => {
    if (!(await run(() => satisfactoryApi.setPassword(serverId, { adminPassword: admin, password: next }), next === null ? a.removed : a.set))) return;
    setAdmin('');
    setPassword('');
  };
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (valid && !busy) void change(password);
  };
  return (
    <form onSubmit={submit} className="max-w-sm space-y-4">
      <PasswordField label={a.admin} hint={a.adminHint} secret value={admin} onChange={setAdmin} />
      <PasswordField label={a.newPassword} hint={a.newPasswordHint} error={same ? t.errors.codes.SATISFACTORY_PASSWORD_IN_USE : undefined} value={password} onChange={setPassword} />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" loading={busy} disabled={!valid}>
          {a.setPassword}
        </Button>
        {removable ? (
          <Button variant="danger" disabled={busy || !adminValid} onClick={() => void change(null)}>
            {a.removePassword}
          </Button>
        ) : null}
      </div>
    </form>
  );
}

// Claiming the server and its player password; the running game carries both out
export function SatisfactoryAccessSection({ server, status }: { server: ServerView; status: RuntimeStatus }): ReactNode {
  const { t } = useI18n();
  const { refresh } = useLive();
  const a = t.satisfactory.access;
  const online = status.state === 'online';
  const query = useQuery((signal) => satisfactoryApi.access(server.id, signal), [server.id, online], online);
  const [reveal, setReveal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<{ cause: unknown; title?: string } | null>(null);
  // what went wrong before says nothing about the server after a stop or a start
  useEffect(() => {
    setError(null);
    setDone(null);
  }, [online]);
  const access = online && query.data?.online === true ? query.data : null;
  const offline = !online || query.data?.online === false;
  // a stored password that is not the one of the game is of no use to anyone
  const stored = offline || access?.passwordKnown === true ? satisfactorySettings(server)?.password : undefined;

  const attempt = async (action: () => Promise<void>): Promise<boolean> => {
    setBusy(true);
    setDone(null);
    setError(null);
    try {
      await action();
      return true;
    } catch (cause) {
      setError({ cause });
      // somebody else may have been faster, or the game made the change without an answer
      query.reload();
      return false;
    } finally {
      setBusy(false);
    }
  };
  const run = (action: () => Promise<SatisfactoryAccess>, text: string): Promise<boolean> =>
    attempt(async () => {
      query.setData(await action());
      setDone(text);
      await refresh();
    });
  const claim = (action: () => ReturnType<typeof satisfactoryApi.claim>): void =>
    void attempt(async () => {
      const result = await action();
      query.setData(result.access);
      if (result.passwordError === null) setDone(a.claimed);
      else {
        setError({ cause: new ApiError(200, result.passwordError.code, result.passwordError.message), title: a.claimedWithoutPassword });
        query.reload();
      }
      await refresh();
    });

  const row = (label: string, value: ReactNode): ReactNode => (
    <div className="grid gap-x-4 gap-y-0.5 sm:grid-cols-[12rem_1fr]">
      <dt className="text-sm text-faint">{label}</dt>
      <dd className="text-sm">{value}</dd>
    </div>
  );
  return (
    <Section title={a.title} description={a.intro}>
      <div className="space-y-5">
        {offline ? <Notice tone="info">{a.offline}</Notice> : null}
        <dl className="space-y-3">
          {row(a.state, online ? a.online : a.notOnline)}
          {access === null ? null : row(a.claimState, access.claimed === true ? a.yes : a.no)}
          {access === null || access.claimed !== true ? null : row(a.password, access.hasPassword === null ? a.passwordUnclear : access.hasPassword ? a.passwordSet : a.passwordNone)}
          {stored === undefined
            ? null
            : row(
                a.stored,
                <span className="inline-flex items-center gap-2">
                  <code className="num whitespace-pre-wrap [overflow-wrap:anywhere]">{reveal ? stored : '••••••••••••'}</code>
                  <Button size="sm" variant="ghost" icon={reveal ? EyeOff : Eye} onClick={() => setReveal((value) => !value)}>
                    {reveal ? t.hosted.hide : t.hosted.show}
                  </Button>
                </span>,
              )}
        </dl>
        {online && query.data === undefined && query.loading ? <p className="hint">{t.common.loading}</p> : null}
        {online && query.error !== null && (error === null || access === null) ? (
          <ErrorNotice
            error={query.error}
            action={
              <Button size="sm" onClick={query.reload}>
                {t.common.retry}
              </Button>
            }
          />
        ) : null}
        {error === null ? null : <ErrorNotice error={error.cause} {...(error.title === undefined ? {} : { title: error.title })} />}
        {done === null ? null : <Notice tone="success">{done}</Notice>}
        {access?.claimed === false ? <ClaimForm busy={busy} serverId={server.id} serverName={server.name} onClaim={claim} /> : null}
        {access?.claimed === true ? (
          <>
            {access.hasPassword === true && access.passwordKnown !== true ? <KnownPasswordForm busy={busy} run={run} serverId={server.id} /> : null}
            <ChangeForm busy={busy} run={run} serverId={server.id} removable={access.hasPassword !== false} />
          </>
        ) : null}
      </div>
    </Section>
  );
}
