import { Eye, EyeOff, Plus, RotateCcw, Save, Trash2, Undo2 } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { Button, Field, Section, Toggle, cx } from '../../components/ui';
import { useI18n } from '../../i18n';

// The parts of a settings form with many entries, shared by the world settings of Minecraft and the ini files of ARK

// same limit as the backend (properties/catalog.ts)
export const MAX_VALUE_LENGTH = 2000;

export type SettingControl =
  | { kind: 'boolean'; checked: boolean }
  | { kind: 'enum'; options: ReadonlyArray<{ value: string; label: string }> }
  | { kind: 'integer'; min?: number | undefined; max?: number | undefined }
  // a text field, so that a decimal comma can be typed
  | { kind: 'decimal' }
  | { kind: 'secret' }
  | { kind: 'text'; suggestions?: readonly string[] }
  // nothing to edit, only the notes
  | { kind: 'none' };

interface SettingRowProps {
  // the key in the file
  name: string;
  // absent for an entry that is not known: it is shown under its key. The label can also be the key itself, with a help
  // text of its own, which may have several lines or be empty.
  text: { label: string; help: string } | undefined;
  control: SettingControl;
  value: string;
  dirty: boolean;
  // default value, "not in the file" and so on
  notes: readonly string[];
  warning?: string | undefined;
  error?: string | undefined;
  disabled?: boolean;
  onChange: (value: string) => void;
  onBlur?: (() => void) | undefined;
  onRemove?: (() => void) | undefined;
  // below the notes
  action?: ReactNode;
}

export function SettingRow({ name, text, control, value, dirty, notes, warning, error, disabled = false, onChange, onBlur, onRemove, action }: SettingRowProps): ReactNode {
  const { t } = useI18n();
  const [reveal, setReveal] = useState(false);
  const listId = useId();
  const errorId = useId();
  const label = text?.label ?? name;
  const hint = (
    <>
      {text === undefined || text.help === '' ? null : <span className="block whitespace-pre-line text-dim [overflow-wrap:anywhere]">{text.help}</span>}
      <span className="block [overflow-wrap:anywhere]">
        {label === name ? null : <span className="num">{name}</span>}
        {label === name ? null : ' · '}
        {notes.join(' · ')}
        {dirty ? <span className="chip chip-accent ml-2">{t.world.field.changed}</span> : null}
      </span>
      {warning === undefined ? null : <span className="block text-warn">{warning}</span>}
    </>
  );
  const rowClass = cx('px-4 py-3', dirty && 'bg-hover');
  const below = action === undefined ? null : <div className="mt-2">{action}</div>;

  if (control.kind === 'boolean') {
    return (
      <li className={cx('space-y-1', rowClass)} data-testid="property-row" data-key={name}>
        <Toggle checked={control.checked} onChange={(checked) => onChange(String(checked))} label={label} description={hint} describedBy={error === undefined ? undefined : errorId} disabled={disabled} />
        {error === undefined ? null : (
          <p id={errorId} role="alert" className="text-sm text-bad">
            {error}
          </p>
        )}
        {below}
      </li>
    );
  }
  if (control.kind === 'none') {
    return (
      <li className={rowClass} data-testid="property-row" data-key={name}>
        <p className="label [overflow-wrap:anywhere]">{label}</p>
        <p className="hint mt-1.5">{hint}</p>
        {below}
      </li>
    );
  }

  let field: (props: { id: string; 'aria-describedby': string | undefined; 'aria-invalid': true | undefined }) => ReactNode;
  if (control.kind === 'enum') {
    field = (props) => (
      <select {...props} className="input" value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
        {control.options.some((option) => option.value === value) ? null : <option value={value}>{value}</option>}
        {control.options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    );
  } else if (control.kind === 'integer') {
    field = (props) => (
      <input
        {...props}
        className="input num"
        type="number"
        inputMode="numeric"
        step={1}
        {...(control.min === undefined ? {} : { min: control.min })}
        {...(control.max === undefined ? {} : { max: control.max })}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        onBlur={onBlur}
      />
    );
  } else {
    const suggestions = control.kind === 'text' ? (control.suggestions ?? []) : [];
    const secret = control.kind === 'secret';
    field = (props) => (
      <div className="flex gap-2">
        <input
          {...props}
          className={cx('input min-w-0 flex-1', control.kind === 'decimal' && 'num')}
          spellCheck={false}
          {...(secret ? { type: reveal ? 'text' : 'password', autoComplete: 'new-password' } : {})}
          {...(control.kind === 'decimal' ? { inputMode: 'decimal', autoComplete: 'off' } : {})}
          {...(suggestions.length > 0 ? { list: listId } : {})}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          onBlur={onBlur}
        />
        {suggestions.length > 0 ? (
          <datalist id={listId}>
            {suggestions.map((suggestion) => (
              <option key={suggestion} value={suggestion} />
            ))}
          </datalist>
        ) : null}
        {secret ? (
          <Button iconOnly icon={reveal ? EyeOff : Eye} onClick={() => setReveal((current) => !current)} aria-pressed={reveal}>
            {t.world.field.secretLabel(label)}
          </Button>
        ) : null}
        {onRemove === undefined ? null : (
          <Button iconOnly icon={Trash2} variant="danger" disabled={disabled} onClick={onRemove}>
            {t.world.field.removeLabel(name)}
          </Button>
        )}
      </div>
    );
  }
  return (
    <li className={rowClass} data-testid="property-row" data-key={name}>
      <Field label={label} hint={hint} error={error}>
        {field}
      </Field>
      {below}
    </li>
  );
}

// An entry that goes with the next save
export function RemovedRow({ name, disabled = false, onUndo }: { name: string; disabled?: boolean; onUndo: () => void }): ReactNode {
  const { t } = useI18n();
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3" data-testid="property-row" data-key={name}>
      <div className="min-w-0 flex-1 basis-56 text-dim [overflow-wrap:anywhere]">
        <p className="num line-through">{name}</p>
        <p className="hint">{t.world.field.markedForRemoval}</p>
      </div>
      <Button size="sm" icon={Undo2} aria-label={t.world.field.undoRemoveLabel(name)} disabled={disabled} onClick={onUndo}>
        {t.world.field.undoRemove}
      </Button>
    </li>
  );
}

export function SettingsCategory({ title, description, children }: { title: string; description?: string; children: ReactNode }): ReactNode {
  return (
    <Section title={title} description={description}>
      <ul className="divide-y divide-line overflow-hidden well">{children}</ul>
    </Section>
  );
}

interface SettingsSearchProps {
  description: string;
  search: string;
  onSearch: (search: string) => void;
  onlyChanged: boolean;
  onOnlyChanged: (onlyChanged: boolean) => void;
  children?: ReactNode;
}

export function SettingsSearch({ description, search, onSearch, onlyChanged, onOnlyChanged, children }: SettingsSearchProps): ReactNode {
  const { t } = useI18n();
  return (
    <Section title={t.world.allTitle} description={description}>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
        <Field label={t.world.search.label}>
          {(props) => <input {...props} className="input" type="search" value={search} placeholder={t.world.search.placeholder} autoComplete="off" onChange={(event) => onSearch(event.target.value)} />}
        </Field>
        <label className="flex min-h-11 cursor-pointer items-center gap-3">
          <input type="checkbox" checked={onlyChanged} onChange={(event) => onOnlyChanged(event.target.checked)} className="size-5 shrink-0 accent-[var(--color-accent)]" />
          <span>{t.world.search.onlyChanged}</span>
        </label>
      </div>
      {children}
    </Section>
  );
}

interface AddEntryProps {
  description: string;
  keyPlaceholder: string;
  hint: string;
  disabled?: boolean;
  // the message for a name that cannot be added, or undefined
  problemOf: (name: string) => string | undefined;
  onAdd: (name: string, value: string) => void;
}

export function AddEntry({ description, keyPlaceholder, hint, disabled = false, problemOf, onAdd }: AddEntryProps): ReactNode {
  const { t } = useI18n();
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | undefined>(undefined);
  return (
    <Section title={t.world.add.title} description={description}>
      <form
        noValidate
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          const name = key.trim();
          if (disabled) return;
          if (name === '') return setError(t.world.add.keyRequired);
          const problem = problemOf(name);
          if (problem !== undefined) return setError(problem);
          if (value.length > MAX_VALUE_LENGTH) return setError(t.world.field.valueTooLong(MAX_VALUE_LENGTH));
          onAdd(name, value);
          setKey('');
          setValue('');
          setError(undefined);
        }}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t.world.add.keyLabel} error={error}>
            {(props) => (
              <input
                {...props}
                className="input num"
                value={key}
                placeholder={keyPlaceholder}
                autoComplete="off"
                spellCheck={false}
                disabled={disabled}
                onChange={(event) => {
                  setKey(event.target.value);
                  setError(undefined);
                }}
              />
            )}
          </Field>
          <Field label={t.world.add.valueLabel}>
            {(props) => <input {...props} className="input" value={value} autoComplete="off" spellCheck={false} disabled={disabled} onChange={(event) => setValue(event.target.value)} />}
          </Field>
        </div>
        <p className="hint">{hint}</p>
        <Button type="submit" icon={Plus} disabled={disabled}>
          {t.world.add.submit}
        </Button>
      </form>
    </Section>
  );
}

interface SaveBarProps {
  // how much was changed
  summary: string;
  hasErrors: boolean;
  canSave: boolean;
  canDiscard: boolean;
  saving: boolean;
  onSave: () => void;
  onDiscard: () => void;
  // messages above the bar
  children?: ReactNode;
}

// Stays at the lower edge of the window, so that saving is always in reach
export function SaveBar({ summary, hasErrors, canSave, canDiscard, saving, onSave, onDiscard, children }: SaveBarProps): ReactNode {
  const { t } = useI18n();
  return (
    <div className="glass-bar save-bar sticky bottom-2 z-10 space-y-3 rounded-2xl p-3 pl-5">
      {children}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="num font-medium" aria-live="polite">
            {summary}
          </p>
          {hasErrors ? <p className="hint text-bad">{t.world.bar.fixErrors}</p> : null}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button icon={RotateCcw} disabled={!canDiscard || saving} onClick={onDiscard}>
            {t.world.bar.discard}
          </Button>
          <Button variant="primary" icon={Save} loading={saving} disabled={!canSave} onClick={onSave}>
            {t.world.bar.save}
          </Button>
        </div>
      </div>
    </div>
  );
}
