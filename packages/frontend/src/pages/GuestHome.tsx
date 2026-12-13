import { LogOut, Play, RotateCw, Server, Square } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { OwnPasswordSection } from '../components/OwnPasswordSection';
import { BrandMark } from '../components/Brand';
import { CopyButton } from '../components/CopyButton';
import { Disclaimer } from '../components/Disclaimer';
import { stateLabel } from '../components/status';
import { Button, EmptyState, ErrorNotice, LoadingBlock } from '../components/ui';
import { useI18n } from '../i18n';
import { authApi, serversApi } from '../lib/endpoints';
import { formatJoinAddress, useLanHost } from '../lib/lan';
import type { GuestServerView } from '../lib/types';
import { useQuery } from '../lib/useQuery';
import { useVisibleInterval } from '../lib/useVisibleInterval';

const REFRESH_MS = 5000;

function GuestServer({ server, host, onChanged }: { server: GuestServerView; host: string | null; onChanged: () => void }): ReactNode {
  const { t } = useI18n();
  const g = t.guest;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const act = async (action: (id: string) => Promise<unknown>): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await action(server.id);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
      onChanged();
    }
  };
  const running = server.state === 'online' || server.state === 'starting' || server.state === 'preparing';
  const address = host === null ? null : formatJoinAddress(host, server.port);
  return (
    <li className="panel space-y-3 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="truncate text-base">{server.name}</h2>
          <p className="text-sm text-dim">
            {server.gameName} · {server.installed ? stateLabel(server.state) : g.notInstalled}
            {server.state === 'online' ? ` · ${g.players(server.players)}` : ''}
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
                <Button size="sm" icon={Square} loading={busy} disabled={server.state === 'stopping'} onClick={() => void act(serversApi.stop)}>
                  {g.stop}
                </Button>
                <Button size="sm" icon={RotateCw} disabled={busy || server.state !== 'online'} onClick={() => void act(serversApi.restart)}>
                  {g.restart}
                </Button>
              </>
            ) : (
              <Button size="sm" variant="primary" icon={Play} loading={busy} disabled={server.state === 'stopping'} onClick={() => void act(serversApi.start)}>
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
        <ul className="space-y-3">
          {list.map((server) => (
            <GuestServer key={server.id} server={server} host={host} onChanged={servers.reload} />
          ))}
        </ul>
      )}
      {name === null ? null : <OwnPasswordSection />}
      <Disclaimer className="text-center" />
    </div>
  );
}
