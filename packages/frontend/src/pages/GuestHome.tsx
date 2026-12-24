import { LogOut, Play, RotateCw, Server, Square } from 'lucide-react';
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { OwnPasswordSection } from '../components/OwnPasswordSection';
import { BrandMark } from '../components/Brand';
import { CopyButton } from '../components/CopyButton';
import { Disclaimer } from '../components/Disclaimer';
import { staggered, useFirstLoad } from '../components/motion';
import { StatusLed, expectedState, stateLabel } from '../components/status';
import { Button, EmptyState, ErrorNotice, LoadingBlock } from '../components/ui';
import { useI18n } from '../i18n';
import { authApi, serversApi } from '../lib/endpoints';
import { joinHostOf } from '../games/hosted';
import { formatJoinAddress, useLanHost } from '../lib/lan';
import type { GuestServerView, ServerState } from '../lib/types';
import { useQuery } from '../lib/useQuery';
import { useVisibleInterval } from '../lib/useVisibleInterval';

const REFRESH_MS = 5000;

function GuestServer({ server, host: lanHost, onChanged, style }: { server: GuestServerView; host: string | null; onChanged: () => void; style: CSSProperties | undefined }): ReactNode {
  const { t } = useI18n();
  const g = t.guest;
  const [busy, setBusy] = useState<'start' | 'stop' | 'restart' | null>(null);
  const [error, setError] = useState<unknown>(null);
  // The state the last answer told. It counts as long as the list is still the one from before the request, and for a
  // request that fails after it as well.
  const [answer, setAnswer] = useState<{ state: ServerState; before: GuestServerView } | null>(null);
  const act = async (name: 'start' | 'stop' | 'restart'): Promise<void> => {
    setBusy(name);
    setError(null);
    try {
      const { status } = await serversApi[name](server.id);
      setAnswer({ state: status.state, before: server });
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(null);
      onChanged();
    }
  };
  const known = answer?.before === server ? answer.state : server.state;
  const running = known === 'online' || known === 'starting' || known === 'preparing';
  const state = expectedState(known, busy);
  const host = joinHostOf(server, lanHost);
  const address = host === null ? null : formatJoinAddress(host, server.port);
  return (
    <li className="panel space-y-3 p-4" style={style}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="truncate text-base">{server.name}</h2>
          <p className="flex items-center gap-2 text-sm text-dim">
            {server.installed ? <StatusLed server={{ installState: 'installed' }} status={{ state }} /> : null}
            <span className="min-w-0">
              {server.gameName} · {server.installed ? stateLabel(state) : g.notInstalled}
              {state === 'online' ? ` · ${g.players(server.players)}` : ''}
            </span>
          </p>
          <div className="num flex flex-wrap items-center gap-1 text-sm text-faint">
            <span className="select-all">{address === null ? t.overview.portLabel(server.port) : g.address(address)}</span>
            {address === null ? null : <CopyButton value={address} label={t.common.copy.address(address)} />}
          </div>
        </div>
        {server.installed ? (
          <div className="flex flex-wrap gap-2">
            {running ? (
              <>
                <Button size="sm" icon={Square} loading={busy === 'stop'} disabled={busy !== null} onClick={() => void act('stop')}>
                  {g.stop}
                </Button>
                <Button size="sm" icon={RotateCw} loading={busy === 'restart'} disabled={busy !== null || known !== 'online'} onClick={() => void act('restart')}>
                  {g.restart}
                </Button>
              </>
            ) : (
              <Button size="sm" icon={Play} loading={busy === 'start'} disabled={busy !== null || known === 'stopping'} onClick={() => void act('start')}>
                {g.start}
              </Button>
            )}
          </div>
        ) : null}
      </div>
      {error === null ? null : <ErrorNotice error={error} />}
    </li>
  );
}

// What a guest sees: the servers with their state and the three buttons, nothing else
export function GuestHome(): ReactNode {
  const { t } = useI18n();
  const g = t.guest;
  const { logout, name } = useAuth();
  const host = useLanHost();
  const servers = useQuery((signal) => authApi.guestServers(signal), []);
  useEffect(() => {
    document.title = g.documentTitle;
  }, [g.documentTitle]);
  useVisibleInterval(servers.reload, REFRESH_MS);

  const list = servers.data?.servers;
  const load = useFirstLoad(list !== undefined);
  return (
    <div className="mx-auto max-w-2xl space-y-5 px-4 py-6">
      <header className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <BrandMark round className="size-7" />
          <span className="text-lg font-semibold tracking-tight">WorldFoundry</span>
        </div>
        <Button size="sm" icon={LogOut} onClick={() => void logout()}>
          {g.signOut}
        </Button>
      </header>
      <div className="space-y-1">
        <h1 className="text-xl">{g.title}</h1>
        <p className="text-dim">{name === null ? g.intro : g.introNamed(name)}</p>
      </div>
      {list === undefined ? (
        servers.error === null ? (
          <LoadingBlock label={t.common.loading} />
        ) : (
          <ErrorNotice error={servers.error} />
        )
      ) : list.length === 0 ? (
        <EmptyState icon={Server} title={g.empty} />
      ) : (
        <ul className="space-y-3" onAnimationEnd={load.onAnimationEnd}>
          {list.map((server, index) => (
            <GuestServer key={server.id} server={server} host={host} onChanged={servers.reload} style={staggered(load.first, index)} />
          ))}
        </ul>
      )}
      {name === null ? null : <OwnPasswordSection />}
      <Disclaimer className="text-center" />
    </div>
  );
}
