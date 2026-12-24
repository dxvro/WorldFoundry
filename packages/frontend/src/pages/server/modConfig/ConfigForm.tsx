import { RotateCcw, Undo2 } from 'lucide-react';
import { memo, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button } from '../../../components/ui';
import { useI18n, type Dictionary } from '../../../i18n';
import type { ConfigField, ValueProblem } from '../../../lib/modConfig';
import { SettingRow, SettingsCategory, SettingsSearch, type SettingControl } from '../settingsForm';
import { problemOf, sameValue, type OpenDocument } from './document';

// so many settings are on the page at first, and with every press of "more"; some mods have thousands
const PAGE = 100;

export interface FieldActions {
  // typed, but not finished yet
  type: (field: ConfigField, input: string) => void;
  // the field was left
  settle: (field: ConfigField) => void;
  // a finished value: a switch, a choice, the default
  set: (field: ConfigField, value: string) => void;
  undo: (field: ConfigField) => void;
}

function controlOf(field: ConfigField, value: string): SettingControl {
  if (field.kind === 'boolean') return { kind: 'boolean', checked: value.toLowerCase() === 'true' };
  if (field.kind === 'choice') return { kind: 'enum', options: (field.options ?? []).map((option) => ({ value: option, label: option })) };
  if (field.secret) return { kind: 'secret' };
  // A number field of the browser would hide what is not a number, and the number keys of a phone may have no minus
  return { kind: field.kind !== 'text' && field.min !== undefined && field.min >= 0 ? 'decimal' : 'text' };
}

function problemText(field: ConfigField, problem: ValueProblem, t: Dictionary): string {
  if (problem === 'choice') return t.modSettings.field.choiceInvalid;
  if (problem === 'line') return t.modSettings.field.lineInvalid;
  return (field.kind === 'integer' ? t.world.field.integerInvalid : t.arkSettings.decimalInvalid)(field.min, field.max);
}

interface FieldRowProps {
  field: ConfigField;
  // absent: the field is not in the saved file
  stored: ConfigField | undefined;
  input: string | undefined;
  refused: boolean;
  disabled: boolean;
  actions: FieldActions;
}

// Only the row that is typed into is drawn again
const FieldRow = memo(function FieldRow({ field, stored, input, refused, disabled, actions }: FieldRowProps): ReactNode {
  const { t } = useI18n();
  const f = t.modSettings.field;
  const value = input ?? field.value;
  const problem = input === undefined ? null : problemOf(field, input);
  const dirty = value !== stored?.value;
  const range = f.range(field.min, field.max);
  const fallback = field.default;
  const notes = [
    // the default of a password can be the password that is in use
    ...(fallback === undefined || field.secret ? [] : [t.world.field.defaultValue(field.kind === 'boolean' ? (fallback.toLowerCase() === 'true' ? t.arkSettings.on : t.arkSettings.off) : fallback)]),
    ...(range === '' ? [] : [range]),
  ];
  const canUndo = dirty && stored !== undefined;
  const canReset = fallback !== undefined && !sameValue(field, value, fallback);
  return (
    <SettingRow
      name={field.key}
      text={{ label: field.key, help: field.description }}
      control={controlOf(field, value)}
      value={value}
      dirty={dirty}
      notes={notes}
      error={problem !== null ? problemText(field, problem, t) : refused ? f.textOnly : undefined}
      disabled={disabled}
      onChange={(next) => (field.kind === 'boolean' || field.kind === 'choice' ? actions.set(field, next) : actions.type(field, next))}
      onBlur={() => actions.settle(field)}
      {...(canUndo || canReset
        ? {
            action: (
              <div className="-ml-3.5 flex flex-wrap gap-1">
                {canUndo ? (
                  <Button size="sm" variant="ghost" icon={Undo2} disabled={disabled} aria-label={f.undoLabel(field.key)} onClick={() => actions.undo(field)}>
                    {f.undo}
                  </Button>
                ) : null}
                {canReset ? (
                  <Button size="sm" variant="ghost" icon={RotateCcw} disabled={disabled} aria-label={t.arkSettings.useDefaultLabel(field.key)} onClick={() => actions.set(field, field.kind === 'boolean' ? fallback.toLowerCase() : fallback)}>
                    {t.arkSettings.useDefault}
                  </Button>
                ) : null}
              </div>
            ),
          }
        : {})}
    />
  );
});

interface ConfigFormProps {
  doc: OpenDocument;
  fields: readonly ConfigField[];
  stored: ReadonlyMap<string, ConfigField>;
  textOnly: number;
  disabled: boolean;
  actions: FieldActions;
}

// The values of a settings file as a form, by the sections of the file
export function ConfigForm({ doc, fields, stored, textOnly, disabled, actions }: ConfigFormProps): ReactNode {
  const { t } = useI18n();
  const f = t.modSettings.form;
  const [search, setSearch] = useState('');
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [limit, setLimit] = useState(PAGE);
  // rows edited since the search was changed stay visible, so a field does not vanish while someone types in it
  const [touched, setTouched] = useState<ReadonlySet<string>>(new Set());
  const needle = useDeferredValue(search).trim().toLowerCase();

  // the rows get the same functions every time, and these lead to the ones of the last drawing
  const latest = useRef(actions);
  useEffect(() => {
    latest.current = actions;
  });
  const [stable] = useState<FieldActions>(() => {
    const touch = (field: ConfigField): void => setTouched((current) => (current.has(field.id) ? current : new Set(current).add(field.id)));
    return {
      type: (field, input) => {
        touch(field);
        latest.current.type(field, input);
      },
      settle: (field) => latest.current.settle(field),
      set: (field, value) => {
        touch(field);
        latest.current.set(field, value);
      },
      undo: (field) => {
        touch(field);
        latest.current.undo(field);
      },
    };
  });

  const matching = useMemo(
    () =>
      fields.filter((field) => {
        // what was typed and is not in the text yet must not get out of sight: it can block saving
        if (touched.has(field.id) || doc.inputs.has(field.id)) return true;
        if (onlyChanged && field.value === stored.get(field.id)?.value && (field.default === undefined || sameValue(field, field.value, field.default))) return false;
        return needle === '' || [field.key, field.description, field.section.join(' '), field.secret ? '' : field.value].some((part) => part.toLowerCase().includes(needle));
      }),
    [fields, stored, doc.inputs, touched, onlyChanged, needle],
  );
  const shown = matching.filter((field, index) => index < limit || doc.inputs.has(field.id));
  const sections = new Map<string, { title: string; fields: ConfigField[] }>();
  for (const field of shown) {
    const id = JSON.stringify(field.section);
    const section = sections.get(id);
    if (section === undefined) sections.set(id, { title: field.section.length === 0 ? f.topLevel : field.section.join(' › '), fields: [field] });
    else section.fields.push(field);
  }

  const startOver = (): void => {
    setTouched(new Set());
    setLimit(PAGE);
  };
  const left = matching.length - shown.length;
  return (
    <div className="space-y-4">
      <SettingsSearch
        description={f.intro}
        search={search}
        onSearch={(value) => {
          setSearch(value);
          startOver();
        }}
        onlyChanged={onlyChanged}
        onOnlyChanged={(value) => {
          setOnlyChanged(value);
          startOver();
        }}
      >
        {textOnly > 0 ? <p className="hint mt-3">{f.textOnly(textOnly)}</p> : null}
      </SettingsSearch>
      {shown.length === 0 ? <p className="px-1 text-dim">{onlyChanged && needle === '' ? f.noneChanged : f.none}</p> : null}
      {[...sections].map(([id, section]) => (
        <SettingsCategory key={id} title={section.title}>
          {section.fields.map((field) => (
            <FieldRow key={field.id} field={field} stored={stored.get(field.id)} input={doc.inputs.get(field.id)} refused={doc.refused.has(field.id)} disabled={disabled} actions={stable} />
          ))}
        </SettingsCategory>
      ))}
      {left > 0 ? (
        <div className="flex flex-wrap items-center gap-3 px-1">
          <Button onClick={() => setLimit(limit + PAGE)}>{f.more(Math.min(PAGE, left))}</Button>
          <p role="status" className="num hint">
            {f.shown(shown.length, matching.length)}
          </p>
        </div>
      ) : null}
    </div>
  );
}
