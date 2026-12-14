import { CircleCheck, CircleDashed, Download, ExternalLink, Plug, RotateCcw } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { tailscaleApi } from '../lib/endpoints';
import { safeHref } from '../lib/markdown';
import { Link, systemPath } from '../lib/router';
import type { TailscaleState } from '../lib/types';
import type { QueryState } from '../lib/useQuery';
import { CopyButton } from './CopyButton';
import { Dialog } from './Dialog';
import { Button, ErrorNotice, LoadingBlock, Notice, ProgressBar, Section, Toggle } from './ui';

// how often the state is read again while Tailscale is being set up or the owner signs in
const POLL_MS = 2500;
const MACHINES_URL = 'https://login.tailscale.com/admin/machines';
const DOWNLOAD_URL = 'https://tailscale.com/download';
const DOCS_URL = 'https://github.com/dxvro/WorldFoundry/blob/main/docs/CONFIGURATION.md#friends-outside-the-home-network';

function Outside({ href, children }: { href: string; children: ReactNode }): ReactNode {
  return (
    <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline">
      {children}
      <ExternalLink aria-hidden className="size-3.5" />
    </a>
  );
}

function Copyable({ text }: { text: string }): ReactNode {
  const { t } = useI18n();
  return (
    <div className="flex items-center gap-1 rounded-md bg-raised py-0.5 pl-2.5">
      <code className="min-w-0 flex-1 break-all text-sm">{text}</code>
      <CopyButton value={text} label={t.friends.connection.copy(text)} />
    </div>
  );
}

// what has to be done on the machine itself before friends can connect, by hand
function ManualSetup({ state }: { state: TailscaleState }): ReactNode {
  const { t } = useI18n();
  const c = t.friends.connection;
  switch (state.status) {
    case 'missing':
      return (
        <div className="space-y-2">
          <p>{c.install}</p>
          <p className="hint">{c.installLinux}</p>
          <Copyable text="curl -fsSL https://tailscale.com/install.sh | sh" />
          <Copyable text="sudo tailscale up" />
          <p className="hint">
            {c.installOther} <Outside href={DOWNLOAD_URL}>{c.download}</Outside>
          </p>
          <p className="hint">{c.notFound}</p>
        </div>
      );
    case 'stopped':
      return (
        <div className="space-y-2">
          <p>{c.startService}</p>
          <Copyable text="sudo systemctl enable --now tailscaled" />
        </div>
      );
    case 'signed-out':
    case 'off':
      return (
        <div className="space-y-2">
          <p>{state.status === 'off' ? c.connect : c.signIn}</p>
          <Copyable text="sudo tailscale up" />
        </div>
      );
    case 'needs-approval':
      return (
        <p>
          {c.approve} <Outside href={MACHINES_URL}>{c.machines}</Outside>
        </p>
      );
    default:
      return null;
  }
}

// The states WorldFoundry gets out of by itself where its installation has the helper for it
const CAN_SET_UP: ReadonlyArray<TailscaleState['status']> = ['missing', 'stopped', 'signed-out', 'off'];

function Setup({ state, query }: { state: TailscaleState; query: QueryState<TailscaleState> }): ReactNode {
  const { t } = useI18n();
  const s = t.friends.connection.setup;
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const { available, step, error: failed } = state.setup;
  const loginUrl = state.setup.loginUrl === null ? null : safeHref(state.setup.loginUrl);

  if (step !== null) {
    return (
      <div className="space-y-2" role="status">
        <p>{s.steps[step]}</p>
        <ProgressBar percent={null} label={s.steps[step]} />
      </div>
    );
  }
  if (!available || !CAN_SET_UP.includes(state.status)) return <ManualSetup state={state} />;

  const start = async (): Promise<void> => {
    setAsking(false);
    setBusy(true);
    setError(null);
    try {
      query.setData(await tailscaleApi.setup());
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };
  const install = state.status === 'missing';

  return (
    <div className="space-y-4">
      {loginUrl !== null ? (
        <Notice
          tone="warn"
          title={s.loginTitle}
          action={
            <Button size="sm" loading={busy} onClick={() => void start()}>
              {s.loginAgain}
            </Button>
          }
        >
          {s.login} <Outside href={loginUrl}>{s.loginLink}</Outside>
        </Notice>
      ) : (
        <div className="space-y-2">
          <p>{install ? s.installHint : s.connectHint}</p>
          <Button variant="primary" size="sm" icon={install ? Download : Plug} loading={busy} onClick={() => (install ? setAsking(true) : void start())}>
            {install ? s.install : s.connect}
          </Button>
        </div>
      )}
      {failed === null ? null : (
        <Notice tone="error" title={s.errors[failed.code] ?? s.errors.INTERNAL}>
          {failed.detail === '' ? undefined : <code className="text-sm break-words whitespace-pre-wrap">{failed.detail}</code>}
        </Notice>
      )}
      {error === null ? null : <ErrorNotice error={error} />}
      <details>
        <summary className="cursor-pointer text-sm text-dim">{s.byHand}</summary>
        <div className="pt-3">
          <ManualSetup state={state} />
        </div>
      </details>
      <Dialog
        open={asking}
        title={s.dialogTitle}
        onClose={() => setAsking(false)}
        footer={
          <>
            <Button onClick={() => setAsking(false)}>{t.common.cancel}</Button>
            <Button variant="primary" onClick={() => void start()}>
              {s.install}
            </Button>
          </>
        }
      >
        {s.dialog.map((text) => (
          <p key={text}>{text}</p>
        ))}
      </Dialog>
    </div>
  );
}

function PublicLink({ state, query }: { state: TailscaleState; query: QueryState<TailscaleState> }): ReactNode {
  const { t } = useI18n();
  const p = t.friends.publicLink;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const { on, url, missing } = state.publicLink;
  const approvalUrl = state.publicLink.approvalUrl === null ? null : safeHref(state.publicLink.approvalUrl);

  const change = async (enabled: boolean): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      query.setData(await tailscaleApi.setPublicLink(enabled));
    } catch (cause) {
      setError(cause);
      query.reload();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <Toggle checked={on} disabled={busy || (!on && (missing.length > 0 || state.status !== 'running'))} onChange={(value) => void change(value)} label={p.toggle} description={p.hint} />
      {missing.length === 0 ? null : (
        <Notice
          action={
            <Link to={systemPath('access')} className="btn btn-sm">
              {p.toAccess}
            </Link>
          }
        >
          {p.needs} {missing.map((entry) => p.missing[entry]).join(' ')}
        </Notice>
      )}
      {on || state.status === 'running' ? null : <Notice>{p.notConnected}</Notice>}
      {url === null ? null : (
        <div className="space-y-2">
          <Copyable text={url} />
          <p className="hint">{p.firstVisit}</p>
        </div>
      )}
      {approvalUrl === null ? null : (
        <Notice tone="warn" title={p.approvalTitle} action={<Button size="sm" loading={busy} onClick={() => void change(true)}>{p.approvalRetry}</Button>}>
          {p.approvalText} <Outside href={approvalUrl}>{p.approvalLink}</Outside>
        </Notice>
      )}
      {error === null ? null : <ErrorNotice error={error} />}
      <p className="hint">{p.webOnly}</p>
    </div>
  );
}

// System > Friends: connecting friends outside the home network, by sharing this machine in Tailscale or with a public link
export function TailscaleSection({ query }: { query: QueryState<TailscaleState> }): ReactNode {
  const { t } = useI18n();
  const c = t.friends.connection;
  const state = query.data;
  const { loading, reload, error } = query;
  // The next look starts after the answer to the last one, so a slow answer is never cut off. `state` and `error` are
  // among the dependencies because a quick answer can arrive without `loading` ever being seen as true.
  const waiting = state !== undefined && (state.setup.step !== null || state.setup.loginUrl !== null);
  useEffect(() => {
    if (!waiting || loading) return;
    const timer = setTimeout(reload, POLL_MS);
    return () => clearTimeout(timer);
  }, [waiting, loading, reload, state, error]);
  return (
    <>
      <Section
        title={c.title}
        description={c.intro}
        action={
          <Button size="sm" icon={RotateCcw} loading={loading && !waiting} onClick={reload}>
            {c.refresh}
          </Button>
        }
      >
        {query.error !== null ? (
          <ErrorNotice error={query.error} />
        ) : state === undefined ? (
          <LoadingBlock label={t.common.loading} />
        ) : (
          <div className="space-y-4">
            <p className="flex items-center gap-2 font-medium">
              {state.status === 'running' ? <CircleCheck aria-hidden className="size-4 text-ok" /> : <CircleDashed aria-hidden className="size-4 text-faint" />}
              {c.status[state.status]}
            </p>
            {state.status !== 'running' ? (
              <Setup state={state} query={query} />
            ) : state.urls.length === 0 ? (
              <Notice tone="warn">{c.notListening}</Notice>
            ) : (
              <>
                <div className="space-y-2">
                  <p>{c.addresses}</p>
                  {state.urls.map((url) => (
                    <Copyable key={url} text={url} />
                  ))}
                </div>
                <div className="space-y-2">
                  <p className="font-medium">{c.shareTitle}</p>
                  <ol className="list-decimal space-y-1 pl-5">
                    <li>
                      {c.share1} <Outside href={MACHINES_URL}>{c.machines}</Outside>
                    </li>
                    <li>{c.share2(state.dnsName?.split('.')[0] ?? '')}</li>
                    <li>{c.share3}</li>
                    <li>{c.share4}</li>
                  </ol>
                </div>
                <Notice tone="warn">
                  {c.limit(state.port)} <Outside href={DOCS_URL}>{c.limitLink}</Outside>
                </Notice>
              </>
            )}
          </div>
        )}
      </Section>
      <Section title={t.friends.publicLink.title} description={t.friends.publicLink.intro}>
        {state === undefined ? query.error === null ? <LoadingBlock label={t.common.loading} /> : <ErrorNotice error={query.error} /> : <PublicLink state={state} query={query} />}
      </Section>
    </>
  );
}
