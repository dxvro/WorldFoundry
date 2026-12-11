import { Gauge } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { serversApi, systemApi } from '../lib/endpoints';
import type { ServerView } from '../lib/types';
import { useQuery } from '../lib/useQuery';
import { Button, ErrorNotice, Field, Notice } from './ui';

// "" → null (no limit), a whole number within the range → the number, anything else → undefined (invalid)
function parseLimit(text: string, min: number, max: number): number | null | undefined {
  const value = text.trim();
  if (value === '') return null;
  if (!/^\d+$/.test(value)) return undefined;
  const number = Number(value);
  return number >= min && number <= max ? number : undefined;
}

const text = (value: number | null): string => (value === null ? '' : String(value));

// Memory and CPU limits of a server (Linux cgroup v2), saved with their own button.
export function ResourceLimitsSettings({ server }: { server: ServerView }): ReactNode {
  const { t } = useI18n();
  const l = t.common.resourceLimits;
  const system = useQuery((signal) => systemApi.system(false, signal), []);
  const [memory, setMemory] = useState(text(server.memoryLimitMb));
  const [cpu, setCpu] = useState(text(server.cpuLimitPercent));
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => setMemory(text(server.memoryLimitMb)), [server.memoryLimitMb]);
  useEffect(() => setCpu(text(server.cpuLimitPercent)), [server.cpuLimitPercent]);

  const memoryLimitMb = parseLimit(memory, 256, 4 * 1024 * 1024);
  const cpuLimitPercent = parseLimit(cpu, 10, 100 * 1024);
  const invalid = memoryLimitMb === undefined || cpuLimitPercent === undefined;
  const dirty = memory.trim() !== text(server.memoryLimitMb) || cpu.trim() !== text(server.cpuLimitPercent);
  const status = system.data?.resourceLimits;

  const save = async (): Promise<void> => {
    if (invalid) return;
    setBusy(true);
    setError(null);
    setDone(false);
    try {
      await serversApi.update(server.id, { memoryLimitMb, cpuLimitPercent });
      setDone(true);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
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
          {(props) => (
            <input
              {...props}
              inputMode="numeric"
              className="input num"
              placeholder={l.none}
              value={memory}
              onChange={(event) => {
                setMemory(event.target.value);
                setDone(false);
              }}
            />
          )}
        </Field>
        <Field label={l.cpu} hint={system.data === undefined ? undefined : l.cpuHint(system.data.cpuCount)}>
          {(props) => (
            <input
              {...props}
              inputMode="numeric"
              className="input num"
              placeholder={l.none}
              value={cpu}
              onChange={(event) => {
                setCpu(event.target.value);
                setDone(false);
              }}
            />
          )}
        </Field>
      </div>
      {invalid ? <p className="hint text-bad">{l.invalid}</p> : null}
      {error === null ? null : <ErrorNotice error={error} title={t.common.saveFailed} />}
      {done ? <Notice tone="success">{l.saved}</Notice> : null}
      <Button icon={Gauge} loading={busy} disabled={!dirty || invalid} onClick={() => void save()}>
        {l.save}
      </Button>
    </div>
  );
}
