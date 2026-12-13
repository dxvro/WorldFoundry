import { ArrowUpCircle, Search } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useAuth } from '../../auth/AuthProvider';
import { Button, ErrorNotice, Field, LoadingBlock, Notice, ProgressBar, Section } from '../../components/ui';
import { useI18n } from '../../i18n';
import { serversApi, systemApi } from '../../lib/endpoints';
import { Link, serverPath } from '../../lib/router';
import type { ModCompatibility, RuntimeStatus, ServerView, VersionChangeMode, VersionChangePreview, VersionJob } from '../../lib/types';
import { useQuery } from '../../lib/useQuery';
import { useLive } from '../../live/LiveProvider';
import { ModpackUpdateSection } from './ModpackUpdateSection';

const POLL_MS = 1500;

// Moving a Minecraft server to another version, or updating its Modrinth modpack
export function VersionChangeSection({ server, status }: { server: ServerView; status: RuntimeStatus }): ReactNode {
  if (server.modpack !== null) {
    return <ModpackUpdateSection server={server} modpack={server.modpack} status={status} />;
  }
  return <PlainVersionChangeSection server={server} status={status} />;
}

function PlainVersionChangeSection({ server, status }: { server: ServerView; status: RuntimeStatus }): ReactNode {
  const { t } = useI18n();
  const v = t.config.version;
  // creating a copy creates a new server: only the owner may do that
  const { isOwner } = useAuth();
  const { refresh } = useLive();
  const versions = useQuery((signal) => systemApi.mcVersions(server.loader, false, signal), [server.loader]);
  const [target, setTarget] = useState('');
  const [preview, setPreview] = useState<VersionChangePreview | null>(null);
  const [checking, setChecking] = useState(false);
  const [mode, setMode] = useState<VersionChangeMode>('in-place');
  const [name, setName] = useState('');
  const [job, setJob] = useState<VersionJob | null>(null);
  const [error, setError] = useState<unknown>(null);
  const running = status.state !== 'offline' && status.state !== 'crashed';

  // the newest version is offered first; the current one only for a copy
  useEffect(() => {
    if (target !== '' || versions.data === undefined) return;
    setTarget(versions.data[0]?.id ?? '');
  }, [versions.data, target]);

  // a change that was started earlier (another tab, a reload) is shown until it ends
  useEffect(() => {
    const controller = new AbortController();
    serversApi.versionJob(server.id, controller.signal).then(
      (found) => {
        if (found?.status === 'running') setJob(found);
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [server.id]);

  useEffect(() => {
    if (job?.status !== 'running') return;
    const timer = setInterval(() => {
      serversApi.versionJob(server.id).then(
        (next) => {
          if (next === null) return;
          setJob(next);
          if (next.status !== 'running') void refresh();
        },
        () => undefined,
      );
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [job?.status, server.id, refresh]);

  const check = async (): Promise<void> => {
    setChecking(true);
    setError(null);
    setPreview(null);
    setJob(null);
    try {
      const next = await serversApi.versionPreview(server.id, target);
      setPreview(next);
      setMode(isOwner && next.mcVersion === server.mcVersion ? 'copy' : 'in-place');
      setName(`${server.name} (${next.mcVersion})`.slice(0, 60));
    } catch (cause) {
      setError(cause);
    } finally {
      setChecking(false);
    }
  };

  const effectiveMode: VersionChangeMode = isOwner ? mode : 'in-place';

  const start = async (): Promise<void> => {
    if (preview === null) return;
    setError(null);
    try {
      const started = await serversApi.changeVersion(server.id, {
        mcVersion: preview.mcVersion,
        mode: effectiveMode,
        ...(effectiveMode === 'copy' && name.trim() !== '' ? { name: name.trim() } : {}),
      });
      setJob(started);
      setPreview(null);
    } catch (cause) {
      setError(cause);
    }
  };

  const downgrade = preview?.worldOrder === 'newer';
  const sameVersion = preview !== null && preview.mcVersion === server.mcVersion;
  const blocked = downgrade || running || (sameVersion && effectiveMode === 'in-place') || (effectiveMode === 'copy' && name.trim() === '');

  return (
    <Section title={v.title} description={v.description(server.mcVersion, server.loader)}>
      {versions.loading && versions.data === undefined ? (
        <LoadingBlock label={v.loading} />
      ) : versions.error !== null ? (
        <ErrorNotice error={versions.error} title={v.loadFailed} action={<Button size="sm" onClick={versions.reload}>{t.common.retry}</Button>} />
      ) : (
        <div className="flex flex-wrap items-end gap-3">
          <Field label={v.target}>
            {(props) => (
              <select
                {...props}
                className="input w-56"
                value={target}
                disabled={job?.status === 'running'}
                onChange={(event) => {
                  setTarget(event.target.value);
                  setPreview(null);
                }}
              >
                {(versions.data ?? []).map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.id}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Button icon={Search} loading={checking} disabled={target === '' || job?.status === 'running'} onClick={() => void check()}>
            {checking ? v.checking : v.check}
          </Button>
        </div>
      )}

      {preview === null ? null : (
        <div className="space-y-4">
          <WorldNotice preview={preview} />
          {downgrade ? null : (
            <>
              <ModList preview={preview} />
              {isOwner ? (
                <fieldset className="space-y-2 rounded-lg border border-line-strong bg-canvas p-3">
                  <legend className="px-1 font-medium">{v.modeLegend}</legend>
                  <label className="flex cursor-pointer items-start gap-3">
                    <input type="radio" name="version-mode" checked={effectiveMode === 'in-place'} disabled={sameVersion} onChange={() => setMode('in-place')} className="mt-1 size-5 shrink-0 accent-[var(--color-accent)]" />
                    <span>
                      {v.inPlace}
                      <span className="hint block">{v.inPlaceHint}</span>
                    </span>
                  </label>
                  <label className="flex cursor-pointer items-start gap-3">
                    <input type="radio" name="version-mode" checked={effectiveMode === 'copy'} onChange={() => setMode('copy')} className="mt-1 size-5 shrink-0 accent-[var(--color-accent)]" />
                    <span>
                      {v.copy}
                      <span className="hint block">{v.copyHint}</span>
                    </span>
                  </label>
                  {effectiveMode === 'copy' ? (
                    <Field label={v.copyName} className="pl-8">
                      {(props) => <input {...props} className="input w-72" maxLength={60} value={name} onChange={(event) => setName(event.target.value)} />}
                    </Field>
                  ) : null}
                </fieldset>
              ) : (
                <p className="hint">{v.inPlaceHint}</p>
              )}
              {running ? <Notice tone="warn">{v.stopFirst}</Notice> : null}
              <Button variant="primary" icon={ArrowUpCircle} disabled={blocked} onClick={() => void start()}>
                {effectiveMode === 'copy' ? v.startCopy(preview.mcVersion) : v.start(preview.mcVersion)}
              </Button>
            </>
          )}
        </div>
      )}

      {job === null ? null : <JobStatus job={job} />}
      {error === null ? null : <ErrorNotice error={error} />}
    </Section>
  );
}

function WorldNotice({ preview }: { preview: VersionChangePreview }): ReactNode {
  const { t } = useI18n();
  const w = t.config.version.world;
  const world = preview.worldVersion ?? '?';
  switch (preview.worldOrder) {
    case 'newer':
      return (
        <Notice tone="error" title={w.newerTitle}>
          {w.newer(world, preview.mcVersion)}
        </Notice>
      );
    case 'older':
      return <Notice>{w.older(world, preview.mcVersion)}</Notice>;
    case 'same':
      return <Notice>{w.same(preview.mcVersion)}</Notice>;
    default:
      return <Notice>{w.unknown}</Notice>;
  }
}

function ModList({ preview }: { preview: VersionChangePreview }): ReactNode {
  const { t } = useI18n();
  const v = t.config.version;
  const statusText = (mod: ModCompatibility): string => {
    switch (mod.status) {
      case 'ok':
        return v.modStatus.ok;
      case 'update':
        return v.modStatus.update(mod.newVersionNumber ?? '?');
      case 'missing':
        return v.modStatus.missing;
      case 'dependent':
        return v.modStatus.dependent(mod.requires.join(', '));
      default:
        return v.modStatus.unknown;
    }
  };
  const tone = (mod: ModCompatibility): string => (mod.status === 'missing' || mod.status === 'dependent' ? 'text-bad' : mod.status === 'unknown' ? 'text-warn' : 'text-dim');
  if (preview.mods.length === 0) return null;
  return (
    <div className="space-y-2">
      <h3 className="font-medium">{v.modsTitle}</h3>
      {preview.modrinthAvailable ? null : <Notice tone="warn">{v.modrinthDown}</Notice>}
      <ul className="divide-y divide-line rounded-lg border border-line" aria-label={v.modsTitle}>
        {preview.mods.map((mod) => (
          <li key={mod.modId} className="flex flex-wrap items-baseline justify-between gap-x-4 px-3 py-2 text-sm">
            <span className="font-medium">{mod.name}</span>
            <span className={tone(mod)}>{statusText(mod)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function JobStatus({ job }: { job: VersionJob }): ReactNode {
  const { t } = useI18n();
  const v = t.config.version;
  const { state } = useLive();
  if (job.status === 'running') return <ProgressBar percent={null} label={v.phase[job.phase]} />;
  if (job.status === 'failed') {
    return (
      <Notice tone="error" title={v.failedTitle}>
        {job.error}
      </Notice>
    );
  }
  const result = job.result;
  if (result === null) return null;
  const copyName = (state.servers ?? []).find((entry) => entry.id === result.serverId)?.name ?? '';
  return (
    <Notice tone="success" title={v.doneTitle}>
      <p>{result.mode === 'copy' ? v.doneCopy(copyName) : v.doneInPlace}</p>
      {result.mods.updated.length === 0 ? null : <p className="mt-2">{v.updated(result.mods.updated.join(', '))}</p>}
      {result.mods.disabled.length === 0 ? null : (
        <div className="mt-2">
          <p>{v.disabled}:</p>
          <ul className="list-disc pl-5">
            {result.mods.disabled.map((entry) => (
              <li key={entry.name}>{v.disabledEntry(entry.name, entry.requires.join(', '))}</li>
            ))}
          </ul>
        </div>
      )}
      {result.warnings.length === 0 ? null : (
        <ul className="mt-2 list-disc pl-5">
          {result.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      )}
      {result.mode === 'copy' ? (
        <p className="mt-2">
          <Link to={serverPath(result.serverId)}>{v.openCopy}</Link>
        </p>
      ) : null}
    </Notice>
  );
}
