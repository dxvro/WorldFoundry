import { useEffect, useState, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { serversApi } from '../lib/endpoints';
import { formatDateTime } from '../lib/format';
import type { ServerView } from '../lib/types';
import { Button, ErrorNotice, Toggle } from './ui';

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

// Planned restarts with a warning in the game; saved with its own button, apart from the settings around it.
export function RestartScheduleSettings({ server }: { server: ServerView }): ReactNode {
  const { t } = useI18n();
  const r = t.common.restartSchedule;
  const saved = server.restartSchedule;
  const [enabled, setEnabled] = useState(saved !== null);
  const [timesText, setTimesText] = useState((saved?.times ?? ['04:00']).join(', '));
  const [warn, setWarn] = useState(saved?.warnMinutes ?? 5);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const savedKey = JSON.stringify(saved);
  useEffect(() => {
    setEnabled(saved !== null);
    setTimesText((saved?.times ?? ['04:00']).join(', '));
    setWarn(saved?.warnMinutes ?? 5);
  }, [savedKey]);

  const times = parseTimes(timesText);
  const timeZone = saved?.timeZone ?? browserTimeZone();
  const next = enabled
    ? times === null
      ? null
      : { times, timeZone, warnMinutes: warn }
    : null;
  const invalid = enabled && times === null;
  const dirty = invalid || JSON.stringify(next) !== JSON.stringify(saved === null ? null : { times: saved.times, timeZone: saved.timeZone, warnMinutes: saved.warnMinutes });
  const warnOptions = WARN_OPTIONS.includes(warn) ? WARN_OPTIONS : [...WARN_OPTIONS, warn].sort((a, b) => a - b);

  const save = async (): Promise<void> => {
    if (invalid) return;
    setBusy(true);
    setError(null);
    setDone(false);
    try {
      await serversApi.update(server.id, { restartSchedule: next });
      setDone(true);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <Toggle
        checked={enabled}
        onChange={(value) => {
          setEnabled(value);
          setDone(false);
        }}
        label={r.label}
        description={r.hint}
      />
      {enabled ? (
        <div className="flex flex-wrap items-end gap-3">
          <label className="block space-y-1.5">
            <span className="label block">{r.times}</span>
            <input
              className="input num w-56"
              value={timesText}
              aria-invalid={invalid || undefined}
              aria-describedby="restart-times-hint"
              onChange={(event) => {
                setTimesText(event.target.value);
                setDone(false);
              }}
            />
          </label>
          <label className="block space-y-1.5">
            <span className="label block">{r.warn}</span>
            <select
              className="input w-48"
              value={warn}
              onChange={(event) => {
                setWarn(Number(event.target.value));
                setDone(false);
              }}
            >
              {warnOptions.map((minutes) => (
                <option key={minutes} value={minutes}>
                  {minutes === 0 ? r.warnNone : r.warnMinutes(minutes)}
                </option>
              ))}
            </select>
          </label>
        </div>
      ) : null}
      {enabled ? (
        <p id="restart-times-hint" className={invalid ? 'text-sm text-bad' : 'hint'}>
          {invalid ? r.timesInvalid : r.timesHint(timeZone)}
        </p>
      ) : null}
      {server.nextRestartAt !== null && !dirty ? <p className="hint">{r.next(formatDateTime(server.nextRestartAt))}</p> : null}
      {dirty || done ? (
        <div className="flex items-center gap-3">
          {dirty ? (
            <Button size="sm" loading={busy} disabled={invalid} onClick={() => void save()}>
              {r.save}
            </Button>
          ) : null}
          {done && !dirty ? <span className="hint">{r.saved}</span> : null}
        </div>
      ) : null}
      {error === null ? null : <ErrorNotice error={error} title={t.common.saveFailed} />}
    </div>
  );
}
