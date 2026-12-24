import { AlertTriangle, CheckCircle2, Info, Loader2, OctagonAlert, type LucideIcon } from 'lucide-react';
import { useId, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { ApiError } from '../lib/api';
import { errorMessage, useI18n } from '../i18n';
import { IconSwap } from './motion';

export const cx = (...parts: Array<string | false | null | undefined>): string => parts.filter(Boolean).join(' ');

export function Spinner({ className }: { className?: string }): ReactNode {
  return <Loader2 aria-hidden className={cx('size-4 animate-spin', className)} />;
}

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'secondary' | 'primary' | 'danger' | 'danger-solid' | 'ghost';
  size?: 'md' | 'sm';
  icon?: LucideIcon;
  loading?: boolean;
  // renders only the icon; the label stays as the accessible name
  iconOnly?: boolean;
}

export function Button({ variant = 'secondary', size = 'md', icon: Icon, loading = false, iconOnly = false, className, children, disabled, type, ...rest }: ButtonProps): ReactNode {
  return (
    <button
      type={type ?? 'button'}
      disabled={disabled === true || loading}
      aria-busy={loading || undefined}
      className={cx(
        'btn',
        variant === 'primary' && 'btn-primary',
        variant === 'danger' && 'btn-danger',
        variant === 'danger-solid' && 'btn-danger-solid',
        variant === 'ghost' && 'btn-ghost',
        size === 'sm' && 'btn-sm',
        iconOnly && 'btn-icon',
        className,
      )}
      {...(iconOnly && typeof children === 'string' ? { 'aria-label': children, title: children } : {})}
      {...rest}
    >
      {loading || Icon !== undefined ? <IconSwap id={loading ? 'loading' : 'icon'}>{loading || Icon === undefined ? <Spinner /> : <Icon aria-hidden className="size-4 shrink-0" />}</IconSwap> : null}
      {iconOnly ? null : children}
    </button>
  );
}

const TONES = {
  info: { icon: Info, box: 'bg-hover', tint: 'text-dim' },
  success: { icon: CheckCircle2, box: 'bg-hover', tint: 'text-ok' },
  warn: { icon: AlertTriangle, box: 'tint-warn', tint: 'text-warn' },
  error: { icon: OctagonAlert, box: 'tint-bad', tint: 'text-bad' },
} as const;

export type Tone = keyof typeof TONES;

interface NoticeProps {
  tone?: Tone;
  title?: string;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}

export function Notice({ tone = 'info', title, children, action, className }: NoticeProps): ReactNode {
  const { icon: Icon, box, tint } = TONES[tone];
  return (
    <div role={tone === 'error' ? 'alert' : 'status'} className={cx('notice flex gap-3 rounded-lg p-3.5', box, className)}>
      <Icon aria-hidden className={cx('mt-0.5 size-4 shrink-0', tint, tone === 'success' && 'pop-check')} />
      <div className="min-w-0 flex-1 space-y-1">
        {title === undefined ? null : <p className="font-medium text-ink">{title}</p>}
        {children === undefined ? null : <div className="text-dim">{children}</div>}
        {action === undefined ? null : <div className="pt-1">{action}</div>}
      </div>
    </div>
  );
}

interface ErrorNoticeProps {
  error: unknown;
  title?: string;
  action?: ReactNode;
  className?: string;
}

// Shows the error in the active language (known backend codes are translated, see i18n/errorMessage.ts); the validation details of a 400 are listed below it.
export function ErrorNotice({ error, title, action, className }: ErrorNoticeProps): ReactNode {
  const { t } = useI18n();
  const api = error instanceof ApiError ? error : null;
  const message = errorMessage(error, t);
  const details = api?.code === 'VALIDATION_ERROR' && Array.isArray(api.details) ? (api.details as Array<{ path?: unknown }>) : [];
  return (
    <Notice tone="error" {...(title === undefined ? {} : { title })} {...(action === undefined ? {} : { action })} {...(className === undefined ? {} : { className })}>
      <p>{message}</p>
      {details.length > 0 ? (
        <ul className="mt-1 list-disc pl-5">
          {details.map((detail, index) => (
            <li key={index}>
              {typeof detail.path === 'string' && detail.path !== '' ? `${detail.path}: ` : ''}
              {/* the backend's detail text is English and not shown: every language gets the generic line per detail */}
              {t.errors.invalidDetail}
            </li>
          ))}
        </ul>
      ) : null}
      {api === null || api.code.startsWith('HTTP_') ? null : <p className="hint mt-1">{t.common.errorCode(api.code)}</p>}
    </Notice>
  );
}

export function LoadingBlock({ label, className }: { label?: string; className?: string }): ReactNode {
  const { t } = useI18n();
  return (
    <div role="status" className={cx('flex items-center gap-2 py-6 text-dim', className)}>
      <Spinner />
      <span>{label ?? t.common.loading}</span>
    </div>
  );
}

interface EmptyStateProps {
  icon: LucideIcon;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}

export function EmptyState({ icon: Icon, title, children, action }: EmptyStateProps): ReactNode {
  return (
    <div className="panel flex flex-col items-center gap-3 px-6 py-12 text-center">
      <span className="glass-tile grid size-14 place-items-center rounded-xl">
        <Icon aria-hidden className="size-6" />
      </span>
      <h2 className="text-lg">{title}</h2>
      {children === undefined ? null : <div className="max-w-md text-dim">{children}</div>}
      {action === undefined ? null : <div className="pt-2">{action}</div>}
    </div>
  );
}

interface FieldProps {
  label: string;
  hint?: ReactNode;
  error?: string | undefined;
  children: (props: { id: string; 'aria-describedby': string | undefined; 'aria-invalid': true | undefined }) => ReactNode;
  className?: string;
}

export function Field({ label, hint, error, children, className }: FieldProps): ReactNode {
  const id = useId();
  const describedBy = [hint === undefined ? null : `${id}-hint`, error === undefined ? null : `${id}-error`].filter(Boolean).join(' ');
  return (
    <div className={cx('space-y-1.5', className)}>
      <label htmlFor={id} className="label block">
        {label}
      </label>
      {children({ id, 'aria-describedby': describedBy === '' ? undefined : describedBy, 'aria-invalid': error === undefined ? undefined : true })}
      {hint === undefined ? null : (
        <p id={`${id}-hint`} className="hint">
          {hint}
        </p>
      )}
      {error === undefined ? null : (
        <p id={`${id}-error`} role="alert" className="text-sm text-bad">
          {error}
        </p>
      )}
    </div>
  );
}

interface ToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  description?: ReactNode;
  // id of a further text about the switch, such as an error below it
  describedBy?: string | undefined;
  disabled?: boolean;
}

export function Toggle({ checked, onChange, label, description, describedBy, disabled = false }: ToggleProps): ReactNode {
  const id = useId();
  const descriptions = cx(description !== undefined && `${id}-hint`, describedBy);
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <p id={`${id}-label`} className="font-medium [overflow-wrap:anywhere]">
          {label}
        </p>
        {description === undefined ? null : (
          <p id={`${id}-hint`} className="hint">
            {description}
          </p>
        )}
      </div>
      <Switch checked={checked} onChange={onChange} labelledBy={`${id}-label`} {...(descriptions === '' ? {} : { describedBy: descriptions })} disabled={disabled} className="mt-0.5" />
    </div>
  );
}

interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  // either the id of a visible label or a text for the accessible name
  labelledBy?: string;
  label?: string;
  // ids of the texts that describe it
  describedBy?: string;
  disabled?: boolean;
  title?: string;
  className?: string;
}

export function Switch({ checked, onChange, labelledBy, label, describedBy, disabled = false, title, className }: SwitchProps): ReactNode {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      {...(labelledBy === undefined ? {} : { 'aria-labelledby': labelledBy })}
      {...(label === undefined ? {} : { 'aria-label': label })}
      {...(describedBy === undefined ? {} : { 'aria-describedby': describedBy })}
      {...(title === undefined ? {} : { title })}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        'switch relative h-8 w-14 shrink-0 cursor-pointer rounded-full border transition-colors duration-(--dur-base) disabled:cursor-not-allowed disabled:opacity-50',
        checked ? 'border-accent bg-accent' : 'border-line-strong bg-(--glass-well)',
        className,
      )}
    >
      <span aria-hidden className={cx('switch-knob absolute top-0.5 left-0.5 size-6.5 rounded-full', checked ? 'translate-x-6 bg-on-accent' : 'translate-x-0 bg-line-strong')} />
    </button>
  );
}

export function Section({ title, description, children, action }: { title: string; description?: ReactNode; children: ReactNode; action?: ReactNode }): ReactNode {
  const id = useId();
  return (
    <section aria-labelledby={id} className="panel p-4 sm:p-5">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id={id} className="text-lg">
            {title}
          </h2>
          {description === undefined ? null : <p className="hint mt-0.5">{description}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

export function ProgressBar({ percent, label }: { percent: number | null; label: string }): ReactNode {
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      {...(percent === null ? {} : { 'aria-valuenow': Math.round(percent) })}
      className="relative h-1.5 overflow-hidden rounded-full bg-track"
    >
      {percent === null ? (
        <span className="absolute inset-y-0 left-0 w-1/3 animate-slide rounded-full bg-accent" />
      ) : (
        <span className="absolute inset-0 rounded-full bg-accent transition-transform duration-(--dur-slow) ease-(--ease)" style={{ transform: `translateX(${Math.min(100, Math.max(0, percent)) - 100}%)` }} />
      )}
    </div>
  );
}
