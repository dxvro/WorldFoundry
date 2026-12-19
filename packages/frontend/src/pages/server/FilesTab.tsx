import { RotateCcw, Save } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Dialog } from '../../components/Dialog';
import { Button, ErrorNotice, LoadingBlock, Notice, Section, cx } from '../../components/ui';
import { arkCatalog } from '../../games/arkSettings';
import { useI18n } from '../../i18n';
import { configFilesApi } from '../../lib/endpoints';
import { forTextarea, fromTextarea } from '../../lib/ini';
import { useLeaveGuard } from '../../lib/router';
import type { RuntimeStatus, ServerView } from '../../lib/types';
import { useQuery } from '../../lib/useQuery';
import { useResetOnChange } from '../../lib/useResetOnChange';
import { ArkFileForm } from './ArkFileForm';
import { TextEditor } from './TextEditor';

const isActive = (status: RuntimeStatus): boolean => status.state === 'preparing' || status.state === 'starting' || status.state === 'online' || status.state === 'stopping';

// The settings files of a game as plain text, edited while the server is stopped. Files with a catalog of their settings
// can also be edited as a form; both views work on the same text.
export function FilesTab({ server, status }: { server: ServerView; status: RuntimeStatus }): ReactNode {
  const { t } = useI18n();
  const f = t.zomboidFiles;
  const files = useQuery((signal) => configFilesApi.list(server.id, signal), [server.id]);
  const [key, setKey] = useState<string | null>(null);
  const current = key ?? files.data?.[0]?.key ?? null;
  const content = useQuery((signal) => (current === null ? Promise.resolve(null) : configFilesApi.read(server.id, current, signal)), [server.id, current], current !== null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // what happens once the user agrees to lose the changes: another file, another page
  const [leaving, setLeaving] = useState<{ go: () => void } | null>(null);
  const [view, setView] = useState<'form' | 'text'>('form');
  const catalog = useMemo(() => (current === null ? null : arkCatalog(server.game, current)), [server.game, current]);
  const locked = isActive(status);
  const original = content.data?.text ?? '';
  const dirty = content.data !== undefined && content.data !== null && text !== original;

  useResetOnChange(content.data, () => setText(content.data?.text ?? ''));

  // another file: earlier messages belong to the old one
  useEffect(() => {
    setSaved(false);
    setError(null);
  }, [current]);

  useLeaveGuard(dirty, (proceed) => setLeaving({ go: proceed }));

  const save = async (): Promise<void> => {
    if (current === null || busy || locked || !dirty) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      content.setData(await configFilesApi.write(server.id, current, text));
      files.reload();
      setSaved(true);
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };

  if (files.error !== null) return <ErrorNotice error={files.error} action={<Button size="sm" onClick={files.reload}>{t.common.retry}</Button>} />;
  if (files.data === undefined) return <LoadingBlock />;
  const info = files.data.find((file) => file.key === current) ?? null;

  const isForm = catalog !== null && view === 'form';
  const change = (next: string): void => {
    setText(next);
    setSaved(false);
  };
  const views =
    catalog === null ? null : (
      <div className="flex gap-2" role="group" aria-label={t.arkSettings.view.label}>
        {(['form', 'text'] as const).map((name) => (
          <button key={name} type="button" aria-pressed={view === name} className={cx('btn btn-sm', view === name && 'btn-primary')} onClick={() => setView(name)}>
            {t.arkSettings.view[name]}
          </button>
        ))}
      </div>
    );

  return (
    <div className="space-y-4">
      {locked ? <Notice tone="warn">{f.stopFirst}</Notice> : null}
      <div className="flex flex-wrap gap-2" role="tablist" aria-label={f.pick}>
        {files.data.map((file) => (
          <button
            key={file.key}
            type="button"
            role="tab"
            aria-selected={file.key === current}
            className={cx('btn btn-sm', file.key === current && 'btn-primary')}
            onClick={() => {
              if (file.key === current) return;
              if (dirty) setLeaving({ go: () => setKey(file.key) });
              else setKey(file.key);
            }}
          >
            {file.label}
          </button>
        ))}
      </div>
      {info === null ? null : (
        <Section title={info.label} description={info.description} action={views}>
          <div className="space-y-3">
            <p className="hint">
              <code className="num">{info.path}</code>
            </p>
            {info.exists ? null : <Notice tone="info">{catalog === null ? f.notYet : t.arkSettings.missing[catalog.file]}</Notice>}
            {info.key === 'ini' ? <p className="hint">{f.portsNote}</p> : null}
            {content.error !== null ? <ErrorNotice error={content.error} /> : content.data === undefined ? <LoadingBlock /> : isForm ? null : (
              <TextEditor
                key={info.key}
                label={f.editorLabel(info.label)}
                value={catalog === null ? text : forTextarea(text)}
                // text typed while the file is being saved would be replaced by the answer
                readOnly={locked || busy}
                onChange={(next) => change(catalog === null ? next : fromTextarea(next, original))}
                onSave={() => void save()}
              />
            )}
            {isForm ? null : (
              <>
                {error === null ? null : <ErrorNotice error={error} />}
                {saved ? <Notice tone="success">{f.saved}</Notice> : null}
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="primary" icon={Save} loading={busy} disabled={!dirty || locked} onClick={() => void save()}>
                    {f.save}
                  </Button>
                  <Button variant="ghost" icon={RotateCcw} disabled={!dirty || busy} onClick={() => setText(original)}>
                    {f.revert}
                  </Button>
                  {dirty ? <span className="chip chip-warn">{f.unsaved}</span> : null}
                </div>
              </>
            )}
          </div>
        </Section>
      )}
      {isForm && content.data !== undefined && content.data !== null ? (
        <ArkFileForm
          key={current}
          catalog={catalog}
          text={text}
          original={original}
          disabled={locked || busy}
          saving={busy}
          saved={saved}
          error={error}
          onChange={change}
          onSave={() => void save()}
          onDiscard={() => {
            change(original);
            setError(null);
          }}
        />
      ) : null}
      <Dialog
        open={leaving !== null}
        title={f.leave.title}
        onClose={() => setLeaving(null)}
        footer={
          <>
            <Button onClick={() => setLeaving(null)}>{f.leave.stay}</Button>
            <Button
              variant="danger-solid"
              onClick={() => {
                setText(original);
                setLeaving(null);
                leaving?.go();
              }}
            >
              {f.leave.discard}
            </Button>
          </>
        }
      >
        <p>{f.leave.text(info?.label ?? '')}</p>
      </Dialog>
    </div>
  );
}
