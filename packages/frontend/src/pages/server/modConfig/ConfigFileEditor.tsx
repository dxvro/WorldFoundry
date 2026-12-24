import type { ModConfigText } from '@worldfoundry/backend/contract';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button, ErrorNotice, LoadingBlock, Notice, Section } from '../../../components/ui';
import { GAME_UI } from '../../../games/ui';
import { useI18n } from '../../../i18n';
import { ApiError } from '../../../lib/api';
import { modConfigsApi } from '../../../lib/endpoints';
import { forTextarea, fromTextarea } from '../../../lib/ini';
import { parseConfig, type ConfigField, type ModConfigFormat, type ParsedConfig } from '../../../lib/modConfig';
import { Link, serverPath } from '../../../lib/router';
import type { ServerView } from '../../../lib/types';
import { useQuery } from '../../../lib/useQuery';
import { SaveBar } from '../settingsForm';
import { TextEditor } from '../TextEditor';
import { ConfigForm, type FieldActions } from './ConfigForm';
import { applyValue, isGameSection, isUnsaved, openDocument, problemOf, settleValue, toFormView, toTextView, typeValue, withoutGivenUp, withStored, withText, type OpenDocument } from './document';
import { TypedValuesNotice } from './TypedValuesNotice';

interface EditorProps {
  server: ServerView;
  path: string;
  locked: boolean;
  // changes when the file on the disk can have changed
  revision: number;
  onUnsaved: (unsaved: boolean) => void;
  onSaved: () => void;
}

export function ConfigFileEditor(props: EditorProps): ReactNode {
  const { t } = useI18n();
  const { server, path } = props;
  const content = useQuery((signal) => modConfigsApi.read(server.id, path, signal), [server.id, path]);
  if (content.error !== null) return <ErrorNotice error={content.error} action={<Button size="sm" onClick={content.reload}>{t.common.retry}</Button>} />;
  if (content.data === undefined) return <LoadingBlock />;
  return <OpenFile {...props} initial={content.data} />;
}

interface Contents extends ParsedConfig {
  byId: ReadonlyMap<string, ConfigField>;
}

// The values that belong to mods. Many formats do not name the type of a value, so it is told from the value itself. The
// saved one decides (`saved`): a text field where someone enters "1" stays a text field.
function read(format: ModConfigFormat, text: string, gameSections: readonly string[], saved?: Contents): Contents {
  const parsed = parseConfig(format, text);
  const fields = parsed.fields
    .filter((field) => !isGameSection(gameSections, field.section))
    .map((field) => {
      const before = saved?.byId.get(field.id);
      return before === undefined || before.kind === field.kind ? field : { ...before, value: field.value };
    });
  return { ...parsed, fields, byId: new Map(fields.map((field) => [field.id, field])) };
}

function OpenFile({ server, path, locked, revision, onUnsaved, onSaved, initial }: EditorProps & { initial: ModConfigText }): ReactNode {
  const { t } = useI18n();
  const m = t.modSettings;
  const [doc, setDoc] = useState(() => openDocument(initial));
  const { file, text: original } = doc.base;
  const { format, gameSections } = file;
  const saved = useMemo(() => read(format, original, gameSections), [format, original, gameSections]);
  const [view, setView] = useState<'form' | 'text'>(saved.fields.length > 0 ? 'form' : 'text');
  // While someone writes in the text view, the text is not read with every letter
  const now = useMemo(() => (view === 'text' || doc.text === original ? saved : read(format, doc.text, gameSections, saved)), [view, saved, format, doc.text, original, gameSections]);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // counts what replaces the document: an answer that was asked for before that is out of date
  const replaced = useRef(0);
  const unsaved = isUnsaved(doc);
  const disabled = locked || busy;

  useEffect(() => {
    onUnsaved(unsaved);
    return () => onUnsaved(false);
  }, [unsaved, onUnsaved]);

  // The game and its mods write these files too. A newer content is only taken over while nothing is unsaved here;
  // otherwise saving finds out that the file has changed.
  const firstRevision = useRef(revision);
  useEffect(() => {
    if (firstRevision.current === revision) return;
    firstRevision.current = revision;
    const controller = new AbortController();
    const asked = replaced.current;
    modConfigsApi
      .read(server.id, path, controller.signal)
      .then((fresh) => {
        if (controller.signal.aborted || asked !== replaced.current) return;
        setDoc((current) => (isUnsaved(current) || (current.base.version === fresh.version && current.base.text === fresh.text) ? current : withStored(current, fresh)));
      })
      // the content that is shown stays; saving tells what is wrong
      .catch(() => {});
    return () => controller.abort();
  }, [revision, server.id, path]);

  const edit = (next: OpenDocument): void => {
    setDoc(next);
    setDone(false);
  };
  const changed = now.fields.filter((field) => doc.inputs.has(field.id) || field.value !== saved.byId.get(field.id)?.value);
  const blocking = now.fields.filter((field) => {
    const input = doc.inputs.get(field.id);
    return input !== undefined && (doc.refused.has(field.id) || problemOf(field, input) !== null);
  });
  // the saved field when the text differs from the saved one in no other value
  const lastChange = (field: ConfigField): ConfigField | undefined =>
    now.fields.length === saved.fields.length && changed.every((other) => other.id === field.id || other.value === saved.byId.get(other.id)?.value) ? saved.byId.get(field.id) : undefined;

  const actions: FieldActions = {
    type: (field, input) => edit(typeValue(doc, field, input)),
    settle: (field) => {
      if (doc.inputs.has(field.id)) setDoc(settleValue(doc, field, lastChange(field)));
    },
    set: (field, value) => edit(applyValue(doc, field, value, lastChange(field))),
    undo: (field) => {
      const before = saved.byId.get(field.id);
      if (before === undefined) return;
      // what is only in the field never got into the text
      edit(field.value === before.value ? typeValue(doc, field, field.value) : applyValue(doc, field, before.value, lastChange(field)));
    },
  };
  const settleAll = (): OpenDocument => now.fields.reduce((current, field) => (current.inputs.has(field.id) ? settleValue(current, field) : current), doc);

  const save = async (): Promise<void> => {
    if (disabled || !unsaved) return;
    // the text view has no fields to settle; what waits in the form is named there
    if (view === 'text' && doc.inputs.size > 0) return;
    const ready = view === 'text' ? doc : settleAll();
    setDoc(ready);
    setDone(false);
    // a value was refused, or everything typed was there already in another spelling
    if (ready.inputs.size > 0 || !isUnsaved(ready)) return;
    setBusy(true);
    setError(null);
    replaced.current++;
    try {
      const stored = await modConfigsApi.write(server.id, { path, text: ready.text, version: ready.base.version });
      setDoc((current) => withStored(current, stored));
      setDone(true);
      onSaved();
    } catch (caught) {
      setError(caught);
    } finally {
      replaced.current++;
      setBusy(false);
    }
  };

  const loadAgain = async (): Promise<void> => {
    setBusy(true);
    replaced.current++;
    try {
      setDoc(openDocument(await modConfigsApi.read(server.id, path)));
      setError(null);
    } catch (caught) {
      setError(caught);
    } finally {
      replaced.current++;
      setBusy(false);
    }
  };

  const show = (next: 'form' | 'text'): void => {
    if (next === view) return;
    setDoc(next === 'text' ? toTextView(settleAll(), now.fields) : toFormView(doc));
    setView(next);
  };

  const isGameFile = gameSections.length > 0;
  const hasFiles = GAME_UI[server.game].tabs.files !== undefined;
  const isArk = server.game === 'ark' || server.game === 'asa';
  const fileChanged = error instanceof ApiError && error.code === 'CONFIG_FILE_CHANGED';
  const problem = now.problem === null ? null : <Notice tone="warn">{m.form.damaged(now.problem.line)}</Notice>;

  return (
    <div className="space-y-4">
      <Section
        title={file.name}
        description={file.mod ?? m.files.other}
        action={
          format === 'text' ? undefined : (
            <div className="flex gap-2" role="group" aria-label={t.arkSettings.view.label}>
              {(['form', 'text'] as const).map((name) => (
                <button key={name} type="button" aria-pressed={view === name} className="btn btn-sm" disabled={busy} onClick={() => show(name)}>
                  {t.arkSettings.view[name]}
                </button>
              ))}
            </div>
          )
        }
      >
        <div className="space-y-3">
          <p className="hint">
            <code className="num [overflow-wrap:anywhere]">{file.path}</code>
          </p>
          {isGameFile ? (
            <p className="hint">
              {m.game.hidden} {hasFiles ? <Link to={serverPath(server.id, 'files')}>{m.game.link}</Link> : m.game.link}.
            </p>
          ) : null}
          {problem}
          {isGameFile && now.problem === null && now.fields.length === 0 ? <Notice title={m.game.noMods}>{isArk ? m.game.ark : undefined}</Notice> : null}
          <TypedValuesNotice doc={doc} onDismiss={() => setDoc(withoutGivenUp(doc))} />
          {view === 'text' ? (
            <TextEditor
              label={t.zomboidFiles.editorLabel(file.name)}
              value={forTextarea(doc.text)}
              // text typed while the file is being saved would be replaced by the answer
              readOnly={disabled}
              onChange={(next) => edit(withText(doc, fromTextarea(next, original)))}
              onSave={() => void save()}
            />
          ) : now.fields.length === 0 ? (
            <>
              {isGameFile || now.problem !== null ? null : <p className="text-dim">{m.form.empty}</p>}
              <Button onClick={() => show('text')}>{m.form.openText}</Button>
            </>
          ) : null}
        </div>
      </Section>
      {view === 'form' && now.fields.length > 0 ? <ConfigForm doc={doc} fields={now.fields} stored={saved.byId} textOnly={now.textOnly} disabled={disabled} actions={actions} /> : null}
      <SaveBar
        summary={unsaved && (view === 'text' || changed.length === 0) ? m.unsaved : t.world.bar.changes(view === 'text' ? 0 : changed.length)}
        hasErrors={view === 'form' && blocking.length > 0}
        canSave={unsaved && !disabled && (view === 'text' ? doc.inputs.size === 0 : blocking.length === 0)}
        canDiscard={unsaved}
        saving={busy}
        onSave={() => void save()}
        onDiscard={() => {
          edit(openDocument(doc.base));
          setError(null);
        }}
      >
        {view === 'text' && doc.inputs.size > 0 ? <p className="hint text-warn">{m.typed.saveWaits}</p> : null}
        {error === null ? null : (
          <ErrorNotice
            error={error}
            title={m.saveFailed}
            {...(fileChanged
              ? {
                  action: (
                    <div className="space-y-2">
                      <p className="text-dim">{m.loadAgainHint}</p>
                      <Button size="sm" loading={busy} onClick={() => void loadAgain()}>
                        {m.loadAgain}
                      </Button>
                    </div>
                  ),
                }
              : {})}
          />
        )}
        {done ? <Notice tone="success">{m.saved}</Notice> : null}
      </SaveBar>
    </div>
  );
}
