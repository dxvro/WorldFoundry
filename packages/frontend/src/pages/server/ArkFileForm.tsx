import { Undo2 } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { Button, ErrorNotice, Notice } from '../../components/ui';
import { isArkSettingKey, isTrue, isValidValue, levelOf, sameValue, sectionOf, type ArkCatalog, type ArkSetting } from '../../games/arkSettings';
import { useI18n, type Dictionary } from '../../i18n';
import { getValue, listEntries, listSections, removeKey, restoreKey, setValue, tidyAfterRemoval } from '../../lib/ini';
import { useResetOnChange } from '../../lib/useResetOnChange';
import { AddEntry, MAX_VALUE_LENGTH, RemovedRow, SaveBar, SettingRow, SettingsCategory, SettingsSearch, type SettingControl } from './settingsForm';

const KEY_PATTERN = /^[a-z][a-z0-9_.[\]-]{0,99}$/i;

interface Row {
  // section and key in lower case
  id: string;
  key: string;
  section: string;
  setting: ArkSetting | undefined;
  // what the files say, now and as it is stored; undefined: no such line
  value: string | undefined;
  stored: string | undefined;
  // how often an unknown key occurs
  count: number;
}

type Values = Map<string, { key: string; value: string; count: number }>;

const idOf = (section: string, key: string): string => `${section}|${key}`.toLowerCase();

function valuesOf(text: string, sections: Iterable<string>): Values {
  const values: Values = new Map();
  for (const section of new Set(sections)) {
    for (const { key, value } of listEntries(text, section)) {
      const id = idOf(section, key);
      values.set(id, { key, value, count: (values.get(id)?.count ?? 0) + 1 });
    }
  }
  return values;
}

// the catalog in its order, then what else is in the main section, also what was removed from it
function buildRows(catalog: ArkCatalog, text: string, original: string): Row[] {
  const sections = catalog.settings.map((setting) => sectionOf(catalog, setting));
  const now = valuesOf(text, sections);
  const before = valuesOf(original, sections);
  const row = (section: string, key: string, setting: ArkSetting | undefined): Row => {
    const id = idOf(section, key);
    return { id, key, section, setting, value: now.get(id)?.value, stored: before.get(id)?.value, count: now.get(id)?.count ?? 0 };
  };
  const rows = catalog.settings.map((setting) => row(sectionOf(catalog, setting), setting.key, setting));
  const seen = new Set([...rows.map((entry) => entry.id), ...catalog.managed.map((key) => idOf(catalog.section, key))]);
  for (const { key } of [...listEntries(original, catalog.section), ...listEntries(text, catalog.section)]) {
    const id = idOf(catalog.section, key);
    if (seen.has(id)) continue;
    seen.add(id);
    rows.push(row(catalog.section, key, undefined));
  }
  return rows;
}

function describe(key: string, t: Dictionary): { label: string; help: string } | undefined {
  if (isArkSettingKey(key)) return t.arkSettings.settings[key];
  const level = levelOf(key);
  if (level === undefined) return undefined;
  const group = t.arkSettings.levelGroups[level.group];
  return { label: t.arkSettings.levelLabel(group.name, t.arkSettings.stats[level.stat]), help: group.help };
}

const isDirty = (row: Row): boolean => row.value !== row.stored;

function problemOf(row: Row, t: Dictionary): string | undefined {
  // what was in the file before is not the fault of this form
  if (row.value === undefined || !isDirty(row)) return undefined;
  if (row.value.length > MAX_VALUE_LENGTH) return t.world.field.valueTooLong(MAX_VALUE_LENGTH);
  if (row.setting === undefined || isValidValue(row.setting, row.value)) return undefined;
  return (row.setting.type === 'integer' ? t.world.field.integerInvalid : t.arkSettings.decimalInvalid)(row.setting.min, row.setting.max);
}

function controlOf(row: Row): SettingControl {
  const { setting } = row;
  if (setting === undefined) return row.count > 1 ? { kind: 'none' } : { kind: /password/i.test(row.key) ? 'secret' : 'text' };
  if (setting.type === 'boolean') return { kind: 'boolean', checked: isTrue(row.value ?? setting.default) };
  if (setting.type === 'text') return { kind: setting.secret === true ? 'secret' : 'text' };
  // whole numbers too: a number field would show 5000.0 or an odd value from the file as empty or wrong
  return { kind: 'decimal' };
}

interface ArkFileFormProps {
  catalog: ArkCatalog;
  text: string;
  // the text as it is stored
  original: string;
  disabled: boolean;
  saving: boolean;
  saved: boolean;
  error: unknown;
  onChange: (text: string) => void;
  onSave: () => void;
  onDiscard: () => void;
}

// GameUserSettings.ini or Game.ini as a form. Every change goes into the text at once, so the form and the text view
// always show the same.
export function ArkFileForm({ catalog, text, original, disabled, saving, saved, error, onChange, onSave, onDiscard }: ArkFileFormProps): ReactNode {
  const { t } = useI18n();
  const a = t.arkSettings;
  const [search, setSearch] = useState('');
  const [onlyChanged, setOnlyChanged] = useState(false);
  // rows edited since the search was changed stay visible, so a field does not vanish while someone types in it
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  // What is typed into a text field right now. The file cannot hold a space at the end of a value, but without it nobody
  // could type a second word. It only counts for the text it led to: any other change of the text makes it void.
  const [draft, setDraft] = useState<{ id: string; input: string; text: string } | null>(null);
  useResetOnChange(disabled, () => setDraft(null));
  const rows = useMemo(() => buildRows(catalog, text, original), [catalog, text, original]);
  const hasOtherSections = useMemo(() => {
    const shown = new Set(catalog.settings.map((setting) => sectionOf(catalog, setting).toLowerCase()));
    return listSections(text).some((section) => !shown.has(section.toLowerCase()));
  }, [catalog, text]);

  const problems = new Map(rows.flatMap((row) => {
    const problem = problemOf(row, t);
    return problem === undefined ? [] : [[row.id, problem] as const];
  }));
  const count = rows.filter(isDirty).length;
  const dirty = text !== original;

  // `input` is what the field goes on showing when it differs from the value in the text
  const change = (row: Row, next: string, input?: string): void => {
    setTouched((current) => new Set(current).add(row.id));
    setDraft(input === undefined ? null : { id: row.id, input, text: next });
    onChange(next);
  };
  const remove = (row: Row, input?: string): void => change(row, tidyAfterRemoval(removeKey(text, row.section, row.key), original, row.section), input);
  const set = (row: Row, value: string, input?: string): void => {
    // a line that was removed before comes back in its old place
    const base = row.value === undefined && row.stored !== undefined ? restoreKey(text, original, row.section, row.key) : text;
    change(row, tidyAfterRemoval(setValue(base, row.section, row.key, value), original, row.section), input);
  };
  const edit = (row: Row, input: string): void => {
    const { setting, stored } = row;
    if (setting === undefined) return set(row, input, input);
    if (setting.type === 'text') return stored === undefined && input.trim() === setting.default ? remove(row, input) : set(row, input, input);
    const value = setting.type === 'boolean' ? (input === 'true' ? 'True' : 'False') : setting.type === 'decimal' ? input.replace(',', '.') : input;
    if (setting.type === 'boolean' && stored !== undefined && sameValue(setting, value, stored)) return set(row, stored);
    if (stored === undefined && (setting.type === 'boolean' ? sameValue(setting, value, setting.default) : value === setting.default)) return remove(row);
    set(row, value);
  };
  // Only when the field is left: 1. and 1.0 are steps on the way to 1.05
  const settle = (row: Row): void => {
    setDraft(null);
    const { setting, value, stored } = row;
    if (setting === undefined || value === undefined || !isDirty(row) || setting.type === 'text' || !isValidValue(setting, value)) return;
    if (stored === undefined && sameValue(setting, value, setting.default)) remove(row);
    else if (stored !== undefined && sameValue(setting, value, stored)) set(row, stored);
    else if (value.endsWith('.')) set(row, value.slice(0, -1));
  };
  const undo = (row: Row): void => onChange(tidyAfterRemoval(restoreKey(text, original, row.section, row.key), original, row.section));

  const needle = search.trim().toLowerCase();
  const matches = (row: Row): boolean => {
    if (touched.has(row.id) || problems.has(row.id)) return true;
    const { setting } = row;
    if (onlyChanged && !(isDirty(row) || setting === undefined || (row.value !== undefined && !sameValue(setting, row.value, setting.default)))) return false;
    if (needle === '') return true;
    const about = describe(row.key, t);
    return [row.key, about?.label, about?.help, setting === undefined && controlOf(row).kind !== 'secret' ? row.value : undefined].some((part) => part?.toLowerCase().includes(needle) === true);
  };
  const shown = rows.filter(matches);

  const notesOf = (row: Row): string[] => {
    const { setting } = row;
    if (setting === undefined) return [row.count > 1 ? a.repeated(row.count) : row.stored === undefined ? t.world.field.newEntry : t.world.field.unknown];
    const fallback = t.world.field.defaultValue(setting.type === 'boolean' ? (isTrue(setting.default) ? a.on : a.off) : setting.default);
    return row.value === undefined ? [fallback, t.world.field.notInFile] : [fallback];
  };
  const renderRow = (row: Row): ReactNode => {
    const { setting } = row;
    if (setting === undefined && row.value === undefined) return <RemovedRow key={row.id} name={row.key} disabled={disabled} onUndo={() => undo(row)} />;
    const about = describe(row.key, t);
    const control = controlOf(row);
    return (
      <SettingRow
        key={row.id}
        name={row.key}
        text={about}
        control={control}
        value={draft !== null && draft.id === row.id && draft.text === text ? draft.input : (row.value ?? setting?.default ?? '')}
        dirty={isDirty(row)}
        notes={notesOf(row)}
        error={problems.get(row.id)}
        disabled={disabled}
        onChange={(value) => edit(row, value)}
        onBlur={() => settle(row)}
        onRemove={setting === undefined && control.kind !== 'none' ? () => remove(row) : undefined}
        {...(setting === undefined || row.value === undefined
          ? {}
          : {
              action: (
                <Button size="sm" variant="ghost" className="-ml-3.5" icon={Undo2} disabled={disabled} aria-label={a.useDefaultLabel(about?.label ?? row.key)} onClick={() => remove(row)}>
                  {a.useDefault}
                </Button>
              ),
            })}
      />
    );
  };

  const resetTouched = (): void => setTouched(new Set());
  return (
    <div className="space-y-4">
      <SettingsSearch
        description={a.intro}
        search={search}
        onSearch={(value) => {
          setSearch(value);
          resetTouched();
        }}
        onlyChanged={onlyChanged}
        onOnlyChanged={(value) => {
          setOnlyChanged(value);
          resetTouched();
        }}
      >
        {catalog.managed.length > 0 ? <p className="hint mt-3">{a.managed[catalog.game]}</p> : null}
        {hasOtherSections ? <p className="hint mt-1">{a.otherSections}</p> : null}
      </SettingsSearch>

      {shown.length === 0 ? <p className="px-1 text-dim">{onlyChanged && needle === '' ? t.world.search.noneChanged : t.world.search.none}</p> : null}
      {[...catalog.categories, 'other' as const].map((category) => {
        const inCategory = shown.filter((row) => (row.setting?.category ?? 'other') === category);
        if (inCategory.length === 0) return null;
        return (
          <SettingsCategory key={category} title={a.categories[category].title} description={a.categories[category].description}>
            {inCategory.map(renderRow)}
          </SettingsCategory>
        );
      })}

      <AddEntry
        description={a.add.description}
        keyPlaceholder={a.add.keyPlaceholder}
        hint={a.add.hint}
        disabled={disabled}
        problemOf={(name) => {
          if (!KEY_PATTERN.test(name)) return a.add.keyInvalid;
          if (catalog.managed.some((key) => key.toLowerCase() === name.toLowerCase())) return a.add.keyManaged;
          const known = rows.some((row) => row.id === idOf(catalog.section, name) && (row.setting !== undefined || row.value !== undefined));
          return known || getValue(text, catalog.section, name) !== undefined ? t.world.add.keyExists : undefined;
        }}
        onAdd={(name, value) => {
          const removed = rows.find((row) => row.id === idOf(catalog.section, name));
          if (removed !== undefined) set(removed, value);
          else onChange(setValue(text, catalog.section, name, value));
        }}
      />

      <SaveBar
        summary={count === 0 && dirty ? a.textChanged : t.world.bar.changes(count)}
        hasErrors={problems.size > 0}
        canSave={dirty && !disabled && problems.size === 0}
        canDiscard={dirty}
        saving={saving}
        onSave={onSave}
        onDiscard={onDiscard}
      >
        {error === null ? null : <ErrorNotice error={error} title={t.world.saveFailed} />}
        {saved ? <Notice tone="success">{t.world.saved}</Notice> : null}
      </SaveBar>
    </div>
  );
}
