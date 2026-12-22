import { CircleCheck, CircleDashed, ExternalLink, RotateCcw } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { tailscaleApi } from '../lib/endpoints';
import { safeHref } from '../lib/markdown';
import { Link, systemPath } from '../lib/router';
import type { TailscaleState } from '../lib/types';
import type { QueryState } from '../lib/useQuery';
import { useVisibleInterval } from '../lib/useVisibleInterval';
import { CopyButton } from './CopyButton';
import { Button, ErrorNotice, LoadingBlock, Notice, Section, Toggle } from './ui';

// how often the state is read again while Tailscale is not connected: the owner sets it up in a terminal meanwhile
const POLL_MS = 5000;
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

// The states the command of the installation gets out of
const COMMAND_HELPS: ReadonlyArray<TailscaleState['status']> = ['missing', 'stopped', 'signed-out'];

function Setup({ state }: { state: TailscaleState }): ReactNode {
  const { t } = useI18n();
  const c = t.friends.connection;
  const { command } = state.setup;
  if (command === null || !COMMAND_HELPS.includes(state.status)) return <ManualSetup state={state} />;
  return (
    <div className="space-y-2">
      <p>{c.setup.hint}</p>
      <Copyable text={command} />
      <p className="hint">{c.setup.what}</p>
      <p className="hint">{c.setup.why}</p>
      <p className="hint">{c.setup.risk}</p>
      {state.status === 'missing' ? <p className="hint">{c.notFound}</p> : null}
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
export function TailscaleSection({ query, active }: { query: QueryState<TailscaleState>; active: boolean }): ReactNode {
  const { t } = useI18n();
  const c = t.friends.connection;
  const state = query.data;
  const { loading, reload, error } = query;
  // the reading this page does by itself shows no sign of loading, one the owner asks for does
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    if (!loading) setAsked(false);
  }, [loading]);
  // an error stays until the next answer, instead of flickering with every reading
  const lastError = useRef(error);
  if (!loading) lastError.current = error;
  const shownError = error ?? (loading && !asked ? lastError.current : null);
  const waiting = state !== undefined && state.status !== 'running';
  // a slow answer is never cut off by the next look
  useVisibleInterval(() => {
    if (active && waiting && !loading) reload();
  }, POLL_MS);
  return (
    <>
      <Section
        title={c.title}
        description={c.intro}
        action={
          <Button
            size="sm"
            icon={RotateCcw}
            loading={loading && (asked || !waiting)}
            onClick={() => {
              setAsked(true);
              reload();
            }}
          >
            {c.refresh}
          </Button>
        }
      >
        {shownError !== null ? (
          <ErrorNotice error={shownError} />
        ) : state === undefined ? (
          <LoadingBlock label={t.common.loading} />
        ) : (
          <div className="space-y-4">
            <p role="status" className="flex items-center gap-2 font-medium">
              {state.status === 'running' ? <CircleCheck aria-hidden className="size-4 text-ok" /> : <CircleDashed aria-hidden className="size-4 text-faint" />}
              {c.status[state.status]}
            </p>
            {state.status !== 'running' ? (
              <Setup state={state} />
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
