import { CalendarClock, Download } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { renderOptionalRef, renderRef, useI18n } from '../i18n';
import { describeError } from '../lib/api';
import { updateApi } from '../lib/endpoints';
import { formatDateTime, plural } from '../lib/format';
import { COUNTDOWN_MAX, STEPS, isRunning, phaseLabel } from '../lib/update';
import type { SystemUpdateState } from '../lib/types';
import { useLive } from '../live/LiveProvider';
import { Dialog } from './Dialog';
import { Button, Notice, ProgressBar, Spinner, cx } from './ui';

export interface UpdateActions {
  busy: boolean;
  error: string | null;
  check: () => Promise<void>;
  apply: (countdownSeconds: number) => Promise<boolean>;
  plan: (plan: { mode: 'at'; at: string } | { mode: 'when-empty' }) => Promise<boolean>;
  clearPlan: () => Promise<void>;
  cancel: () => Promise<void>;
  dismiss: () => Promise<void>;
  setAutoCheck: (value: boolean) => Promise<void>;
}

export function useUpdateActions(): UpdateActions {
  const { setUpdate } = useLive();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(task: () => Promise<SystemUpdateState>): Promise<boolean> {
    setBusy(true);
    setError(null);
    try {
      setUpdate(await task());
      return true;
    } catch (cause) {
      setError(describeError(cause));
      return false;
    } finally {
      setBusy(false);
    }
  }

  return {
    busy,
    error,
    check: async () => void (await run(() => updateApi.check())),
    apply: (countdownSeconds) => run(() => updateApi.apply(countdownSeconds)),
    plan: (plan) => run(() => updateApi.plan(plan)),
    clearPlan: async () => void (await run(() => updateApi.clearPlan())),
    cancel: async () => void (await run(() => updateApi.cancel())),
    dismiss: async () => void (await run(() => updateApi.dismiss())),
    setAutoCheck: async (value) => void (await run(() => updateApi.setAutoCheck(value))),
  };
}

function runningServerCount(statuses: Record<string, { state: string }>): number {
  return Object.values(statuses).filter((status) => ['online', 'starting', 'preparing'].includes(status.state)).length;
}

interface ApplyProps {
  state: SystemUpdateState;
  actions: UpdateActions;
  size?: 'md' | 'sm';
}

type When = 'now' | 'at' | 'when-empty';
const WHEN: readonly When[] = ['now', 'at', 'when-empty'];
const PLAN_MAX_AHEAD_MS = 30 * 24 * 3_600_000;

// value for <input type="datetime-local">: the next full hour plus one, in local time
function defaultPlanTime(now = new Date()): string {
  const next = new Date(now.getTime() + 2 * 3_600_000);
  next.setMinutes(0, 0, 0);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${next.getFullYear()}-${pad(next.getMonth() + 1)}-${pad(next.getDate())}T${pad(next.getHours())}:${pad(next.getMinutes())}`;
}

// a datetime-local value in the future (at most 30 days), as epoch ms; null otherwise
export function parsePlanTime(value: string, now = Date.now()): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const at = new Date(value).getTime();
  return Number.isFinite(at) && at > now && at <= now + PLAN_MAX_AHEAD_MS ? at : null;
}

// The button and the confirmation: updating stops every running Minecraft server, so it is never a single click.
// It can start now, at a time, or as soon as nobody plays.
export function ApplyUpdate({ state, actions, size = 'md' }: ApplyProps): ReactNode {
  const { t } = useI18n();
  const { state: live } = useLive();
  const [open, setOpen] = useState(false);
  const [when, setWhen] = useState<When>('now');
  const [countdown, setCountdown] = useState(String(state.countdownSeconds));
  const [at, setAt] = useState(defaultPlanTime);
  const countdownId = useId();
  const atId = useId();
  const servers = runningServerCount(live.statuses);
  const seconds = Number(countdown);
  const countdownValid = countdown.trim() !== '' && Number.isInteger(seconds) && seconds >= 0 && seconds <= COUNTDOWN_MAX;
  const atMs = parsePlanTime(at);
  const valid = when === 'now' ? countdownValid : when === 'at' ? atMs !== null : true;

  function submit(): void {
    const done = (ok: boolean) => {
      if (ok) setOpen(false);
    };
    if (when === 'now') void actions.apply(seconds).then(done);
    else if (when === 'at' && atMs !== null) void actions.plan({ mode: 'at', at: new Date(atMs).toISOString() }).then(done);
    else if (when === 'when-empty') void actions.plan({ mode: 'when-empty' }).then(done);
  }

  return (
    <>
      <Button variant="primary" size={size} icon={Download} disabled={!state.canApply || isRunning(state)} onClick={() => setOpen(true)}>
        {t.update.applyNow}
      </Button>
      <Dialog
        open={open}
        title={t.update.applyTitle(state.latest?.version ?? '')}
        onClose={() => setOpen(false)}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>{t.common.cancel}</Button>
            <Button variant="primary" icon={when === 'now' ? Download : CalendarClock} disabled={!valid} loading={actions.busy} onClick={submit}>
              {when === 'now' ? t.update.applyNow : t.update.planButton}
            </Button>
          </>
        }
      >
        <Notice tone="warn" title={t.update.stopAllTitle}>
          <p>
            {servers === 0
              ? t.update.noServerRunning
              : t.update.serversRunning(servers, plural(servers, t.update.serverSingular, t.update.serverPlural))}{' '}
            {t.update.applyConsequence}
          </p>
        </Notice>
        <fieldset className="space-y-2">
          <legend className="label mb-1">{t.update.when}</legend>
          {WHEN.map((option) => (
            <label key={option} className="flex cursor-pointer items-start gap-2">
              <input type="radio" name="update-when" className="mt-1" checked={when === option} onChange={() => setWhen(option)} />
              <span>
                <span className="block">{t.update.whenOptions[option]}</span>
                <span className="hint block">{t.update.whenHints[option]}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {when === 'at' ? (
          <div className="space-y-1.5">
            <label htmlFor={atId} className="label block">
              {t.update.atLabel}
            </label>
            <input id={atId} type="datetime-local" value={at} onChange={(event) => setAt(event.target.value)} aria-invalid={atMs === null ? true : undefined} className="input w-60" />
            {atMs === null ? <p className="hint text-bad">{t.update.atInvalid}</p> : null}
          </div>
        ) : null}
        {when !== 'now' ? null : (
          <div className="space-y-1.5">
            <label htmlFor={countdownId} className="label block">
              {t.update.countdownLabel}
            </label>
            <input
              id={countdownId}
              type="number"
              min={0}
              max={COUNTDOWN_MAX}
              inputMode="numeric"
              value={countdown}
              onChange={(event) => setCountdown(event.target.value)}
              aria-invalid={countdownValid ? undefined : true}
              className="input w-32"
            />
            <p className="hint">{t.update.countdownHint(COUNTDOWN_MAX)}</p>
          </div>
        )}
        {actions.error === null ? null : (
          <Notice tone="error">
            <p>{actions.error}</p>
          </Notice>
        )}
      </Dialog>
    </>
  );
}

// The planned update, with the way to take it back
export function PlannedUpdate({ state, actions }: { state: SystemUpdateState; actions: UpdateActions }): ReactNode {
  const { t } = useI18n();
  const plan = state.plan;
  if (plan === null || isRunning(state)) return null;
  const version = state.latest?.version ?? plan.version;
  return (
    <Notice
      tone="info"
      action={
        <Button size="sm" loading={actions.busy} onClick={() => void actions.clearPlan()}>
          {t.update.cancelPlan}
        </Button>
      }
    >
      <p>{plan.mode === 'at' && plan.at !== null ? t.update.planned.at(version, formatDateTime(plan.at)) : t.update.planned['when-empty'](version)}</p>
      {plan.lastError === null ? null : <p className="text-sm">{t.update.plannedRetry(renderOptionalRef(plan.lastErrorRef, t, plan.lastError) ?? plan.lastError)}</p>}
    </Notice>
  );
}

export function UpdateProgress({ state, actions, compact = false }: { state: SystemUpdateState; actions?: UpdateActions; compact?: boolean }): ReactNode {
  const { t } = useI18n();
  const index = STEPS.indexOf(state.phase);
  const cancellable = state.phase === 'downloading' || state.phase === 'verifying' || (state.phase === 'waiting-for-servers' && state.progress?.countdownRemaining !== null);
  return (
    <div className="space-y-2" aria-live="polite">
      <p className="flex items-center gap-2 font-medium">
        <Spinner />
        {phaseLabel(state.phase)}
      </p>
      {state.progress === null ? null : <p className="text-dim">{renderRef(state.progress.messageRef, t, state.progress.message)}</p>}
      {state.phase === 'downloading' ? <ProgressBar percent={state.progress?.percent ?? null} label={t.update.downloadLabel} /> : null}
      {compact ? null : (
        <ol className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
          {STEPS.map((step, position) => (
            <li key={step} className={cx(position < index ? 'text-ok' : position === index ? 'font-medium text-ink' : 'text-faint')} aria-current={position === index ? 'step' : undefined}>
              {position + 1}. {phaseLabel(step)}
            </li>
          ))}
        </ol>
      )}
      {actions !== undefined && cancellable ? (
        <Button size="sm" loading={actions.busy} onClick={() => void actions.cancel()}>
          {t.update.cancelUpdate}
        </Button>
      ) : null}
    </div>
  );
}
