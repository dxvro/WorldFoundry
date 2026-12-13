import { RotateCcw, Save } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Dialog } from '../../components/Dialog';
import { Button, ErrorNotice, LoadingBlock, Notice, Section, cx } from '../../components/ui';
import { useI18n } from '../../i18n';
import { configFilesApi } from '../../lib/endpoints';
import { useLeaveGuard } from '../../lib/router';
import type { RuntimeStatus, ServerView } from '../../lib/types';
import { useQuery } from '../../lib/useQuery';
import { TextEditor } from './TextEditor';

const isActive = (status: RuntimeStatus): boolean => status.state === 'preparing' || status.state === 'starting' || status.state === 'online' || status.state === 'stopping';

// The settings files of a game as plain text, edited while the server is stopped.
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
  const locked = isActive(status);
  const original = content.data?.text ?? '';
  const dirty = content.data !== undefined && content.data !== null && text !== original;

  useEffect(() => {
    setText(content.data?.text ?? '');
  }, [content.data]);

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
        <Section title={info.label} description={info.description}>
          <div className="space-y-3">
            <p className="hint">
              <code className="num">{info.path}</code>
            </p>
            {info.exists ? null : <Notice tone="info">{f.notYet}</Notice>}
            {info.key === 'ini' ? <p className="hint">{f.portsNote}</p> : null}
            {content.error !== null ? <ErrorNotice error={content.error} /> : content.data === undefined ? <LoadingBlock /> : (
              <TextEditor
                key={info.key}
                label={f.editorLabel(info.label)}
                value={text}
                // text typed while the file is being saved would be replaced by the answer
                readOnly={locked || busy}
                onChange={(next) => {
                  setText(next);
                  setSaved(false);
                }}
                onSave={() => void save()}
              />
            )}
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
          </div>
        </Section>
      )}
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
