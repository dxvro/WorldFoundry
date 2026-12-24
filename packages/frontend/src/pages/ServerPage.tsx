import { useGames } from '../games/GamesProvider';
import { GameDisclaimer } from '../games/GameDisclaimer';
import { ChevronLeft, RotateCcw, ServerOff, Users } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { CopyButton } from '../components/CopyButton';
import { LazyBoundary } from '../components/ErrorBoundary';
import { InstallPanel } from '../components/InstallPanel';
import { JavaProgress } from '../components/JavaProgress';
import { ActionBar, ActionFeedback, useServerActions } from '../components/ServerActions';
import { Enter } from '../components/motion';
import { StatusChip, expectedState } from '../components/status';
import { Button, EmptyState, ErrorNotice, LoadingBlock, Notice } from '../components/ui';
import { renderOptionalRef, useI18n } from '../i18n';
import { preparingMajor } from '../lib/java';
import { useGlide } from '../lib/motion';
import { Link, serverPath, useRouter, type ServerTab } from '../lib/router';
import { useLive } from '../live/LiveProvider';
import { GAME_UI, loadsMods, preloadServerTab, tabsOf } from '../games/ui';
import { GameTile } from '../games/GameTile';
import { joinHostOf } from '../games/hosted';
import { formatJoinAddress, useLanHost } from '../lib/lan';
import { preloadOnHover } from './preload';
import { contentNames } from './server/contentNames';


type Group = 'overview' | 'console' | 'players' | 'mods' | 'crossplay' | 'backups' | 'settings';
const GROUPS: readonly Group[] = ['overview', 'console', 'players', 'mods', 'crossplay', 'backups', 'settings'];
const GROUP_OF: Record<ServerTab, Group> = {
  overview: 'overview',
  console: 'console',
  players: 'players',
  mods: 'mods',
  store: 'mods',
  workshop: 'mods',
  ficsit: 'mods',
  thunderstore: 'mods',
  'mod-settings': 'mods',
  crossplay: 'crossplay',
  backups: 'backups',
  config: 'settings',
  files: 'settings',
  world: 'settings',
};

export function ServerPage({ id, tab }: { id: string; tab: ServerTab }): ReactNode {
  const { t } = useI18n();
  const { nameOf } = useGames();
  const { state, statusFor, listError, refresh } = useLive();
  const { navigate } = useRouter();
  const server = state.servers?.find((entry) => entry.id === id);
  const actions = useServerActions(id);
  const lanHost = useLanHost();
  const sections = useGlide<HTMLUListElement>();
  const partLinks = useGlide<HTMLUListElement>();

  useEffect(() => {
    document.title = t.server.documentTitle(server?.name ?? t.server.documentTitleFallback);
  }, [server?.name, t]);

  // with seven areas the tab row scrolls on a phone; the active one must not sit behind the edge
  useEffect(() => {
    document.querySelector(`nav[aria-label="${t.server.sectionsLabel}"] [aria-current="page"]`)?.scrollIntoView?.({ inline: 'center', block: 'nearest' });
  }, [tab, server?.id, t]);

  if (state.servers === null) {
    return listError === null ? (
      <LoadingBlock label={t.server.loading} />
    ) : (
      <ErrorNotice error={new Error(listError)} title={t.server.loadFailed} action={<Button size="sm" onClick={() => void refresh()}>{t.common.retry}</Button>} />
    );
  }
  if (server === undefined) {
    return (
      <EmptyState icon={ServerOff} title={t.server.notFound.title} action={<Button onClick={() => navigate('/')}>{t.server.notFound.toOverview}</Button>}>
        <p>{t.server.notFound.body}</p>
      </EmptyState>
    );
  }

  const status = statusFor(server);
  const names = contentNames(server);
  const restartNeeded = state.restartNeeded[server.id] === true && (status.state === 'starting' || status.state === 'online');
  const installed = server.installState === 'installed';
  // Six areas; an area that holds several parts gets a second row of links. The parts keep their own addresses.
  const ui = GAME_UI[server.game];
  const parts = tabsOf(server.game);
  const groupOf = (part: ServerTab): Group => GROUP_OF[part];
  const partLabel: Record<ServerTab, string> = {
    overview: t.server.tabs.overview,
    console: t.server.tabs.console,
    players: t.server.tabs.players,
    mods: names.plural,
    store: names.store,
    workshop: ui.plainMods === true ? t.server.groups.mods : t.server.tabs.workshop,
    ficsit: t.server.tabs.ficsit,
    thunderstore: t.server.tabs.thunderstore,
    'mod-settings': t.server.tabs['mod-settings'],
    crossplay: t.server.tabs.crossplay,
    backups: t.server.tabs.backups,
    config: t.server.tabs.config,
    files: t.server.tabs.files,
    world: t.server.tabs.world,
  };
  const groups = GROUPS.map((group) => ({ id: group, label: t.server.groups[group], first: parts.find((part) => groupOf(part) === group) })).filter(
    (group): group is { id: Group; label: string; first: ServerTab } => group.first !== undefined,
  );
  const activeGroup = groupOf(tab);
  const subParts = parts.filter((part) => groupOf(part) === activeGroup);
  const Tab = ui.tabs[tab]?.Component;
  const modsTab = parts.find((part) => groupOf(part) === 'mods') ?? 'mods';
  const ports = ui.ports(server, t);
  const host = joinHostOf(server, lanHost);
  const joinAddress = host === null ? null : formatJoinAddress(host, status.port ?? server.port);
  // one line under the name: the game, the one setting that tells servers of a game apart, where to join, who plays
  const facts: ReactNode[] = [
    ...(ui.ownTitle === true ? [] : [nameOf(server.game)]),
    ...ui.facts(server, t),
    <span className="inline-flex items-center gap-1 text-ink">
      <span className="select-all" title={ports}>
        {joinAddress === null ? ports : t.server.join(joinAddress)}
      </span>
      {joinAddress === null ? null : <CopyButton value={joinAddress} label={t.common.copy.address(joinAddress)} />}
    </span>,
    <span className="inline-flex items-center gap-1.5">
      <Users aria-hidden className="size-4" />
      {status.players.length > 0 ? status.players.join(', ') : (status.playerCount ?? null) !== null ? t.gamePlayers.countOnly(status.playerCount ?? 0) : t.server.header.noPlayers}
    </span>,
  ];
  const waitingForJava = status.state === 'preparing' ? preparingMajor(status.message, status.messageRef) : null;

  return (
    <div className="space-y-4">
      <Link to="/" className="link-btn gap-1 text-dim no-underline hover:text-ink">
        <ChevronLeft aria-hidden className="size-4" />
        {t.server.back}
      </Link>

      <header className="space-y-3">
        <div className="flex flex-wrap items-center gap-4">
          <GameTile game={server.game} size="lg" />
          <div className="min-w-56 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <h1 className="text-2xl">{server.name}</h1>
              <StatusChip server={server} status={{ state: expectedState(status.state, actions.busy) }} />
            </div>
            <p className="num flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-dim">
              {facts.map((fact, index) => (
                <span key={index} className="inline-flex items-center gap-2">
                  {index === 0 ? null : (
                    <span aria-hidden className="text-faint">
                      ·
                    </span>
                  )}
                  {fact}
                </span>
              ))}
            </p>
          </div>
          <ActionBar server={server} status={status} actions={actions} menu />
        </div>
        <ActionFeedback serverId={server.id} actions={actions} />
        {status.state === 'preparing' ? (
          <Notice tone="info" title={renderOptionalRef(status.messageRef, t, status.message) ?? t.server.preparing.fallbackTitle}>
            <p>{t.server.preparing.body}</p>
            {waitingForJava === null ? null : <JavaProgress major={waitingForJava} fallback={{ percent: null, message: null }} />}
          </Notice>
        ) : null}
        {restartNeeded ? (
          <Notice tone="warn" title={t.server.restartNeeded.title}>
            {t.server.restartNeeded.body}
            <span className="mt-2 block">
              <Button size="sm" icon={RotateCcw} loading={actions.busy === 'restart'} disabled={actions.busy !== null || status.state !== 'online'} onClick={() => void actions.run('restart')}>
                {t.server.restartNeeded.action}
              </Button>
            </span>
          </Notice>
        ) : null}
      </header>

      {installed ? null : (
        <section aria-label={t.server.installation} className="panel space-y-3 p-4">
          <h2 className="text-base">{t.server.installation}</h2>
          <InstallPanel server={server} />
        </section>
      )}

      <nav aria-label={t.server.sectionsLabel} className="tabs-bar -mx-4 overflow-x-auto px-4 [scrollbar-width:none]">
        <ul ref={sections} className="tabs min-w-max">
          {groups.map((group) => {
            const active = group.id === activeGroup;
            return (
              <li key={group.id}>
                <Link
                  to={serverPath(server.id, group.first)}
                  aria-current={active ? 'page' : undefined}
                  className="tab"
                  {...preloadOnHover(() => preloadServerTab(group.first, server.game))}
                >
                  {group.label}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
      {subParts.length > 1 ? (
        <nav aria-label={t.server.partsLabel(t.server.groups[activeGroup])}>
          <ul ref={partLinks} className="tabs tabs-soft flex-wrap">
            {subParts.map((part) => (
              <li key={part}>
                <Link
                  to={serverPath(server.id, part)}
                  aria-current={part === tab ? 'page' : undefined}
                  className="tab"
                  {...preloadOnHover(() => preloadServerTab(part, server.game))}
                >
                  {partLabel[part]}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      ) : null}
      {activeGroup === 'mods' && tab !== 'mod-settings' && ui.tabs['mod-settings'] !== undefined && loadsMods(server) ? (
        <p className="hint">
          {t.modSettings.pointer.before} <Link to={serverPath(server.id, 'mod-settings')}>{t.modSettings.pointer.link}</Link>.
        </p>
      ) : null}

      <div role="region" aria-label={partLabel[tab]}>
        <LazyBoundary resetKey={`${server.id}:${tab}`}>
          {Tab === undefined ? null : (
            <Enter id={`${server.id}:${tab}`}>
              <Tab server={server} status={status} modsTab={modsTab} />
            </Enter>
          )}
        </LazyBoundary>
      </div>
      <GameDisclaimer game={server.game} />
    </div>
  );
}
