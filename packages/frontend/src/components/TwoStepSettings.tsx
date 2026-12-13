import { ShieldCheck, ShieldOff } from 'lucide-react';
import { useEffect, useState, type ComponentType, type FormEvent, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { authApi } from '../lib/endpoints';
import { useQuery } from '../lib/useQuery';
import { ErrorBoundary } from './ErrorBoundary';
import { Button, ErrorNotice, Field, LoadingBlock, Notice, Section } from './ui';

type QrCodeComponent = ComponentType<{ value: string; label: string; className?: string }>;
export type QrLoader = () => Promise<QrCodeComponent>;

// Loaded on demand so uqr stays out of the start page bundle.
const loadQrCode: QrLoader = () => import('./QrCode').then((module) => module.QrCode);

function SetupQrCode({ uri, load }: { uri: string; load: QrLoader }): ReactNode {
  const { t } = useI18n();
  const s = t.password.twoStep;
  const [Qr, setQr] = useState<QrCodeComponent | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    setFailed(false);
    void load().then(
      (Loaded) => {
        if (active) setQr(() => Loaded);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [load]);

  if (failed) return <p className="hint">{s.qrUnavailable}</p>;
  if (Qr === null) return <LoadingBlock label={s.qrLoading} className="py-2" />;
  return (
    <ErrorBoundary resetKey={uri} fallback={() => <p className="hint">{s.qrUnavailable}</p>}>
      <Qr value={uri} label={s.qrLabel} />
    </ErrorBoundary>
  );
}

// groups of four characters are easier to type into an app
const grouped = (secret: string): string => secret.replace(/(.{4})/g, '$1 ').trim();

// System > Two-step login: a code of an authenticator app after the owner's password
export function TwoStepSection({ loadQr = loadQrCode }: { loadQr?: QrLoader } = {}): ReactNode {
  const { t } = useI18n();
  const s = t.password.twoStep;
  const query = useQuery((signal) => authApi.totp(signal), []);
  const state = query.data;
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [starting, setStarting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [message, setMessage] = useState<string | null>(null);

  const run = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await action();
    } catch (cause) {
      setError(cause);
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  const begin = (event: FormEvent): void => {
    event.preventDefault();
    if (password === '') return;
    void run(async () => {
      setSetup(await authApi.totpSetup(password));
      setPassword('');
    });
  };

  const enable = (event: FormEvent): void => {
    event.preventDefault();
    if (code.trim() === '') return;
    void run(async () => {
      query.setData(await authApi.totpEnable(code));
      setSetup(null);
      setStarting(false);
      setCode('');
      setMessage(s.enabled);
    });
  };

  const disable = (event: FormEvent): void => {
    event.preventDefault();
    if (password === '' || code.trim() === '') return;
    void run(async () => {
      query.setData(await authApi.totpDisable(password, code));
      setPassword('');
      setCode('');
      setMessage(s.disabled);
    });
  };

  const passwordField = (
    <Field label={s.currentPassword}>
      {(props) => <input {...props} className="input" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} />}
    </Field>
  );
  const codeField = (
    <Field label={s.code}>
      {(props) => (
        <input
          {...props}
          className="input w-40 font-mono tracking-widest"
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={7}
          value={code}
          onChange={(event) => setCode(event.target.value)}
        />
      )}
    </Field>
  );

  return (
    <Section title={s.title} description={s.description}>
      {state === undefined ? (
        query.error === null ? (
          <LoadingBlock />
        ) : (
          <ErrorNotice error={query.error} />
        )
      ) : !state.available ? (
        <p className="text-dim">{s.needsLogin}</p>
      ) : (
        <div className="space-y-4">
          <p className="flex items-center gap-2 font-medium">
            {state.enabled ? <ShieldCheck aria-hidden className="size-4 text-ok" /> : <ShieldOff aria-hidden className="size-4 text-faint" />}
            {state.enabled ? s.on : s.off}
          </p>
          {state.enabled ? (
            <form className="space-y-4" onSubmit={disable}>
              <p className="hint">{s.disableHint}</p>
              {passwordField}
              {codeField}
              <Button type="submit" icon={ShieldOff} loading={busy} disabled={password === '' || code.trim() === ''}>
                {s.disable}
              </Button>
            </form>
          ) : setup !== null ? (
            <form className="space-y-4" onSubmit={enable}>
              <p>{s.step1}</p>
              <SetupQrCode uri={setup.uri} load={loadQr} />
              <div>
                <a className="btn" href={setup.uri}>
                  {s.openLink}
                </a>
              </div>
              <div>
                <p className="label">{s.key}</p>
                <p className="select-all break-all font-mono text-lg tracking-wider">{grouped(setup.secret)}</p>
              </div>
              <p>{s.step2}</p>
              {codeField}
              <Button type="submit" variant="primary" icon={ShieldCheck} loading={busy} disabled={code.trim() === ''}>
                {s.enable}
              </Button>
            </form>
          ) : starting ? (
            <form className="space-y-4" onSubmit={begin}>
              {passwordField}
              <Button type="submit" variant="primary" loading={busy} disabled={password === ''}>
                {s.showKey}
              </Button>
            </form>
          ) : (
            <Button icon={ShieldCheck} onClick={() => setStarting(true)}>
              {s.start}
            </Button>
          )}
          {error === null ? null : <ErrorNotice error={error} />}
          {message === null ? null : (
            <Notice tone="success">
              <p>{message}</p>
            </Notice>
          )}
          <p className="hint">{s.lostPhone}</p>
          <p className="hint">{s.tokenNote}</p>
        </div>
      )}
    </Section>
  );
}
