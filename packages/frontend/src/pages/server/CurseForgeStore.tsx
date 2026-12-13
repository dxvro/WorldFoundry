import { ChevronLeft, ChevronRight, Download, ExternalLink, Filter, Search } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { ProjectIcon } from '../../components/ProjectIcon';
import { LOADER_LABEL } from '../../components/status';
import { Button, EmptyState, ErrorNotice, Field, LoadingBlock, Notice, cx } from '../../components/ui';
import { useI18n } from '../../i18n';
import { curseforgeApi } from '../../lib/endpoints';
import { formatCompact, plural } from '../../lib/format';
import { safeHref } from '../../lib/markdown';
import { Link, systemPath } from '../../lib/router';
import type { ModView, ServerView } from '../../lib/types';
import { useDebounced } from '../../lib/useDebounced';
import { useQuery } from '../../lib/useQuery';
import { contentNames } from './contentNames';
import { PAGE_SIZE } from './modShared';

// CurseForge search and install for Minecraft. Needs the user's own API key (System > Integrations).
export function CurseForgeStore({ server, locked }: { server: ServerView; locked: boolean }): ReactNode {
  const { t } = useI18n();
  const names = contentNames(server);
  const [text, setText] = useState('');
  const [offset, setOffset] = useState(0);
  const query = useDebounced(text.trim(), 350);
  const [installing, setInstalling] = useState<number | null>(null);
  const [installError, setInstallError] = useState<unknown>(null);
  const [lastInstall, setLastInstall] = useState<ModView[] | null>(null);
  const [installedNow, setInstalledNow] = useState<Set<number>>(new Set());

  const status = useQuery((signal) => curseforgeApi.status(signal), []);
  const configured = status.data?.configured === true;

  useEffect(() => setOffset(0), [query]);

  const results = useQuery((signal) => curseforgeApi.search(server.id, query, offset, signal), [server.id, query, offset], configured);

  if (status.loading) return <LoadingBlock />;
  if (status.error !== null)
    return (
      <ErrorNotice
        error={status.error}
        title={t.curseforge.settings.loadFailed}
        action={
          <Button size="sm" onClick={status.reload}>
            {t.common.retry}
          </Button>
        }
      />
    );
  if (!configured) {
    return (
      <Notice
        tone="info"
        title={t.curseforge.store.notConfiguredTitle}
        action={
          <Link to={systemPath('integrations')} className="link-btn">
            {t.curseforge.store.openSystem}
          </Link>
        }
      >
        {t.curseforge.store.notConfiguredBody}
      </Notice>
    );
  }

  const install = async (modId: number): Promise<void> => {
    setInstalling(modId);
    setInstallError(null);
    setLastInstall(null);
    try {
      const result = await curseforgeApi.install(server.id, modId);
      setLastInstall(result.installed);
      setInstalledNow((current) => new Set([...current, modId]));
    } catch (cause) {
      setInstallError(cause);
    } finally {
      setInstalling(null);
    }
  };

  const total = Math.min(results.data?.total ?? 0, 10_000);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.floor(offset / PAGE_SIZE) + 1;

  return (
    <div className="space-y-4">
      <form role="search" onSubmit={(event) => event.preventDefault()}>
        <Field label={t.store.search.label(names.plural)}>
          {(props) => (
            <div className="relative">
              <Search aria-hidden className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-faint" />
              <input
                {...props}
                type="search"
                className="input pl-9"
                value={text}
                placeholder={t.store.search.placeholder}
                onChange={(event) => setText(event.target.value)}
              />
            </div>
          )}
        </Field>
      </form>

      {installError === null ? null : <ErrorNotice error={installError} title={t.store.result.installFailed(names.singular)} />}
      {lastInstall === null ? null : (
        <Notice tone="success" title={t.store.result.installed(plural(lastInstall.length, t.store.result.fileOne, t.store.result.fileMany))}>
          <p>
            {t.curseforge.store.installed(lastInstall.map((mod) => (mod.versionNumber === null ? mod.name : `${mod.name} ${mod.versionNumber}`)).join(', '))}
          </p>
        </Notice>
      )}

      <div aria-live="polite">
        {results.loading ? (
          <LoadingBlock label={t.store.search.loading} />
        ) : results.error !== null ? (
          <ErrorNotice
            error={results.error}
            title={t.store.search.failed}
            action={
              <Button size="sm" onClick={results.reload}>
                {t.common.retry}
              </Button>
            }
          />
        ) : results.data === undefined || results.data.hits.length === 0 ? (
          <EmptyState icon={Filter} title={t.store.search.noHitsTitle}>
            <p>{t.store.search.noHitsBody(server.mcVersion, server.loader === 'paper' ? t.store.paperLoaders : LOADER_LABEL[server.loader])}</p>
          </EmptyState>
        ) : (
          <>
            <p className="num hint mb-2">{plural(results.data.total, t.store.search.hitOne, t.store.search.hitMany)}</p>
            <ul className="space-y-2">
              {results.data.hits.map((hit) => {
                const installed = hit.installed || installedNow.has(hit.id);
                const website = hit.websiteUrl === null ? null : safeHref(hit.websiteUrl);
                return (
                  <li key={hit.id} className="panel flex flex-wrap gap-3 p-3 sm:flex-nowrap">
                    <ProjectIcon url={hit.iconUrl} title={hit.name} />
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="flex flex-wrap items-baseline gap-x-2">
                        <span className="font-semibold">{hit.name}</span>
                        {hit.author === null ? null : <span className="text-sm text-dim">{t.store.hit.by(hit.author)}</span>}
                      </p>
                      <p className="line-clamp-2 text-dim">{hit.summary}</p>
                      <p className="flex flex-wrap items-center gap-1.5">
                        <span className="num chip">
                          <Download aria-hidden className="size-3" />
                          {formatCompact(hit.downloads)}
                        </span>
                        {website === null ? null : (
                          <a href={website} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-sm">
                            {t.curseforge.store.openWebsite}
                            <ExternalLink aria-hidden className="size-3" />
                          </a>
                        )}
                      </p>
                    </div>
                    <div className="flex w-full items-center sm:w-auto sm:items-start">
                      {installed ? (
                        <span className="chip chip-ok" aria-label={t.store.hit.installedLabel(hit.name)}>
                          {t.store.hit.installed}
                        </span>
                      ) : !hit.downloadable ? (
                        <span className="chip chip-warn" aria-label={t.curseforge.store.blockedLabel(hit.name)}>
                          {t.curseforge.store.blocked}
                        </span>
                      ) : (
                        <Button
                          variant="primary"
                          size="sm"
                          icon={Download}
                          className="w-full sm:w-auto"
                          loading={installing === hit.id}
                          disabled={locked || installing !== null}
                          title={locked ? t.store.locked.buttonTitle : undefined}
                          aria-label={t.store.hit.installLabel(hit.name)}
                          onClick={() => void install(hit.id)}
                        >
                          {t.store.hit.install}
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
            <nav aria-label={t.store.pager.label} className={cx('mt-4 flex items-center justify-between gap-3', pages === 1 && 'hidden')}>
              <Button icon={ChevronLeft} disabled={page <= 1} onClick={() => setOffset((value) => Math.max(0, value - PAGE_SIZE))}>
                {t.store.pager.previous}
              </Button>
              <span className="num text-dim">{t.store.pager.page(page, pages)}</span>
              <Button disabled={page >= pages} onClick={() => setOffset((value) => value + PAGE_SIZE)}>
                {t.store.pager.next}
                <ChevronRight aria-hidden className="size-4" />
              </Button>
            </nav>
          </>
        )}
      </div>
    </div>
  );
}
