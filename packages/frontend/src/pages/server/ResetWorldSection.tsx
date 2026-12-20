import { Eraser } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Dialog } from '../../components/Dialog';
import { Button, ErrorNotice, Field, Notice, Section, Spinner } from '../../components/ui';
import { useI18n } from '../../i18n';
import { systemApi } from '../../lib/endpoints';
import type { RuntimeStatus, ServerView } from '../../lib/types';
import { useQuery } from '../../lib/useQuery';
import { worldApi } from '../../lib/world';

const runningStates: ReadonlySet<string> = new Set(['preparing', 'starting', 'online', 'stopping']);

// Removes the world so the game creates a new one, for every game. Without a backup nothing can be brought back, so the
// name of the server has to be typed then, as for deleting it.
export function ResetWorldSection({ server, status, onReset }: { server: ServerView; status: RuntimeStatus; onReset: () => void }): ReactNode {
  const { t } = useI18n();
  const r = t.server.world.reset;
  const satisfactory = server.game === 'satisfactory';
  const system = useQuery((signal) => systemApi.system(false, signal), [], satisfactory);
  const [open, setOpen] = useState(false);
  const [backup, setBackup] = useState(true);
  const [typed, setTyped] = useState('');
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<'backup' | 'none' | null>(null);
  const stopped = !runningStates.has(status.state);

  // on Windows all Satisfactory servers of an account share the save games; the backend refuses as well
  if (satisfactory && system.error === null && system.data?.platform !== 'linux') return null;

  const openDialog = (): void => {
    setBackup(true);
    setTyped('');
    setError(null);
    setResult(null);
    setOpen(true);
  };
  const close = (): void => {
    if (!working) setOpen(false);
  };

  const run = async (): Promise<void> => {
    setWorking(true);
    setError(null);
    try {
      const { safety } = await worldApi.reset(server.id, backup);
      setResult(safety === null ? 'none' : 'backup');
      setOpen(false);
      onReset();
    } catch (cause) {
      setError(cause);
    } finally {
      setWorking(false);
    }
  };

  const gameNote = r.gameNotes[server.game];
  // Satisfactory does not create a world by itself
  const next = (satisfactory ? gameNote : undefined) ?? r.newWorld;
  return (
    <Section title={r.title} description={r.description(next)}>
      {result === null ? null : (
        <Notice tone="success" title={r.doneTitle} className="mb-3">
          {result === 'backup' ? `${next} ${r.doneWithBackup}` : next}
        </Notice>
      )}
      <Button variant="danger" icon={Eraser} disabled={!stopped} title={stopped ? undefined : r.locked} onClick={openDialog}>
        {r.open}
      </Button>
      {stopped ? null : <p className="hint mt-2">{r.locked}</p>}
      <Dialog
        open={open}
        title={r.dialogTitle}
        onClose={close}
        footer={
          <>
            <Button onClick={close} disabled={working}>
              {t.common.cancel}
            </Button>
            <Button variant="danger-solid" icon={Eraser} loading={working} disabled={!stopped || (!backup && typed !== server.name)} onClick={() => void run()}>
              {backup ? r.confirmWithBackup : r.confirmWithoutBackup}
            </Button>
          </>
        }
      >
        <Notice tone="warn" title={r.lostTitle}>
          <p>{r.lost}</p>
          {gameNote === undefined ? null : <p className="mt-2">{gameNote}</p>}
        </Notice>
        <p className="text-dim">{r.stays}</p>
        <fieldset className="space-y-2 rounded-lg border border-line-strong bg-canvas p-3" disabled={working}>
          <legend className="px-1 font-medium">{r.question}</legend>
          <label className="flex cursor-pointer items-start gap-3">
            <input type="radio" name="reset-backup" checked={backup} onChange={() => setBackup(true)} className="mt-1 size-5 shrink-0 accent-[var(--color-accent)]" />
            <span>
              {r.withBackup}
              <span className="hint block">{r.withBackupHint}</span>
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-3">
            <input type="radio" name="reset-backup" checked={!backup} onChange={() => setBackup(false)} className="mt-1 size-5 shrink-0 accent-[var(--color-bad)]" />
            <span>
              {r.withoutBackup}
              <span className="hint block">{r.withoutBackupHint}</span>
            </span>
          </label>
        </fieldset>
        {backup ? null : (
          <Field label={t.config.danger.typeName(server.name)}>
            {(props) => <input {...props} className="input" value={typed} disabled={working} autoComplete="off" spellCheck={false} onChange={(event) => setTyped(event.target.value)} />}
          </Field>
        )}
        {working ? (
          <p role="status" className="flex items-center gap-2 text-dim">
            <Spinner />
            {backup ? r.workingWithBackup : r.working}
          </p>
        ) : null}
        {error === null ? null : <ErrorNotice error={error} title={r.failedTitle} />}
      </Dialog>
    </Section>
  );
}
