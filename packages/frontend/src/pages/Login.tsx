import { KeyRound, Lock, ShieldCheck, UserRound } from 'lucide-react';
import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { Disclaimer } from '../components/Disclaimer';
import { BrandMark } from '../components/Brand';
import { ErrorNotice, Button } from '../components/ui';
import { ApiError } from '../lib/api';
import { useI18n } from '../i18n';

export function Login(): ReactNode {
  const { login, credential } = useAuth();
  const { t } = useI18n();
  const usesPassword = credential === 'password';
  const [token, setToken] = useState('');
  const [username, setUsername] = useState('');
  const nameId = useId();
  const withName = username.trim() !== '';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [retryIn, setRetryIn] = useState(0);
  // the password was right and two-step login is on: the code is asked next
  const [needsCode, setNeedsCode] = useState(false);
  const [code, setCode] = useState('');
  const codeId = useId();
  const fieldId = useId();
  const FieldIcon = usesPassword ? Lock : KeyRound;

  useEffect(() => {
    if (retryIn <= 0) return;
    const timer = setTimeout(() => setRetryIn((value) => value - 1), 1000);
    return () => clearTimeout(timer);
  }, [retryIn]);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (token === '' || busy || retryIn > 0 || (needsCode && code.trim() === '')) return;
    setBusy(true);
    setError(null);
    try {
      await login(token, username, needsCode ? code : undefined);
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === 'TOTP_REQUIRED') {
        setNeedsCode(true);
        return;
      }
      setError(cause);
      setCode('');
      if (!(cause instanceof ApiError && cause.code === 'TOTP_INVALID')) {
        setToken('');
        setNeedsCode(false);
      }
      if (cause instanceof ApiError && cause.code === 'TOO_MANY_ATTEMPTS') {
        const details = cause.details as { retryAfterSeconds?: unknown } | undefined;
        if (typeof details?.retryAfterSeconds === 'number') setRetryIn(details.retryAfterSeconds);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-6 px-4 py-8">
      <div className="flex items-center gap-2.5">
        <BrandMark round className="size-8" />
        <span className="text-lg font-semibold tracking-tight">WorldFoundry</span>
      </div>
      <form onSubmit={(event) => void submit(event)} className="panel w-full max-w-sm space-y-5 rounded-2xl p-5 shadow-xl shadow-black/20 sm:p-7">
        <div className="space-y-2">
          <h1 className="text-xl">{t.login.title}</h1>
          <p className="text-dim">{usesPassword ? t.login.passwordIntro : t.login.tokenIntro}</p>
        </div>
        <div className="space-y-1.5">
          <label htmlFor={nameId} className="label">
            {t.login.nameLabel}
          </label>
          <div className="relative">
            <UserRound aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-faint" />
            <input
              id={nameId}
              className="input pl-[34px]"
              type="text"
              name="username"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              maxLength={32}
              value={username}
              onChange={(event) => setUsername(event.target.value)}
            />
          </div>
          <p className="hint">{t.login.nameHint}</p>
        </div>
        <div className="space-y-1.5">
          <div className="flex items-center gap-1">
            <label htmlFor={fieldId} className="label">
              {usesPassword || withName ? t.login.passwordLabel : t.login.tokenLabel}
            </label>
            <span className="text-xs text-bad" title={t.login.required} aria-hidden>
              *
            </span>
          </div>
          <div className="relative">
            <FieldIcon aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-faint" />
            <input
              id={fieldId}
              className="input pl-[34px]"
              type="password"
              name="token"
              autoComplete="current-password"
              autoFocus
              aria-required
              value={token}
              onChange={(event) => {
                setToken(event.target.value);
                setNeedsCode(false);
              }}
            />
          </div>
        </div>
        {needsCode ? (
          <div className="space-y-1.5">
            <p className="text-dim">{t.login.codeIntro}</p>
            <label htmlFor={codeId} className="label">
              {t.login.codeLabel}
            </label>
            <div className="relative">
              <ShieldCheck aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-faint" />
              <input
                id={codeId}
                className="input pl-[34px] font-mono tracking-widest"
                type="text"
                name="one-time-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9 ]*"
                maxLength={7}
                autoFocus
                aria-required
                value={code}
                onChange={(event) => setCode(event.target.value)}
              />
            </div>
            <p className="hint">{t.login.codeLost}</p>
          </div>
        ) : null}
        {error === null ? null : <ErrorNotice error={error} />}
        {retryIn > 0 ? <p className="hint">{t.login.retryIn(retryIn)}</p> : null}
        <Button type="submit" variant="primary" className="w-full" loading={busy} disabled={token === '' || retryIn > 0 || (needsCode && code.trim() === '')}>
          {t.login.submit}
        </Button>
        <p className="hint">{t.login.guestHint}</p>
      </form>
      <Disclaimer className="max-w-sm text-center" />
    </div>
  );
}
