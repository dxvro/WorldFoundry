import { useMemo, useState, type ReactNode } from 'react';
import { Button, ErrorNotice, LoadingBlock, Notice, Section } from '../../components/ui';
import { useI18n } from '../../i18n';
import type { Dictionary } from '../../i18n';
import { ApiError } from '../../lib/api';
import { propertiesApi, serversApi } from '../../lib/endpoints';
import { isKnownPropertyKey } from '../../lib/propertyKeys';
import type { PropertiesEntriesPatch, PropertiesEntriesResult, PropertiesView, PropertyCatalogEntry, PropertyCategory, RuntimeStatus, ServerView } from '../../lib/types';
import { useQuery } from '../../lib/useQuery';
import { useResetOnChange } from '../../lib/useResetOnChange';
import { useLive } from '../../live/LiveProvider';
import { AddEntry, MAX_VALUE_LENGTH, RemovedRow, SaveBar, SettingRow, SettingsCategory, SettingsSearch, type SettingControl } from './settingsForm';

type Category = PropertyCategory | 'other';
const CATEGORY_ORDER: readonly Category[] = ['world', 'gameplay', 'players', 'network', 'advanced', 'other'];

// same limit as the backend (properties/catalog.ts)
export const PROPERTY_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export interface Row {
  key: string;
  def: PropertyCatalogEntry | undefined;
  inFile: boolean;
  // what the file says now, or the catalog default for a known key that is not in the file
  baseline: string;
  // added in this form, not in the file yet
  isNew: boolean;
}

// older servers wrote game mode and difficulty as numbers; the editor works with the names (the backend maps them back)
const NUMERIC_NAMES: Partial<Record<string, readonly string[]>> = {
  gamemode: ['survival', 'creative', 'adventure', 'spectator'],
  difficulty: ['peaceful', 'easy', 'normal', 'hard'],
};
export function normalizeValue(key: string, value: string): string {
  const names = key === 'gamemode' || key === 'difficulty' ? NUMERIC_NAMES[key] : undefined;
  if (names === undefined || !/^[0-3]$/.test(value)) return value;
  return names[Number(value)] ?? value;
}

// catalog keys in catalog order (with their default when the file has no line for them), then the unknown keys of the file, then the new ones
export function buildRows(entries: PropertiesView['entries'], catalog: readonly PropertyCatalogEntry[], added: readonly string[]): Row[] {
  const fileValues = new Map(entries.map((entry) => [entry.key, entry.value]));
  const known = new Set(catalog.map((def) => def.key));
  const rows: Row[] = catalog.map((def) => ({
    key: def.key,
    def,
    inFile: fileValues.has(def.key),
    baseline: normalizeValue(def.key, fileValues.get(def.key) ?? def.default),
    isNew: false,
  }));
  for (const entry of entries) {
    if (!known.has(entry.key)) rows.push({ key: entry.key, def: undefined, inFile: true, baseline: entry.value, isNew: false });
  }
  for (const key of added) rows.push({ key, def: undefined, inFile: false, baseline: '', isNew: true });
  return rows;
}

const categoryOf = (row: Row): Category => row.def?.category ?? 'other';

// level-name must stay one plain folder name (mirrors isValidLevelName of the backend)
export const isValidLevelName = (raw: string): boolean => {
  const name = raw.trim();
  return !(raw !== name || name === '' || name.length > 100 || name === '.' || name === '..' || /[\\/:*?"<>|\u0000-\u001f]/.test(name) || /[ .]$/.test(name));
};

// the message for a value that the backend would refuse, or undefined
export function valueProblem(row: Row, value: string, t: Dictionary): string | undefined {
  if (value.length > MAX_VALUE_LENGTH) return t.world.field.valueTooLong(MAX_VALUE_LENGTH);
  if (row.key === 'level-name' && !isValidLevelName(value)) return t.world.field.levelNameInvalid;
  if (row.def?.type === 'integer') {
    const number = /^-?\d+$/.test(value.trim()) ? Number(value.trim()) : Number.NaN;
    const { min, max } = row.def;
    if (!(number >= (min ?? -2_147_483_647)) || !(number <= (max ?? 2_147_483_647))) return t.world.field.integerInvalid(min, max);
  }
  return undefined;
}

// 400 VALIDATION_ERROR lists the broken values as details [{ path: 'set.<key>', message }]; the message is English
// and not shown, the field is marked with the client-side check of its value or a generic line (see save below)
export function fieldErrorsFrom(error: unknown): { fields: string[]; other: boolean } {
  const fields: string[] = [];
  let other = true;
  if (error instanceof ApiError && error.code === 'VALIDATION_ERROR' && Array.isArray(error.details) && error.details.length > 0) {
    other = false;
    for (const detail of error.details as Array<{ path?: unknown }>) {
      if (typeof detail.path === 'string' && detail.path.startsWith('set.')) fields.push(detail.path.slice(4));
      else other = true;
    }
  }
  return { fields, other };
}

interface Draft {
  edits: Record<string, string>;
  removed: string[];
  added: string[];
}
const EMPTY_DRAFT: Draft = { edits: {}, removed: [], added: [] };

export function draftPatch(rows: readonly Row[], draft: Draft): PropertiesEntriesPatch {
  const set: Record<string, string> = {};
  const remove: string[] = [];
  for (const row of rows) {
    if (draft.removed.includes(row.key)) {
      if (row.inFile) remove.push(row.key);
      continue;
    }
    const edited = draft.edits[row.key];
    if (row.isNew) set[row.key] = edited ?? '';
    else if (edited !== undefined && edited !== row.baseline) set[row.key] = edited;
  }
  return { ...(Object.keys(set).length > 0 ? { set } : {}), ...(remove.length > 0 ? { remove } : {}) };
}

const patchSize = (patch: PropertiesEntriesPatch): number => Object.keys(patch.set ?? {}).length + (patch.remove ?? []).length;

function describe(key: string, t: Dictionary): { label: string; help: string } | undefined {
  return isKnownPropertyKey(key) ? t.world.props[key] : undefined;
}

function enumLabel(value: string, t: Dictionary): string {
  return (t.world.options as Record<string, string | undefined>)[value] ?? value;
}

function Facts({ view, catalog }: { view: PropertiesView; catalog: readonly PropertyCatalogEntry[] }): ReactNode {
  const { t } = useI18n();
  const values = new Map(view.entries.map((entry) => [entry.key, entry.value]));
  const valueOf = (key: string): string => normalizeValue(key, values.get(key) ?? catalog.find((def) => def.key === key)?.default ?? '');
  const yesNo = (value: string): string => (value.toLowerCase() === 'true' ? t.world.facts.yes : t.world.facts.no);
  const seed = valueOf('level-seed');
  const facts: Array<[string, string]> = [
    [t.world.facts.levelName, valueOf('level-name')],
    [t.world.facts.seed, seed === '' ? t.world.facts.seedRandom : seed],
    [t.world.facts.levelType, valueOf('level-type')],
    [t.world.facts.hardcore, yesNo(valueOf('hardcore'))],
    [t.world.facts.gamemode, enumLabel(valueOf('gamemode'), t)],
    [t.world.facts.difficulty, enumLabel(valueOf('difficulty'), t)],
  ];
  return (
    <Section title={t.world.facts.title}>
      <dl className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
        {facts.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="label">{label}</dt>
            <dd className="num font-medium [overflow-wrap:anywhere]">{value}</dd>
          </div>
        ))}
      </dl>
    </Section>
  );
}

interface PropertyRowProps {
  row: Row;
  value: string;
  dirty: boolean;
  error: string | undefined;
  onChange: (value: string) => void;
  onRemove: (() => void) | undefined;
}

function controlOf(def: PropertyCatalogEntry | undefined, value: string, t: Dictionary): SettingControl {
  if (def?.type === 'boolean') return { kind: 'boolean', checked: value.toLowerCase() === 'true' };
  if (def?.type === 'enum') return { kind: 'enum', options: (def.options ?? []).map((option) => ({ value: option, label: enumLabel(option, t) })) };
  if (def?.type === 'integer') return { kind: 'integer', min: def.min, max: def.max };
  if (def?.secret === true) return { kind: 'secret' };
  return { kind: 'text', suggestions: def?.suggestions ?? [] };
}

function PropertyRow({ row, value, dirty, error, onChange, onRemove }: PropertyRowProps): ReactNode {
  const { t } = useI18n();
  const { def } = row;
  const origin = def === undefined ? (row.isNew ? t.world.field.newEntry : t.world.field.unknown) : t.world.field.defaultValue(def.type === 'enum' ? enumLabel(def.default, t) : def.default);
  return (
    <SettingRow
      name={row.key}
      text={describe(row.key, t)}
      control={controlOf(def, value, t)}
      value={value}
      dirty={dirty}
      notes={def !== undefined && !row.inFile ? [origin, t.world.field.notInFile] : [origin]}
      warning={row.key === 'level-name' && dirty && error === undefined ? t.world.levelNameEditedHint : undefined}
      error={error}
      onChange={onChange}
      onRemove={onRemove}
    />
  );
}

interface EditorProps {
  server: ServerView;
  status: RuntimeStatus;
  view: PropertiesView;
  catalog: readonly PropertyCatalogEntry[];
  onSaved: (result: PropertiesEntriesResult) => void;
}

function Editor({ server, status, view, catalog, onSaved }: EditorProps): ReactNode {
  const { t } = useI18n();
  const { refresh, setRestartNeeded } = useLive();
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [search, setSearch] = useState('');
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<unknown>(null);
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});
  const [invalidNotice, setInvalidNotice] = useState(false);
  const [saved, setSaved] = useState(false);
  const [levelChange, setLevelChange] = useState<{ from: string; to: string } | null>(null);
  // the last save reported that console commands or the next start can overwrite it
  const [savedOverwriteRisk, setSavedOverwriteRisk] = useState(false);
  // while the server runs, console commands (e.g. /whitelist) write their own values back into the file
  const running = status.state === 'online' || status.state === 'starting';

  // a fresh answer from the backend replaces the edits
  useResetOnChange(view, () => setDraft(EMPTY_DRAFT));

  const rows = useMemo(() => buildRows(view.entries, catalog, draft.added), [view.entries, catalog, draft.added]);
  const patch = draftPatch(rows, draft);
  const count = patchSize(patch);
  const valueOf = (row: Row): string => draft.edits[row.key] ?? row.baseline;
  const isDirty = (row: Row): boolean => row.isNew || (draft.edits[row.key] !== undefined && draft.edits[row.key] !== row.baseline);
  const isRemoved = (row: Row): boolean => draft.removed.includes(row.key);

  const clientErrors = new Map<string, string>();
  for (const row of rows) {
    if (isRemoved(row) || !isDirty(row)) continue;
    const problem = valueProblem(row, valueOf(row), t);
    if (problem !== undefined) clientErrors.set(row.key, problem);
  }
  const errorOf = (row: Row): string | undefined => clientErrors.get(row.key) ?? serverErrors[row.key];

  const touch = (): void => {
    setSaved(false);
    setInvalidNotice(false);
  };
  const edit = (row: Row, value: string): void => {
    touch();
    setServerErrors(({ [row.key]: _dropped, ...rest }) => rest);
    setDraft((current) => {
      const edits = { ...current.edits };
      // typing the original value back is no change (new entries keep theirs)
      if (!row.isNew && value === row.baseline) delete edits[row.key];
      else edits[row.key] = value;
      return { ...current, edits };
    });
  };
  const remove = (row: Row): void => {
    touch();
    setDraft((current) =>
      row.isNew
        ? { ...current, added: current.added.filter((key) => key !== row.key), edits: Object.fromEntries(Object.entries(current.edits).filter(([key]) => key !== row.key)) }
        : { ...current, removed: [...current.removed, row.key] },
    );
  };
  const undo = (row: Row): void => {
    touch();
    setDraft((current) => ({ ...current, removed: current.removed.filter((key) => key !== row.key) }));
  };
  const add = (key: string, value: string): void => {
    touch();
    setDraft((current) => ({ ...current, added: [...current.added, key], edits: { ...current.edits, [key]: value } }));
  };
  const discard = (): void => {
    touch();
    setDraft(EMPTY_DRAFT);
    setServerErrors({});
    setSaveError(null);
  };

  const save = async (): Promise<void> => {
    if (count === 0 || clientErrors.size > 0) return;
    const levelBefore = rows.find((row) => row.key === 'level-name')?.baseline ?? '';
    setSaving(true);
    setSaveError(null);
    setServerErrors({});
    setInvalidNotice(false);
    try {
      const result = await propertiesApi.setEntries(server.id, patch);
      setSaved(true);
      setSavedOverwriteRisk(result.liveOverwriteRisk === true);
      setLevelChange(result.levelNameChanged ? { from: levelBefore, to: patch.set?.['level-name'] ?? levelBefore } : null);
      if (result.restartRequired) setRestartNeeded(server.id, true);
      onSaved(result);
      void refresh();
    } catch (cause) {
      const { fields, other } = fieldErrorsFrom(cause);
      // the backend's field texts are English: every language shows the client-side check of the value, or a generic line
      setServerErrors(
        Object.fromEntries(
          fields.map((key) => {
            const row = rows.find((candidate) => candidate.key === key);
            return [key, (row === undefined ? undefined : valueProblem(row, valueOf(row), t)) ?? t.world.field.invalidValue];
          }),
        ),
      );
      if (other || fields.length === 0) setSaveError(cause);
      else setInvalidNotice(true);
    } finally {
      setSaving(false);
    }
  };

  const needle = search.trim().toLowerCase();
  const matches = (row: Row): boolean => {
    if (onlyChanged && !(isDirty(row) || isRemoved(row) || row.def === undefined || valueOf(row) !== row.def.default)) return false;
    if (needle === '') return true;
    const text = describe(row.key, t);
    return [row.key, text?.label, text?.help, row.def === undefined ? row.baseline : undefined].some((part) => part?.toLowerCase().includes(needle) === true);
  };
  const shown = rows.filter(matches);

  return (
    <div className="space-y-4">
      {levelChange === null ? null : (
        <Notice tone="warn" title={t.world.levelChangedTitle}>
          {t.world.levelChanged(levelChange.from, levelChange.to)}
        </Notice>
      )}
      {running || savedOverwriteRisk ? (
        <Notice tone="warn" title={t.world.liveRiskTitle}>
          {t.world.liveRisk}
        </Notice>
      ) : null}
      {view.exists ? null : <Notice tone="info">{t.world.noFile}</Notice>}
      <Facts view={view} catalog={catalog} />

      <SettingsSearch description={t.world.intro} search={search} onSearch={setSearch} onlyChanged={onlyChanged} onOnlyChanged={setOnlyChanged} />

      {shown.length === 0 ? <p className="px-1 text-dim">{onlyChanged && needle === '' ? t.world.search.noneChanged : t.world.search.none}</p> : null}
      {CATEGORY_ORDER.map((category) => {
        const inCategory = shown.filter((row) => categoryOf(row) === category);
        if (inCategory.length === 0) return null;
        return (
          <SettingsCategory key={category} title={t.world.categories[category].title} description={t.world.categories[category].description}>
            {inCategory.map((row) =>
              isRemoved(row) ? (
                <RemovedRow key={row.key} name={row.key} onUndo={() => undo(row)} />
              ) : (
                <PropertyRow
                  key={row.key}
                  row={row}
                  value={valueOf(row)}
                  dirty={isDirty(row)}
                  error={errorOf(row)}
                  onChange={(value) => edit(row, value)}
                  onRemove={row.def === undefined ? () => remove(row) : undefined}
                />
              ),
            )}
          </SettingsCategory>
        );
      })}

      <AddEntry
        description={t.world.add.description}
        keyPlaceholder={t.world.add.keyPlaceholder}
        hint={t.world.add.hint}
        problemOf={(name) => (!PROPERTY_KEY_PATTERN.test(name) ? t.world.add.keyInvalid : rows.some((row) => row.key === name) ? t.world.add.keyExists : undefined)}
        onAdd={add}
      />

      <SaveBar
        summary={t.world.bar.changes(count)}
        hasErrors={clientErrors.size > 0}
        canSave={count > 0 && clientErrors.size === 0}
        canDiscard={count > 0}
        saving={saving}
        onSave={() => void save()}
        onDiscard={discard}
      >
        {saveError === null ? null : <ErrorNotice error={saveError} title={t.world.saveFailed} />}
        {invalidNotice ? (
          <Notice tone="error" title={t.world.saveFailed}>
            {t.world.invalidValues}
          </Notice>
        ) : null}
        {saved && saveError === null && !invalidNotice ? <Notice tone="success">{t.world.saved}</Notice> : null}
      </SaveBar>
    </div>
  );
}

// the page already shows the "restart needed" notice for a running server; the status here decides the live-overwrite warning
export function WorldTab({ server, status }: { server: ServerView; status: RuntimeStatus }): ReactNode {
  const { t } = useI18n();
  const properties = useQuery((signal) => serversApi.properties(server.id, signal), [server.id]);
  const catalog = useQuery((signal) => propertiesApi.catalog(signal), []);
  const view = properties.data;
  const entries = catalog.data;

  if ((properties.loading || catalog.loading) && (view === undefined || entries === undefined)) return <LoadingBlock label={t.world.loading} />;
  const error = properties.error ?? catalog.error;
  if (error !== null || view === undefined || entries === undefined) {
    return (
      <ErrorNotice
        error={error ?? new Error(t.common.unknownError)}
        title={t.world.loadFailed}
        action={
          <Button
            size="sm"
            onClick={() => {
              properties.reload();
              catalog.reload();
            }}
          >
            {t.common.retry}
          </Button>
        }
      />
    );
  }
  return <Editor server={server} status={status} view={view} catalog={entries} onSaved={(result) => properties.setData(result)} />;
}
