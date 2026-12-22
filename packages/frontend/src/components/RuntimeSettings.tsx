import { Save } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { serversApi, systemApi } from '../lib/endpoints';
import { formatDateTime } from '../lib/format';
import type { ServerView, UpdateServerInput } from '../lib/types';
import { useQuery } from '../lib/useQuery';
import { useResetOnChange } from '../lib/useResetOnChange';
import { Button, ErrorNotice, Field, Notice, Section, Toggle } from './ui';

const VALID_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const WARN_OPTIONS = [0, 1, 5, 10, 15, 30];
const MAX_TIMES = 24;

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

// "4:00, 16:30" → ["04:00", "16:30"]; null when a part is not a time
export function parseTimes(text: string): string[] | null {
  const parts = text
    .split(/[,;\s]+/)
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .map((part) => (/^\d:\d\d$/.test(part) ? `0${part}` : part));
  if (parts.length === 0 || parts.length > MAX_TIMES || !parts.every((part) => VALID_TIME.test(part))) return null;
  return [...new Set(parts)].sort();
}

// "" → null (no limit), a whole number within the range → the number, anything else → undefined (invalid)
export function parseLimit(text: string, min: number, max: number): number | null | undefined {
  const value = text.trim();
  if (value === '') return null;
  if (!/^\d+$/.test(value)) return undefined;
  const number = Number(value);
  return number >= min && number <= max ? number : undefined;
}

const limitText = (value: number | null): string => (value === null ? '' : String(value));

// a whole number from 5 to 1440, or null when invalid
export function parseIdleMinutes(text: string): number | null {
  const value = text.trim();
  if (!/^\d+$/.test(value)) return null;
  const number = Number(value);
  return number >= 5 && number <= 1440 ? number : null;
}

interface Draft {
  restartOnCrash: boolean;
  scheduled: boolean;
  timesText: string;
  warn: number;
  idleStop: boolean;
  idleMinutes: string;
  memory: string;
  cpu: string;
  sandbox: 'inherit' | 'on' | 'off';
}

const draftOf = (server: ServerView): Draft => ({
  restartOnCrash: server.restartOnCrash,
  scheduled: server.restartSchedule !== null,
  timesText: (server.restartSchedule?.times ?? ['04:00']).join(', '),
  warn: server.restartSchedule?.warnMinutes ?? 5,
  idleStop: server.idleStopMinutes !== null,
  idleMinutes: String(server.idleStopMinutes ?? 30),
  memory: limitText(server.memoryLimitMb),
  cpu: limitText(server.cpuLimitPercent),
  sandbox: server.sandbox === null ? 'inherit' : server.sandbox ? 'on' : 'off',
});

// Restarts after a crash, planned restarts, idle auto-stop and the memory and CPU limits: one form, saved with one
// button, like every other section of the settings. The same for every game.
export function RuntimeSettingsSection({ server }: { server: ServerView }): ReactNode {
  const { t } = useI18n();
  const r = t.common.restartSchedule;
  const i = t.common.idleStop;
  const l = t.common.resourceLimits;
  const s = t.common.sandbox.server;
  const { isOwner } = useAuth();
  const system = useQuery((signal) => systemApi.system(false, signal), [], isOwner);
  const [draft, setDraft] = useState<Draft>(() => draftOf(server));
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<unknown>(null);

  // the stored values (also a change from another browser or account) replace the form whenever they change
  const storedKey = JSON.stringify(draftOf(server));
  useResetOnChange(storedKey, () => setDraft(JSON.parse(storedKey) as Draft));

  const set = (change: Partial<Draft>): void => {
    setDraft((current) => ({ ...current, ...change }));
    setDone(false);
  };

  const times = parseTimes(draft.timesText);
  const timeZone = server.restartSchedule?.timeZone ?? browserTimeZone();
  const timesInvalid = draft.scheduled && times === null;
  const idleStopAvailable = server.idleStopAvailable;
  const parsedIdle = parseIdleMinutes(draft.idleMinutes);
  const idleInvalid = draft.idleStop && parsedIdle === null;
  const idleStopMinutes: number | null = draft.idleStop ? parsedIdle : null;
  const memoryLimitMb = parseLimit(draft.memory, 256, 4 * 1024 * 1024);
  const cpuLimitPercent = parseLimit(draft.cpu, 10, 100 * 1024);
  const limitsInvalid = isOwner && (memoryLimitMb === undefined || cpuLimitPercent === undefined);

  const patch: UpdateServerInput = {};
  if (draft.restartOnCrash !== server.restartOnCrash) patch.restartOnCrash = draft.restartOnCrash;
  const schedule = draft.scheduled && times !== null ? { times, timeZone, warnMinutes: draft.warn } : null;
  const storedSchedule = server.restartSchedule === null ? null : { times: server.restartSchedule.times, timeZone: server.restartSchedule.timeZone, warnMinutes: server.restartSchedule.warnMinutes };
  if (!timesInvalid && JSON.stringify(schedule) !== JSON.stringify(storedSchedule)) patch.restartSchedule = schedule;
  if (!idleInvalid && idleStopMinutes !== server.idleStopMinutes) patch.idleStopMinutes = idleStopMinutes;
  if (isOwner && memoryLimitMb !== undefined && memoryLimitMb !== server.memoryLimitMb) patch.memoryLimitMb = memoryLimitMb;
  if (isOwner && cpuLimitPercent !== undefined && cpuLimitPercent !== server.cpuLimitPercent) patch.cpuLimitPercent = cpuLimitPercent;
  const sandbox = draft.sandbox === 'inherit' ? null : draft.sandbox === 'on';
  if (isOwner && sandbox !== server.sandbox) patch.sandbox = sandbox;
  const invalid = timesInvalid || idleInvalid || limitsInvalid;
  const dirty = Object.keys(patch).length > 0;
  const status = system.data?.resourceLimits;
  const warnOptions = WARN_OPTIONS.includes(draft.warn) ? WARN_OPTIONS : [...WARN_OPTIONS, draft.warn].sort((a, b) => a - b);

  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (invalid || !dirty) return;
    setBusy(true);
    setError(null);
    setDone(false);
    try {
      await serversApi.update(server.id, patch);
      setDone(true);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title={t.common.runtime.title} description={t.common.runtime.description}>
      <form className="space-y-5" noValidate onSubmit={(event) => void save(event)}>
        <Toggle checked={draft.restartOnCrash} onChange={(value) => set({ restartOnCrash: value })} label={t.common.restartOnCrash} description={t.common.restartOnCrashHint} />

        <div className="space-y-3">
          <Toggle checked={draft.scheduled} onChange={(value) => set({ scheduled: value })} label={r.label} description={r.hint} />
          {draft.scheduled ? (
            <>
              <div className="flex flex-wrap items-end gap-3">
                <label className="block space-y-1.5">
                  <span className="label block">{r.times}</span>
                  <input
                    className="input num w-56"
                    value={draft.timesText}
                    aria-invalid={timesInvalid || undefined}
                    aria-describedby={`restart-times-hint-${server.id}`}
                    onChange={(event) => set({ timesText: event.target.value })}
                  />
                </label>
                <label className="block space-y-1.5">
                  <span className="label block">{r.warn}</span>
                  <select className="input w-48" value={draft.warn} onChange={(event) => set({ warn: Number(event.target.value) })}>
                    {warnOptions.map((minutes) => (
                      <option key={minutes} value={minutes}>
                        {minutes === 0 ? r.warnNone : r.warnMinutes(minutes)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <p id={`restart-times-hint-${server.id}`} className={timesInvalid ? 'text-sm text-bad' : 'hint'}>
                {timesInvalid ? r.timesInvalid : r.timesHint(timeZone)}
              </p>
            </>
          ) : null}
          {server.nextRestartAt !== null && patch.restartSchedule === undefined ? <p className="hint">{r.next(formatDateTime(server.nextRestartAt))}</p> : null}
        </div>

        <div className="space-y-3">
          <Toggle
            checked={draft.idleStop}
            onChange={(value) => set({ idleStop: value })}
            label={i.label}
            description={i.hint}
            disabled={!idleStopAvailable && !draft.idleStop}
          />
          {idleStopAvailable ? null : (
            <Notice tone="info" title={i.unavailable.title}>
              {i.unavailable.body}
            </Notice>
          )}
          {draft.idleStop && idleStopAvailable ? (
            <>
              <label className="block space-y-1.5">
                <span className="label block">{i.minutes}</span>
                <input
                  inputMode="numeric"
                  className="input num w-32"
                  value={draft.idleMinutes}
                  aria-invalid={idleInvalid || undefined}
                  aria-describedby={`idle-stop-hint-${server.id}`}
                  onChange={(event) => set({ idleMinutes: event.target.value })}
                />
              </label>
              <p id={`idle-stop-hint-${server.id}`} className={idleInvalid ? 'text-sm text-bad' : 'hint'}>
                {idleInvalid ? i.minutesInvalid : i.minutesHint}
              </p>
            </>
          ) : null}
        </div>

        {isOwner ? (
          <div className="space-y-3">
            <div>
              <p className="font-medium">{l.title}</p>
              <p className="hint">{l.hint}</p>
            </div>
            {status === undefined || status.available || status.reason === null ? null : (
              <Notice tone="info" title={l.unavailable.title}>
                {l.unavailable[status.reason]}
              </Notice>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={l.memory} hint={system.data === undefined ? undefined : l.memoryHint(system.data.totalMemoryMb)}>
                {(props) => <input {...props} inputMode="numeric" className="input num" placeholder={l.none} value={draft.memory} onChange={(event) => set({ memory: event.target.value })} />}
              </Field>
              <Field label={l.cpu} hint={system.data === undefined ? undefined : l.cpuHint(system.data.cpuCount)}>
                {(props) => <input {...props} inputMode="numeric" className="input num" placeholder={l.none} value={draft.cpu} onChange={(event) => set({ cpu: event.target.value })} />}
              </Field>
            </div>
            {limitsInvalid ? <p className="hint text-bad">{l.invalid}</p> : null}
          </div>
        ) : null}

        {isOwner && (system.data?.sandbox.available === true || server.sandbox !== null) ? (
          <Field label={s.label} hint={s.hint}>
            {(props) => (
              <select {...props} className="input w-72" value={draft.sandbox} onChange={(event) => set({ sandbox: event.target.value as Draft['sandbox'] })}>
                <option value="inherit">{s.inherit(system.data?.sandbox.enabled === true)}</option>
                <option value="on">{s.on}</option>
                <option value="off">{s.off}</option>
              </select>
            )}
          </Field>
        ) : null}

        {error === null ? null : <ErrorNotice error={error} title={t.common.saveFailed} />}
        {done && !dirty ? <Notice tone="success">{t.common.runtime.saved}</Notice> : null}
        <Button type="submit" variant="primary" icon={Save} loading={busy} disabled={!dirty || invalid}>
          {t.common.runtime.save}
        </Button>
      </form>
    </Section>
  );
}
