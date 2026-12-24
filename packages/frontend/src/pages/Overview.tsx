import type { GameId } from '@worldfoundry/backend/contract';
import { ChevronRight, Plus, RefreshCw, Server, Upload } from 'lucide-react';
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { CopyButton } from '../components/CopyButton';
import { ActionBar, ActionFeedback, useServerActions } from '../components/ServerActions';
import { CountTo, staggered, useFirstLoad } from '../components/motion';
import { StatusChip, expectedState } from '../components/status';
import { ServerProblems } from '../components/ServerProblems';
import { StopAll } from '../components/StopAll';
import { Button, EmptyState, ErrorNotice, LoadingBlock, Notice } from '../components/ui';
import { useGames } from '../games/GamesProvider';
import { GameTile } from '../games/GameTile';
import { joinHostOf } from '../games/hosted';
import { GAME_ORDER } from '../games/look';
import { GAME_UI } from '../games/ui';
import { renderOptionalRef, renderRef, useI18n } from '../i18n';
import { formatDuration, formatInt } from '../lib/format';
import { formatJoinAddress, useLanHost } from '../lib/lan';
import { useGlide, usePointerLight } from '../lib/motion';
import { readChoices, writeChoices } from '../lib/storage';
import { Link, serverPath, useRouter } from '../lib/router';
import type { RuntimeStatus, ServerState, ServerView } from '../lib/types';
import { useLive } from '../live/LiveProvider';
import type { CrashInfo, InstallProgress } from '../live/reducer';
import { preloadOnHover, preloadServer } from './preload';

function firstLine(text: string): string {
  return text.split(/\r?\n/).find((line) => line.trim() !== '') ?? text;
}

// players a status knows: names when the game lists them, else the bare count of games that only count
const playerCount = (status: RuntimeStatus): number => (status.players.length > 0 ? status.players.length : (status.playerCount ?? 0));

// one figure of the summary: a small label above a large number
function Metric({ label, value, style }: { label: string; value: number; style: CSSProperties | undefined }): ReactNode {
  return (
    <div className="panel flex min-w-24 flex-1 flex-col gap-1 px-4 py-3 sm:min-w-40 sm:px-5 sm:py-4" style={style}>
      <dt className="text-sm text-dim">{label}</dt>
      <dd className="num m-0 text-3xl leading-tight font-semibold text-ink">
        <CountTo value={value} format={formatInt} />
      </dd>
    </div>
  );
}

type Filter = 'all' | 'running' | 'stopped';
type SortKey = 'game' | 'name' | 'status' | 'players';
const FILTERS: readonly Filter[] = ['all', 'running', 'stopped'];
const SORT_KEYS: readonly SortKey[] = ['game', 'name', 'status', 'players'];

type GameFilter = 'all' | GameId;
interface Choices extends Record<string, string> {
  filter: Filter;
  sort: SortKey;
  game: GameFilter;
}
const KEY_CHOICES = 'worldfoundry.overview';
const DEFAULT_CHOICES: Choices = { filter: 'all', sort: 'game', game: 'all' };

// running servers first, then the ones on their way, then the stopped ones
const STATE_RANK: Record<ServerState, number> = { online: 0, starting: 1, preparing: 2, stopping: 3, crashed: 4, offline: 5 };
// "running" in the filter: everything that has a process or is about to
const isUp = (state: ServerState): boolean => state === 'online' || state === 'starting' || state === 'preparing' || state === 'stopping';

interface RowProps {
  server: ServerView;
  status: RuntimeStatus;
  install: InstallProgress | undefined;
  crash: CrashInfo | undefined;
  host: string | null;
}

// What the status column says below the chip: install progress, a crash, the preparation or how long it runs
function StatusDetail({ server, status, install, crash }: Omit<RowProps, 'host'>): ReactNode {
  const { t } = useI18n();
  const installErrorText = renderOptionalRef(server.installErrorRef, t, server.installError);
  if (server.installState !== 'installed') {
    if (server.installState === 'failed') {
      return (
        <p className="text-xs text-dim">
          <span className="line-clamp-2">{installErrorText === undefined ? t.common.unknownError : firstLine(installErrorText)}</span>
          <Link to={serverPath(server.id)} {...preloadOnHover(() => preloadServer('overview', server.game))}>
            {t.overview.detailsAgain}
          </Link>
        </p>
      );
    }
    if (install === undefined) return <p className="text-xs text-dim">{t.overview.waiting}</p>;
    return (
      <div className="space-y-1">
        {install.percent === null ? null : (
          <div className="h-1.5 w-40 max-w-full overflow-hidden rounded-full bg-track" aria-hidden>
            <div className="meter-fill h-full rounded-full bg-busy" style={{ transform: `translateX(${Math.max(2, Math.round(install.percent)) - 100}%)` }} />
          </div>
        )}
        <p className="num text-xs text-dim">
          {renderRef(install.messageRef, t, install.message)}
          {install.percent === null ? '' : ` (${Math.round(install.percent)} %)`}
        </p>
      </div>
    );
  }
  if (status.state === 'crashed') {
    return (
      <p className="text-xs text-bad">
        {status.exitCode === null ? (renderOptionalRef(status.messageRef, t, status.message) ?? t.overview.unexpectedStop) : t.overview.exitCode(status.exitCode)}{' '}
        <Link to={serverPath(server.id)} {...preloadOnHover(() => preloadServer('overview', server.game))}>
          {crash === undefined ? t.overview.details : t.overview.detailsWithLog}
        </Link>
      </p>
    );
  }
  if (status.state === 'preparing') return <p className="num text-xs text-busy">{renderOptionalRef(status.messageRef, t, status.message) ?? t.overview.preparing}</p>;
  if ((status.state === 'online' || status.state === 'starting') && status.startedAt !== null) {
    return <p className="num text-xs text-faint">{t.overview.runningFor(formatDuration(Date.now() - status.startedAt))}</p>;
  }
  return null;
}

function ServerCard({ server, status, install, crash, host: lanHost, style }: RowProps & { style: CSSProperties | undefined }): ReactNode {
  const { t } = useI18n();
  const { nameOf } = useGames();
  const actions = useServerActions(server.id);
  const port = status.port ?? server.port;
  const host = joinHostOf(server, lanHost);
  const address = host === null ? null : formatJoinAddress(host, port);
  const players = playerCount(status);
  const online = status.state === 'online';
  const subtitle = GAME_UI[server.game].cardTitle?.(server, t) ?? nameOf(server.game);
  return (
    <li data-testid="server-card" className="panel server-card flex min-w-0 flex-col gap-4 p-5" style={style}>
      <Link
        to={serverPath(server.id)}
        {...preloadOnHover(() => preloadServer('overview', server.game))}
        className="card-link flex min-w-0 items-center gap-3 rounded-lg text-ink no-underline"
      >
        <GameTile game={server.game} />
        <span className="min-w-0 flex-1">
          {/* the whole width of the card belongs to the name; the state has a line of its own below */}
          <span data-testid="server-card-name" title={server.name} className="line-clamp-2 text-base leading-snug font-semibold">
            {server.name}
          </span>
          <span className="block truncate text-sm text-faint">{subtitle}</span>
        </span>
        <ChevronRight aria-hidden className="size-4 shrink-0 text-faint" />
      </Link>
      <div data-testid="server-card-status" className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <StatusChip server={server} status={{ state: expectedState(status.state, actions.busy) }} />
        <StatusDetail server={server} status={status} install={install} crash={crash} />
      </div>
      <dl className="m-0 mt-auto grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
        <dt className="text-dim">{t.overview.columns.players}</dt>
        <dd className="num m-0 text-right font-semibold" title={status.players.length > 0 ? status.players.join(', ') : undefined}>
          {online ? players : <span className="text-faint">{t.overview.noPlayers}</span>}
        </dd>
        <dt className="self-center text-dim">{t.overview.columns.join}</dt>
        <dd className="num m-0 flex min-w-0 flex-wrap items-center justify-end gap-1 text-right font-semibold">
          {address === null ? (
            <span>{t.overview.portLabel(port)}</span>
          ) : (
            <>
              <span className="min-w-0 truncate select-all" title={t.overview.connectTo(address)}>
                {address}
              </span>
              <CopyButton value={address} label={t.common.copy.address(address)} />
            </>
          )}
        </dd>
      </dl>
      <ActionBar server={server} status={status} actions={actions} compact menu />
      {actions.error !== null || actions.warnings.length > 0 ? <ActionFeedback serverId={server.id} actions={actions} /> : null}
    </li>
  );
}

export function Overview(): ReactNode {
  const { t } = useI18n();
  const { state, statusFor, listError, refresh } = useLive();
  const { navigate } = useRouter();
  const { isOwner } = useAuth();
  const { nameOf } = useGames();
  const host = useLanHost();
  const servers = state.servers;
  const load = useFirstLoad(servers !== null);
  const light = usePointerLight();
  const filters = useGlide<HTMLDivElement>();
  const gameFilters = useGlide<HTMLDivElement>();

  useEffect(() => {
    document.title = t.overview.documentTitle;
  }, [t]);

  const [choices, setChoices] = useState(() => readChoices<Choices>(KEY_CHOICES, { filter: FILTERS, sort: SORT_KEYS, game: ['all', ...GAME_ORDER] }, DEFAULT_CHOICES));
  const { filter, sort } = choices;
  const games = GAME_ORDER.filter((game) => servers?.some((server) => server.game === game) === true);
  // the last server of the chosen game may be gone by now
  const game: GameFilter = games.length > 1 && games.some((entry) => entry === choices.game) ? choices.game : 'all';
  const choose = (change: Partial<Choices>): void => {
    // a game without servers is not kept, or the filter would return with the next server of it
    const next = { ...choices, game, ...change } as Choices;
    setChoices(next);
    load.end();
    writeChoices(KEY_CHOICES, next);
  };

  // one list, ordered like the games page and then by name; the tile in each row tells the games apart
  const byGame = (a: ServerView, b: ServerView): number => GAME_ORDER.indexOf(a.game) - GAME_ORDER.indexOf(b.game) || a.name.localeCompare(b.name);
  const ofGame = (servers ?? []).filter((server) => game === 'all' || server.game === game);
  const shown = ofGame
    .filter((server) => filter === 'all' || isUp(statusFor(server).state) === (filter === 'running'))
    .sort((a, b) => {
      if (sort === 'name') return a.name.localeCompare(b.name) || byGame(a, b);
      if (sort === 'players') return playerCount(statusFor(b)) - playerCount(statusFor(a)) || byGame(a, b);
      if (sort === 'status') return STATE_RANK[statusFor(a).state] - STATE_RANK[statusFor(b).state] || byGame(a, b);
      return byGame(a, b);
    });
  const statuses = (servers ?? []).map((server) => statusFor(server));
  const running = statuses.filter((status) => status.state === 'online' || status.state === 'starting').length;
  const up = ofGame.filter((server) => isUp(statusFor(server).state)).length;
  const counts: Record<Filter, number> = { all: ofGame.length, running: up, stopped: ofGame.length - up };
  const players = statuses.reduce((sum, status) => sum + playerCount(status), 0);

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl">{t.overview.title}</h1>
        {servers === null || servers.length === 0 ? null : (
          <div className="flex flex-wrap gap-2">
            <StopAll servers={servers} filtered={filter !== 'all' || game !== 'all'} />
            <Button icon={RefreshCw} onClick={() => void refresh()}>
              {t.overview.refresh}
            </Button>
            {isOwner ? (
              <>
                <Button icon={Upload} onClick={() => navigate('/new/world')}>
                  {t.overview.importWorld}
                </Button>
                <Button variant="primary" icon={Plus} onClick={() => navigate('/new')}>
                  {t.shell.newServer}
                </Button>
              </>
            ) : null}
          </div>
        )}
      </div>

      {listError !== null && servers === null ? (
        <ErrorNotice error={new Error(listError)} title={t.overview.listLoadFailed} action={<Button size="sm" onClick={() => void refresh()}>{t.common.retry}</Button>} />
      ) : servers === null ? (
        <LoadingBlock label={t.overview.loadingServers} />
      ) : servers.length === 0 ? (
        <EmptyState
          icon={Server}
          title={t.overview.noServerYet}
          action={
            isOwner ? (
              <Button variant="primary" icon={Plus} onClick={() => navigate('/new')}>
                {t.overview.createFirst}
              </Button>
            ) : undefined
          }
        >
          <p>{isOwner ? t.overview.wizardIntro : t.overview.noServerForAccount}</p>
        </EmptyState>
      ) : (
        <>
          {listError === null ? null : <Notice tone="warn">{t.overview.listStale(listError)}</Notice>}
          <dl className="m-0 flex flex-wrap gap-3 sm:gap-4">
            <Metric label={t.overview.metrics.servers} value={servers.length} style={staggered(load.first, 0)} />
            <Metric label={t.overview.metrics.running} value={running} style={staggered(load.first, 1)} />
            <Metric label={t.overview.metrics.players} value={players} style={staggered(load.first, 2)} />
          </dl>
          <ServerProblems servers={servers} />

          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <div ref={filters} role="group" aria-label={t.overview.filters.label} className="tabs">
              {FILTERS.map((key) => (
                <button key={key} type="button" aria-pressed={filter === key} onClick={() => choose({ filter: key })} className="tab">
                  {t.overview.filters[key]}
                  <span className="tab-count num">{counts[key]}</span>
                </button>
              ))}
            </div>
            <label className="flex items-center gap-2 text-sm text-dim">
              {t.overview.sort.label}
              <select className="input w-auto rounded-full py-0" value={sort} onChange={(event) => choose({ sort: event.target.value as SortKey })}>
                {SORT_KEYS.map((key) => (
                  <option key={key} value={key}>
                    {t.overview.sort[key]}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {games.length < 2 ? null : (
            <div ref={gameFilters} role="group" aria-label={t.overview.gameFilter} className="tabs tabs-soft flex-wrap">
              {(['all', ...games] as const).map((key) => (
                <button key={key} type="button" aria-pressed={game === key} onClick={() => choose({ game: key })} className="tab">
                  {key === 'all' ? t.overview.allGames : nameOf(key)}
                  <span className="tab-count num">{key === 'all' ? servers.length : servers.filter((server) => server.game === key).length}</span>
                </button>
              ))}
            </div>
          )}

          {shown.length === 0 ? (
            <div className="flex flex-col items-center gap-3 rounded-2xl border border-dashed border-line p-8 text-center text-dim">
              <p>{t.overview.noMatch}</p>
              <Button size="sm" onClick={() => choose({ filter: 'all', game: 'all' })}>
                {t.overview.showAll}
              </Button>
            </div>
          ) : (
            <ul aria-label={t.overview.serversLabel} onAnimationEnd={load.onAnimationEnd} onPointerMove={light} className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(min(100%,19rem),1fr))] gap-4 p-0">
              {shown.map((server, index) => (
                <ServerCard key={server.id} server={server} status={statusFor(server)} install={state.installs[server.id]} crash={state.crashes[server.id]} host={host} style={staggered(load.first, index)} />
              ))}
            </ul>
          )}
          <p className="num text-sm text-dim">{t.overview.shown(shown.length, servers.length)}</p>
        </>
      )}
    </div>
  );
}
