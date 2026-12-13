import { lazy, useEffect, type ReactNode } from 'react';
import { AuthProvider, useAuth } from './auth/AuthProvider';
import { AppShell } from './components/AppShell';
import { LazyBoundary } from './components/ErrorBoundary';
import { Button, EmptyState, ErrorNotice, LoadingBlock } from './components/ui';
import { I18nProvider, useI18n } from './i18n';
import { LiveProvider } from './live/LiveProvider';
import { RouterProvider, useRouter } from './lib/router';
import { GamesProvider } from './games/GamesProvider';
import { Login } from './pages/Login';
import { Overview } from './pages/Overview';
import { loadServerPage } from './pages/preload';
import { SearchX } from 'lucide-react';
import { isHosted } from './games/hosted';

// Only Overview and Login stay in the main bundle; every other page loads on first use.
const ServerPage = lazy(() => loadServerPage().then((module) => ({ default: module.ServerPage })));
const NewServer = lazy(() => import('./pages/NewServer').then((module) => ({ default: module.NewServer })));
const GuestHome = lazy(() => import('./pages/GuestHome').then((module) => ({ default: module.GuestHome })));
const AccountPage = lazy(() => import('./pages/Account').then((module) => ({ default: module.AccountPage })));
const CreateWizard = lazy(() => import('./pages/CreateWizard').then((module) => ({ default: module.CreateWizard })));
const GamesPage = lazy(() => import('./pages/Games').then((module) => ({ default: module.GamesPage })));
const ZomboidWizard = lazy(() => import('./pages/ZomboidWizard').then((module) => ({ default: module.ZomboidWizard })));
const SatisfactoryWizard = lazy(() => import('./pages/SatisfactoryWizard').then((module) => ({ default: module.SatisfactoryWizard })));
const ArkWizard = lazy(() => import('./pages/ArkWizard').then((module) => ({ default: module.ArkWizard })));
const ImportWizard = lazy(() => import('./pages/ImportWizard').then((module) => ({ default: module.ImportWizard })));
const SystemPage = lazy(() => import('./pages/System').then((module) => ({ default: module.SystemPage })));
const UsagePage = lazy(() => import('./pages/Usage').then((module) => ({ default: module.UsagePage })));
const HostedWizard = lazy(() => import('./pages/HostedWizard').then((module) => ({ default: module.HostedWizard })));

function Routes(): ReactNode {
  const { visit } = useRouter();
  return (
    <LazyBoundary resetKey={visit}>
      <Route />
    </LazyBoundary>
  );
}

function NotFound(): ReactNode {
  const { navigate } = useRouter();
  const { t } = useI18n();
  return (
    <EmptyState icon={SearchX} title={t.shell.notFoundTitle} action={<Button onClick={() => navigate('/')}>{t.shell.toOverview}</Button>}>
      <p>{t.shell.notFoundText}</p>
    </EmptyState>
  );
}

function Route(): ReactNode {
  const { route, visit } = useRouter();
  const { isOwner, servers } = useAuth();
  // operators manage their servers; creating servers and WorldFoundry itself stay with the owner
  if (!isOwner) {
    switch (route.name) {
      case 'new':
      case 'new-game':
      case 'new-world':
        return <NotFound />;
      case 'system':
        return <AccountPage />;
      case 'usage':
        if (servers !== null) return <NotFound />;
        break;
      default:
        break;
    }
  }
  switch (route.name) {
    case 'overview':
      return <Overview />;
    case 'new':
      return <NewServer />;
    case 'new-game':
      if (route.game === 'minecraft') return <CreateWizard key={visit} />;
      if (route.game === 'zomboid') return <ZomboidWizard key={visit} />;
      if (route.game === 'satisfactory') return <SatisfactoryWizard key={visit} />;
      if (route.game === 'ark') return <ArkWizard key={visit} />;
      if (isHosted(route.game)) return <HostedWizard key={`${route.game}-${visit}`} game={route.game} />;
      return <NewServer />;
    case 'games':
      return <GamesPage />;
    case 'system':
      return <SystemPage tab={route.tab} />;
    case 'usage':
      return <UsagePage />;
    case 'new-world':
      return <ImportWizard key={visit} />;
    case 'server':
      return <ServerPage id={route.id} tab={route.tab} />;
    case 'not-found':
      return <NotFound />;
  }
}

function Gate(): ReactNode {
  const { phase, role, error, checkSession } = useAuth();
  const { t } = useI18n();

  useEffect(() => {
    if (phase === 'login') document.title = t.login.documentTitle;
  }, [phase, t]);

  if (phase === 'loading') return <LoadingBlock label={t.shell.starting} className="justify-center" />;
  if (phase === 'error') {
    return (
      <div className="mx-auto max-w-md p-6">
        <ErrorNotice error={error} title={t.shell.noConnection} action={<Button size="sm" onClick={() => void checkSession()}>{t.common.retry}</Button>} />
      </div>
    );
  }
  if (phase === 'login') return <Login />;
  if (role === 'guest') {
    return (
      <LazyBoundary loadingClassName="justify-center">
        <GuestHome />
      </LazyBoundary>
    );
  }
  return (
    <LiveProvider>
      <GamesProvider>
        <AppShell>
          <Routes />
        </AppShell>
      </GamesProvider>
    </LiveProvider>
  );
}

export function App(): ReactNode {
  return (
    <I18nProvider>
      <AuthProvider>
        <RouterProvider>
          <Gate />
        </RouterProvider>
      </AuthProvider>
    </I18nProvider>
  );
}
