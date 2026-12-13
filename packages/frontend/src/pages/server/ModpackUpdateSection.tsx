import { ArrowUpCircle, Search } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { ProjectIcon } from '../../components/ProjectIcon';
import { LOADER_LABEL } from '../../components/status';
import { Button, ErrorNotice, Field, LoadingBlock, Notice, ProgressBar, Section } from '../../components/ui';
import { renderOptionalRef, useI18n } from '../../i18n';
import { serversApi } from '../../lib/endpoints';
import type {
  Loader,
  ModpackModChange,
  ModpackRef,
  ModpackUpdateJob,
  ModpackUpdatePreview,
  RuntimeStatus,
  ServerView,
} from '../../lib/types';
import { useQuery } from '../../lib/useQuery';
import { useLive } from '../../live/LiveProvider';

const POLL_MS = 1500;
const LOADER_NAMES: Record<string, string> = { fabric: 'Fabric', forge: 'Forge', neoforge: 'NeoForge', quilt: 'Quilt', vanilla: 'Vanilla' };
const loaderNames = (loaders: readonly string[]): string => loaders.map((loader) => LOADER_NAMES[loader] ?? loader).join(', ');
const runtimeLabel = (loader: Loader, loaderVersion: string | null, mcVersion: string): string =>
  `${LOADER_LABEL[loader]}${loaderVersion === null ? '' : ` ${loaderVersion}`} · ${mcVersion}`;

// Updating a server created from a Modrinth modpack: version list, three-way preview, progress and result.
export function ModpackUpdateSection({
  server,
  modpack,
  status,
}: {
  server: ServerView;
  modpack: ModpackRef;
  status: RuntimeStatus;
}): ReactNode {
  const { t } = useI18n();
  const m = t.config.modpack;
  const v = t.config.version;
  const { refresh } = useLive();

  const versions = useQuery((signal) => serversApi.modpackVersions(server.id, signal), [server.id, modpack.versionId]);
  const [target, setTarget] = useState('');
  const [preview, setPreview] = useState<ModpackUpdatePreview | null>(null);
  const [checking, setChecking] = useState(false);
  const [job, setJob] = useState<ModpackUpdateJob | null>(null);
  const [error, setError] = useState<unknown>(null);
  const running = status.state !== 'offline' && status.state !== 'crashed';

  // Default to the newest supported version when the list arrives (or clear if the selection is no longer valid).
  useEffect(() => {
    const data = versions.data;
    if (data === undefined) return;
    setTarget((current) => {
      if (current !== '' && current !== modpack.versionId && data.versions.some((entry) => entry.id === current && entry.supported)) {
        return current;
      }
      if (data.latestVersion !== null) return data.latestVersion.id;
      const other = data.versions.find((entry) => entry.supported && entry.id !== modpack.versionId);
      return other?.id ?? '';
    });
  }, [versions.data, modpack.versionId]);

  // Restore a running update job after reload or tab switch.
  useEffect(() => {
    const controller = new AbortController();
    serversApi.modpackJob(server.id, controller.signal).then(
      (found) => {
        if (found?.status === 'running') setJob(found);
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [server.id]);

  // Poll only while an update job is actively running.
  const reloadVersions = versions.reload;
  useEffect(() => {
    if (job?.status !== 'running') return;
    const timer = setInterval(() => {
      serversApi.modpackJob(server.id).then(
        (next) => {
          if (next === null) return;
          setJob(next);
          if (next.status !== 'running') {
            void refresh();
            if (next.status === 'done') reloadVersions();
          }
        },
        () => undefined,
      );
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [job?.status, server.id, refresh, reloadVersions]);

  const check = async (): Promise<void> => {
    if (target === '' || target === modpack.versionId) return;
    setChecking(true);
    setError(null);
    setPreview(null);
    setJob(null);
    try {
      setPreview(await serversApi.modpackPreview(server.id, target));
    } catch (cause) {
      setError(cause);
    } finally {
      setChecking(false);
    }
  };

  const start = async (): Promise<void> => {
    if (preview === null) return;
    setError(null);
    try {
      const started = await serversApi.modpackUpdate(server.id, preview.toVersionId);
      setJob(started);
      setPreview(null);
    } catch (cause) {
      setError(cause);
    }
  };

  const list = versions.data?.versions ?? [];
  const hasNewer = versions.data?.hasNewer === true;
  const hasOtherSupported = list.some((entry) => entry.supported && entry.id !== modpack.versionId);
  const downgrade = preview?.worldOrder === 'newer';
  const blocked = downgrade || running || job?.status === 'running';

  return (
    <Section title={m.title} description={m.description}>
      <div className="space-y-4">
        <div className="flex items-center gap-3 rounded-lg border border-line bg-canvas p-3">
          <ProjectIcon url={modpack.iconUrl} title={modpack.title} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-ink">{modpack.title}</span>
              {hasNewer ? <span className="chip chip-ok">{m.newerBadge}</span> : null}
            </div>
            <p className="hint num">{m.installedVersion(modpack.versionNumber)}</p>
            <p className="hint num">{m.runtimeSummary(LOADER_LABEL[server.loader], server.mcVersion)}</p>
          </div>
        </div>

        {versions.loading && versions.data === undefined ? (
          <LoadingBlock label={m.loading} />
        ) : versions.error !== null ? (
          <ErrorNotice
            error={versions.error}
            title={m.loadFailed}
            action={
              <Button size="sm" onClick={versions.reload}>
                {t.common.retry}
              </Button>
            }
          />
        ) : !hasOtherSupported ? (
          <p className="hint">{m.noOtherVersions}</p>
        ) : (
          <div className="flex flex-wrap items-end gap-3">
            <Field label={m.target}>
              {(props) => (
                <select
                  {...props}
                  className="input min-w-72"
                  value={target}
                  disabled={job?.status === 'running'}
                  onChange={(event) => {
                    setTarget(event.target.value);
                    setPreview(null);
                  }}
                >
                  <option value="">{m.choose}</option>
                  {list.map((entry) => {
                    const installed = entry.id === modpack.versionId;
                    return (
                      <option key={entry.id} value={entry.id} disabled={!entry.supported || installed}>
                        {entry.versionNumber} ({entry.versionType}) · {loaderNames(entry.loaders)} · {entry.gameVersions.join(', ')}
                        {installed ? m.installedSuffix : ''}
                        {entry.supported ? '' : m.unsupportedSuffix}
                      </option>
                    );
                  })}
                </select>
              )}
            </Field>
            <Button
              icon={Search}
              loading={checking}
              disabled={target === '' || target === modpack.versionId || job?.status === 'running'}
              onClick={() => void check()}
            >
              {checking ? m.checking : m.check}
            </Button>
          </div>
        )}

        {preview === null ? null : (
          <div className="space-y-4">
            <PreviewDetails preview={preview} />
            {downgrade ? null : (
              <>
                {running ? <Notice tone="warn">{v.stopFirst}</Notice> : null}
                <Button variant="primary" icon={ArrowUpCircle} disabled={blocked} onClick={() => void start()}>
                  {m.start(preview.toVersionNumber)}
                </Button>
              </>
            )}
          </div>
        )}

        {job === null ? null : <ModpackJobStatus job={job} />}
        {error === null ? null : <ErrorNotice error={error} />}
      </div>
    </Section>
  );
}

function ModChangeList({ title, items }: { title: string; items: readonly ModpackModChange[] }): ReactNode {
  const { t } = useI18n();
  const m = t.config.modpack;
  if (items.length === 0) return null;
  return (
    <div className="space-y-1.5">
      <h3 className="text-sm font-medium">{title}</h3>
      <ul className="divide-y divide-line rounded-lg border border-line" aria-label={title}>
        {items.map((mod) => (
          <li key={`${mod.fileName}-${mod.oldFileName ?? ''}`} className="flex flex-wrap items-baseline justify-between gap-x-4 px-3 py-1.5 text-sm">
            <span className="font-medium">
              {mod.name}
              {mod.disabled ? <span className="hint ml-2">({m.staysDisabled})</span> : null}
            </span>
            <span className="hint num">{mod.oldFileName === null ? mod.fileName : `${mod.oldFileName} → ${mod.fileName}`}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function PreviewDetails({ preview }: { preview: ModpackUpdatePreview }): ReactNode {
  const { t } = useI18n();
  const m = t.config.modpack;
  const w = t.config.version.world;
  const fromRuntime = runtimeLabel(preview.currentLoader, preview.currentLoaderVersion, preview.currentMcVersion);
  const toRuntime = runtimeLabel(preview.targetLoader, preview.targetLoaderVersion, preview.targetMcVersion);
  const hasModChanges =
    preview.modsAdded.length + preview.modsUpdated.length + preview.modsRemoved.length + preview.modsSkippedRemovedByUser.length > 0;
  const hasFileChanges = preview.filesToAdd + preview.filesToReplace + preview.filesToRemove + preview.keptUserFiles.length > 0;

  return (
    <div className="space-y-3 rounded-lg border border-line-strong bg-canvas p-4">
      <p className="text-sm font-medium">
        {preview.loaderChanged ? m.loaderChange(fromRuntime, toRuntime) : m.loaderUnchanged(fromRuntime)}
      </p>
      {preview.rebuiltManifest ? <p className="hint">{m.rebuiltManifest}</p> : null}

      {preview.worldOrder === 'newer' ? (
        <Notice tone="error" title={w.newerTitle}>
          {w.newer(preview.worldVersion ?? '?', preview.targetMcVersion)}
        </Notice>
      ) : preview.loaderChanged && preview.worldOrder === 'older' ? (
        <Notice>{w.older(preview.worldVersion ?? '?', preview.targetMcVersion)}</Notice>
      ) : null}

      {preview.worldOrder === 'newer' ? null : (
        <>
          <ModChangeList title={m.modsAdded(preview.modsAdded.length)} items={preview.modsAdded} />
          <ModChangeList title={m.modsUpdated(preview.modsUpdated.length)} items={preview.modsUpdated} />
          <ModChangeList title={m.modsRemoved(preview.modsRemoved.length)} items={preview.modsRemoved} />
          <ModChangeList title={m.modsSkippedRemoved(preview.modsSkippedRemovedByUser.length)} items={preview.modsSkippedRemovedByUser} />

          {preview.keptUserFiles.length === 0 ? null : (
            <div className="space-y-1.5">
              <h3 className="text-sm font-medium">{m.keptUserFiles(preview.keptUserFiles.length)}</h3>
              <ul className="divide-y divide-line rounded-lg border border-line" aria-label={m.keptUserFiles(preview.keptUserFiles.length)}>
                {preview.keptUserFiles.map((file) => (
                  <li key={file.path} className="flex flex-wrap items-baseline justify-between gap-x-4 px-3 py-1.5 text-sm">
                    <code className="num">{file.path}</code>
                    {file.writesNew ? <span className="hint num">{m.writesNew(file.path)}</span> : null}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {!hasModChanges && !hasFileChanges && !preview.loaderChanged ? <p className="hint">{m.noChanges}</p> : null}
        </>
      )}
    </div>
  );
}

function ModpackJobStatus({ job }: { job: ModpackUpdateJob }): ReactNode {
  const { t } = useI18n();
  const m = t.config.modpack;
  if (job.status === 'running') {
    const progress = job.phase === 'download' ? job.progress : null;
    const percent = progress !== null ? Math.round((progress.done / Math.max(1, progress.total)) * 100) : null;
    const label = progress !== null ? m.phase.downloadProgress(progress.done, progress.total) : m.phase[job.phase];
    return (
      <div className="space-y-1.5">
        <ProgressBar percent={percent} label={label} />
        <p className="hint num">{label}</p>
      </div>
    );
  }
  if (job.status === 'failed') {
    return (
      <Notice tone="error" title={job.rolledBack ? m.rolledBackTitle : m.failedTitle}>
        {renderOptionalRef(job.errorRef, t, job.error) ?? t.common.unknownError}
      </Notice>
    );
  }
  const result = job.result;
  if (result === null) return null;
  return (
    <Notice tone="success" title={m.doneTitle}>
      <p>{m.doneSummary(result.fromVersionNumber, result.toVersionNumber)}</p>
      {result.modsAdded.length === 0 ? null : (
        <p className="mt-1 text-sm">
          {m.modsAdded(result.modsAdded.length)}: {result.modsAdded.map((entry) => entry.name).join(', ')}
        </p>
      )}
      {result.modsUpdated.length === 0 ? null : (
        <p className="mt-1 text-sm">
          {m.modsUpdated(result.modsUpdated.length)}: {result.modsUpdated.map((entry) => entry.name).join(', ')}
        </p>
      )}
      {result.modsRemoved.length === 0 ? null : (
        <p className="mt-1 text-sm">
          {m.modsRemoved(result.modsRemoved.length)}: {result.modsRemoved.map((entry) => entry.name).join(', ')}
        </p>
      )}
      {result.modsSkippedRemovedByUser.length === 0 ? null : (
        <p className="mt-1 text-sm">
          {m.modsSkippedRemoved(result.modsSkippedRemovedByUser.length)}: {result.modsSkippedRemovedByUser.map((entry) => entry.name).join(', ')}
        </p>
      )}
      {result.newFiles.length === 0 ? null : (
        <div className="mt-2 space-y-1">
          <p className="font-medium text-ink">{m.newFilesTitle}</p>
          <p className="text-sm">{m.newFilesHint}</p>
          <ul className="list-disc pl-5 text-sm" aria-label={m.newFilesTitle}>
            {result.newFiles.map((file) => (
              <li key={file}>
                <code className="num">{file}</code>
              </li>
            ))}
          </ul>
        </div>
      )}
      {result.warnings.length === 0 ? null : (
        <ul className="mt-2 list-disc pl-5 text-sm">
          {result.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      )}
    </Notice>
  );
}
