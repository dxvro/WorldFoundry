import { Database, FolderSearch, HardDrive, RefreshCw } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { backupTargetApi } from '../lib/endpoints';
import { formatBytes, formatDateTime } from '../lib/format';
import type { BackupTargetView } from '../lib/types';
import { useQuery } from '../lib/useQuery';
import { BackupCheckSection } from './BackupCheckSettings';
import { RemoteCopiesDialog } from './RemoteCopiesDialog';
import { Button, ErrorNotice, Field, LoadingBlock, Notice, Section, Toggle } from './ui';

type Kind = 'directory' | 'rclone';

// System > Backup copies: a second place for every backup, and the daily copy of the database
export function BackupTargetSection(): ReactNode {
  return (
    <>
      <BackupCheckSection />
      <CopiesSection />
    </>
  );
}

function CopiesSection(): ReactNode {
  const { t } = useI18n();
  const b = t.backups.target;
  const query = useQuery((signal) => backupTargetApi.get(signal), []);
  const view = query.data;
  const [kind, setKind] = useState<Kind>('directory');
  const [target, setTarget] = useState('');
  const [keepText, setKeepText] = useState('14');
  const [database, setDatabase] = useState(true);
  const [busy, setBusy] = useState<'save' | 'remove' | 'sync' | 'database' | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [message, setMessage] = useState<string | null>(null);

  const [browsing, setBrowsing] = useState(false);

  const stored = view?.target ?? null;
  const storedKey = JSON.stringify(stored);
  useEffect(() => {
    const value = JSON.parse(storedKey) as BackupTargetView['target'];
    if (value === null) return;
    setKind(value.kind);
    setTarget(value.target);
    setKeepText(String(value.keepLast));
    setDatabase(value.database);
  }, [storedKey]);

  const keepLast = /^\d{1,3}$/.test(keepText.trim()) && Number(keepText) >= 1 && Number(keepText) <= 365 ? Number(keepText) : null;
  const dirty = stored === null || stored.kind !== kind || stored.target !== target.trim() || stored.keepLast !== keepLast || stored.database !== database;

  const run = async (what: NonNullable<typeof busy>, action: () => Promise<string | null>): Promise<void> => {
    setBusy(what);
    setError(null);
    setMessage(null);
    try {
      setMessage(await action());
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(null);
    }
  };

  const save = (event: FormEvent): void => {
    event.preventDefault();
    if (keepLast === null || target.trim() === '') return;
    void run('save', async () => {
      query.setData(await backupTargetApi.set({ kind, target: target.trim(), keepLast, database }));
      return t.config.saved;
    });
  };

  if (view === undefined) {
    return <Section title={b.title} description={b.intro}>{query.error === null ? <LoadingBlock label={t.common.loading} /> : <ErrorNotice error={query.error} />}</Section>;
  }

  const db = view.database;
  return (
    <Section
      title={b.title}
      description={b.intro}
      action={<Button size="sm" iconOnly icon={RefreshCw} aria-label={t.activity.refresh} disabled={query.loading} onClick={() => query.reload()} />}
    >
      <div className="space-y-5">
        {stored === null ? (
          <p className="hint">{b.off}</p>
        ) : (
          <div className="space-y-1">
            {view.status.reachable === true ? <Notice tone="success">{b.reachable}</Notice> : <Notice tone="warn">{b.unreachable(view.status.error ?? '')}</Notice>}
            <p className="hint">{b.counts(view.copies.copied, view.copies.pending, view.copies.failed)}</p>
          </div>
        )}

        <form className="space-y-4" noValidate onSubmit={save}>
          <fieldset className="space-y-2">
            <legend className="label">{b.kind}</legend>
            {(['directory', 'rclone'] as const).map((option) => (
              <label key={option} className="flex cursor-pointer items-center gap-2">
                <input type="radio" name="backup-target-kind" checked={kind === option} onChange={() => setKind(option)} />
                {b.kinds[option]}
              </label>
            ))}
          </fieldset>
          {kind === 'rclone' ? <p className="hint">{view.rclone === null ? b.rcloneMissing : b.rcloneFound(view.rclone)}</p> : null}
          <Field label={kind === 'directory' ? b.folder : b.remote} hint={kind === 'directory' ? b.folderHint : b.remoteHint}>
            {(props) => <input {...props} className="input w-full max-w-xl" spellCheck={false} value={target} onChange={(event) => setTarget(event.target.value)} />}
          </Field>
          <Field label={b.keep} hint={b.keepHint} {...(keepLast === null ? { error: b.invalid } : {})}>
            {(props) => <input {...props} inputMode="numeric" className="input num w-28" value={keepText} onChange={(event) => setKeepText(event.target.value)} />}
          </Field>
          <Toggle checked={database} onChange={setDatabase} label={b.database} />
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" variant="primary" icon={HardDrive} loading={busy === 'save'} disabled={busy !== null || !dirty || keepLast === null || target.trim() === ''}>
              {b.save}
            </Button>
            {stored === null ? null : (
              <>
                <Button
                  loading={busy === 'sync'}
                  disabled={busy !== null}
                  onClick={() =>
                    void run('sync', async () => {
                      const { queued } = await backupTargetApi.sync();
                      query.reload();
                      return b.queued(queued);
                    })
                  }
                >
                  {b.syncNow}
                </Button>
                <Button icon={FolderSearch} onClick={() => setBrowsing(true)}>
                  {t.backups.copies.browse}
                </Button>
                <Button
                  variant="danger"
                  title={b.removeHint}
                  loading={busy === 'remove'}
                  disabled={busy !== null}
                  onClick={() =>
                    void run('remove', async () => {
                      query.setData(await backupTargetApi.remove());
                      setTarget('');
                      return null;
                    })
                  }
                >
                  {b.remove}
                </Button>
              </>
            )}
          </div>
          {message === null ? null : <p className="hint">{message}</p>}
          {error === null ? null : <ErrorNotice error={error} />}
        </form>

        <div className="space-y-2 border-t border-line pt-4">
          <p className="flex items-center gap-2 font-medium">
            <Database aria-hidden className="size-4 text-dim" />
            {b.databaseTitle}
          </p>
          <p className="hint">{db.lastAt === null ? b.databaseNever : b.databaseLast(formatDateTime(db.lastAt))}</p>
          {db.lastError === null ? null : <p className="text-sm text-warn">{b.databaseFailed(db.lastError)}</p>}
          {db.lastCopied === true ? <p className="hint">{b.databaseCopied}</p> : null}
          <p className="hint break-all">
            {b.databaseFolder(db.directory)}
            {db.files.length === 0 ? '' : ` · ${db.files.length} × ${formatBytes(db.files[0]?.sizeBytes ?? 0)}`}
          </p>
          <Button
            size="sm"
            loading={busy === 'database'}
            disabled={busy !== null}
            onClick={() =>
              void run('database', async () => {
                await backupTargetApi.databaseNow();
                query.reload();
                return null;
              })
            }
          >
            {b.databaseNow}
          </Button>
        </div>
      </div>
      <RemoteCopiesDialog open={browsing} onClose={() => setBrowsing(false)} />
    </Section>
  );
}
