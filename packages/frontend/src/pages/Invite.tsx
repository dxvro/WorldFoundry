import { UserPlus } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { BrandMark } from '../components/Brand';
import { Disclaimer } from '../components/Disclaimer';
import { Button, ErrorNotice, Field, LoadingBlock } from '../components/ui';
import { useI18n } from '../i18n';
import { authApi } from '../lib/endpoints';
import { useRouter } from '../lib/router';
import { useQuery } from '../lib/useQuery';

// The part behind the # never leaves the browser by itself, so the link appears in no log of a server or proxy
const readToken = (): string => window.location.hash.replace(/^#/, '');

// What a friend sees who opens an invitation link: the name the owner chose, and the choice of a password
export function InvitePage(): ReactNode {
  const { t } = useI18n();
  const p = t.friends.page;
  const { navigate } = useRouter();
  const { checkSession, phase, name } = useAuth();
  const [token, setToken] = useState(readToken);
  const preview = useQuery((signal) => authApi.checkInvite(token, signal), [token], token !== '');
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    document.title = p.documentTitle;
    const onHash = (): void => setToken(readToken());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [p]);

  const differs = repeat !== '' && repeat !== password;
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (password === '' || repeat !== password || busy) return;
    setBusy(true);
    setError(null);
    try {
      await authApi.acceptInvite(token, password);
      await checkSession();
      navigate('/', { replace: true });
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  const invite = preview.data;
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-6 px-4 py-8">
      <div className="flex items-center gap-2.5">
        <BrandMark round className="size-8" />
        <span className="text-lg font-semibold tracking-tight">WorldFoundry</span>
      </div>
      <div className="panel w-full max-w-sm space-y-5 rounded-2xl p-5 shadow-xl shadow-black/20 sm:p-7">
        {token === '' || preview.error !== null ? (
          <>
            <h1 className="text-xl">{p.invalidTitle}</h1>
            {token === '' ? <p className="text-dim">{p.incomplete}</p> : <ErrorNotice error={preview.error} />}
            <Button onClick={() => navigate('/', { replace: true })}>{p.toLogin}</Button>
          </>
        ) : invite === undefined ? (
          <LoadingBlock />
        ) : (
          <form onSubmit={(event) => void submit(event)} className="space-y-5">
            <div className="space-y-2">
              <h1 className="text-xl">{p.title(invite.name)}</h1>
              <p className="text-dim">{p.intro[invite.role]}</p>
            </div>
            {phase === 'ready' ? <p className="hint">{p.signedIn(name)}</p> : null}
            {/* lets password managers store the name with the password */}
            <input type="text" name="username" autoComplete="username" value={invite.name} readOnly hidden />
            <Field label={p.password} hint={p.passwordHint}>
              {(props) => <input {...props} className="input w-full" type="password" autoComplete="new-password" autoFocus value={password} onChange={(event) => setPassword(event.target.value)} />}
            </Field>
            <Field label={p.repeat} {...(differs ? { error: p.differs } : {})}>
              {(props) => <input {...props} className="input w-full" type="password" autoComplete="new-password" value={repeat} onChange={(event) => setRepeat(event.target.value)} />}
            </Field>
            {error === null ? null : <ErrorNotice error={error} />}
            <Button type="submit" variant="primary" icon={UserPlus} className="w-full" loading={busy} disabled={password === '' || repeat !== password}>
              {p.submit}
            </Button>
            <p className="hint">{p.later(invite.name)}</p>
          </form>
        )}
      </div>
      <Disclaimer className="max-w-sm text-center" />
    </div>
  );
}
