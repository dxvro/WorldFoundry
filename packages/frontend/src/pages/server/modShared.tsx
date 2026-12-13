import { PackageX } from 'lucide-react';
import type { ReactNode } from 'react';
import { EmptyState, Notice } from '../../components/ui';
import { useI18n } from '../../i18n';
import { Link, serverPath } from '../../lib/router';
import type { RuntimeStatus, ServerView } from '../../lib/types';

export const PAGE_SIZE = 20;

export function isLocked(status: Pick<RuntimeStatus, 'state'>): boolean {
  return status.state === 'preparing' || status.state === 'starting' || status.state === 'online' || status.state === 'stopping';
}

export function NoModsSupport({ server }: { server: ServerView }): ReactNode {
  const { t } = useI18n();
  return (
    <EmptyState icon={PackageX} title={t.mods.noSupport.title}>
      <p>{t.mods.noSupport.body(server.name)}</p>
    </EmptyState>
  );
}

export function RunningLock({ server, what }: { server: ServerView; what: string }): ReactNode {
  const { t } = useI18n();
  return (
    <Notice tone="warn" title={t.mods.runningLock.title(what)}>
      {t.mods.runningLock.before(server.name)}{' '}
      <Link to={serverPath(server.id)}>{t.mods.runningLock.stopLink}</Link>.
    </Notice>
  );
}
