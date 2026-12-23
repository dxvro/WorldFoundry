import { Download, ExternalLink, RefreshCw, Trash2 } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Button, ErrorNotice, Field, LoadingBlock, Notice, ProgressBar, Section, Switch } from '../../components/ui';
import { useI18n } from '../../i18n';
import { terrariaModsApi, type TerrariaMod, type TerrariaModsChange } from '../../lib/endpoints';
import { Link, serverPath } from '../../lib/router';
import type { RuntimeStatus, ServerView } from '../../lib/types';
import { useQuery } from '../../lib/useQuery';

const WORKSHOP = 'https://steamcommunity.com/app/1281930/workshop/';
const POLL_MS = 2000;
const isActive = (status: RuntimeStatus): boolean => status.state === 'preparing' || status.state === 'starting' || status.state === 'online' || status.state === 'stopping';
const workshopUrl = (id: string): string => `https://steamcommunity.com/sharedfiles/filedetails/?id=${encodeURIComponent(id)}`;

// Mods of a Terraria server with tModLoader, by their link in the Steam Workshop
export function TerrariaModsTab({ server, status }: { server: ServerView; status: RuntimeStatus }): ReactNode {
  const { t } = useI18n();
  const m = t.terrariaMods;
  const list = useQuery((signal) => terrariaModsApi.list(server.id, signal), [server.id, server.installState]);
  const { reload } = list;
  const [input, setInput] = useState('');
  const [found, setFound] = useState<{ updates: string[]; gone: string[] }>({ updates: [], gone: [] });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [unchecked, setUnchecked] = useState<string[]>([]);
  const task = list.data?.task ?? null;
  const working = busy !== null || task !== null;

  // the step of a change, also of one that was started in another window
  useEffect(() => {
    if (!working) return;
    const timer = setInterval(reload, POLL_MS);
    return () => clearInterval(timer);
  }, [working, reload]);

  if (list.data === undefined) return list.error === null ? <LoadingBlock /> : <ErrorNotice error={list.error} action={<Button size="sm" onClick={reload}>{t.common.retry}</Button>} />;
  const { data } = list;
  if (!data.tmodloader) {
    return (
      <Notice tone="info" title={m.vanilla} action={<Link to={serverPath(server.id, 'config')} className="link-btn text-sm">{m.settings}</Link>}>
        {m.vanillaText}
      </Notice>
    );
  }
  const locked = isActive(status) || data.version === null;
  const blocked = locked || working;

  const run = async (key: string, action: () => Promise<string>): Promise<void> => {
    setBusy(key);
    setError(null);
    setNotice(null);
    setUnchecked([]);
    try {
      setNotice(await action());
    } catch (caught) {
      setError(caught);
    } finally {
      reload();
      setBusy(null);
    }
  };
  const changed = ({ mods, unchecked: names }: TerrariaModsChange): string => {
    setUnchecked(names);
    setFound((before) => ({ ...before, updates: before.updates.filter((name) => !mods.some((mod) => mod.name === name)) }));
    return mods.length === 0 ? m.upToDate : m.installedNotice(mods.map((mod) => `${mod.displayName} ${mod.version}`).join(', '));
  };
  const nameOf = (name: string): string => data.mods.find((mod) => mod.name === name)?.displayName ?? name;
  const updates = found.updates.filter((name) => data.mods.some((mod) => mod.name === name));

  const install = (event: FormEvent): void => {
    event.preventDefault();
    void run('install', async () => {
      const text = changed(await terrariaModsApi.install(server.id, input.trim()));
      setInput('');
      return text;
    });
  };
  const check = (): void =>
    void run('check', async () => {
      const result = await terrariaModsApi.updates(server.id);
      setFound(result);
      return result.updates.length === 0 ? m.upToDate : m.updatesFound(result.updates.length);
    });
  const toggle = (mod: TerrariaMod, enabled: boolean): void =>
    void run(`switch ${mod.name}`, async () => {
      const names = (await terrariaModsApi.setEnabled(server.id, mod.name, enabled)).changed.map(nameOf).join(', ');
      return enabled ? m.switchedOn(names) : m.switchedOff(names);
    });

  return (
    <div className="space-y-4">
      <p className="max-w-3xl text-dim">{m.intro}</p>
      <p className="max-w-3xl text-dim">{m.security}</p>
      {data.version === null ? <Notice tone="warn">{m.notInstalled}</Notice> : isActive(status) ? <Notice tone="warn">{m.stopFirst}</Notice> : null}
      {data.programUpdated ? <Notice tone="warn">{m.programUpdated}</Notice> : null}

      <Section
        title={m.add}
        action={
          <a href={WORKSHOP} target="_blank" rel="noopener noreferrer" className="link-btn gap-1 text-sm">
            <ExternalLink aria-hidden className="size-3.5" />
            {m.openWorkshop}
          </a>
        }
      >
        <div className="space-y-3">
          <form className="flex flex-wrap items-end gap-2" onSubmit={install}>
            <Field label={m.addLabel} hint={m.addHint} className="min-w-0 flex-1">
              {(props) => <input {...props} className="input num" value={input} maxLength={500} disabled={blocked} onChange={(event) => setInput(event.target.value)} />}
            </Field>
            <Button type="submit" variant="primary" icon={Download} loading={busy === 'install'} disabled={blocked || input.trim() === ''}>
              {m.install}
            </Button>
          </form>
          {task === null ? null : (
            <div className="space-y-1" role="status">
              <ProgressBar percent={null} label={m.steps[task.step]} />
              <p className="hint">
                {m.steps[task.step]}
                {task.names.length === 0 ? '' : ` ${m.stepNames(task.names.join(', '))}`}
              </p>
            </div>
          )}
          {error === null ? null : <ErrorNotice error={error} />}
          {notice === null ? null : <Notice tone="success">{notice}</Notice>}
          {unchecked.length === 0 ? null : <Notice tone="warn">{m.unchecked(unchecked.join(', '))}</Notice>}
        </div>
      </Section>

      <Section
        title={m.installed}
        action={
          data.mods.length === 0 ? undefined : (
            <span className="flex flex-wrap gap-2">
              <Button size="sm" icon={RefreshCw} loading={busy === 'check'} disabled={data.version === null || working} onClick={check}>
                {m.check}
              </Button>
              {updates.length === 0 ? null : (
                <Button size="sm" variant="primary" icon={Download} loading={busy === 'update'} disabled={blocked} onClick={() => void run('update', async () => changed(await terrariaModsApi.update(server.id)))}>
                  {m.updateAll(updates.length)}
                </Button>
              )}
            </span>
          )
        }
      >
        {data.mods.length === 0 ? (
          <p className="hint">{m.none}</p>
        ) : (
          <ul className="space-y-2" aria-label={m.installed}>
            {data.mods.map((mod) => (
              <li key={mod.name} className="flex flex-wrap items-center gap-3 well p-3">
                <Switch checked={mod.enabled} label={m.enable(mod.displayName)} disabled={blocked} onChange={(enabled) => toggle(mod, enabled)} />
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium break-words">{mod.displayName}</span>
                    <span className="chip">{m.sides[mod.side]}</span>
                    {updates.includes(mod.name) ? <span className="chip chip-accent">{m.hasUpdate}</span> : null}
                  </p>
                  <p className="num hint break-words">
                    {m.version(mod.name, mod.version)}
                    {mod.neededBy.length === 0 ? '' : ` · ${m.neededBy(mod.neededBy.join(', '))}`}
                  </p>
                  {mod.incomplete === true ? <p className="text-sm text-warn">{m.incomplete}</p> : null}
                  {mod.side === 'client' ? <p className="text-sm text-warn">{m.clientOnly}</p> : null}
                  {found.gone.includes(mod.name) ? <p className="text-sm text-warn">{m.gone}</p> : null}
                </div>
                <a href={workshopUrl(mod.workshopId)} target="_blank" rel="noopener noreferrer" className="link-btn gap-1 text-sm">
                  <ExternalLink aria-hidden className="size-3.5" />
                  {m.open}
                </a>
                {updates.includes(mod.name) || mod.incomplete === true ? (
                  <Button size="sm" icon={Download} aria-label={m.updateLabel(mod.displayName)} loading={busy === `update ${mod.name}`} disabled={blocked} onClick={() => void run(`update ${mod.name}`, async () => changed(await terrariaModsApi.update(server.id, mod.name)))}>
                    {m.update}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="danger"
                  icon={Trash2}
                  aria-label={m.removeLabel(mod.displayName)}
                  loading={busy === `remove ${mod.name}`}
                  disabled={blocked}
                  onClick={() =>
                    void run(`remove ${mod.name}`, async () => {
                      await terrariaModsApi.remove(server.id, mod.name);
                      return m.removed(mod.displayName);
                    })
                  }
                >
                  {m.remove}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Section>

      {data.own.length === 0 ? null : (
        <Section title={m.own} description={m.ownHint}>
          <ul className="space-y-2" aria-label={m.own}>
            {data.own.map((mod) => (
              <li key={mod.file} className="well p-3">
                <p className="font-medium break-words">{mod.name ?? mod.file}</p>
                <p className="num hint break-words">
                  {m.version(mod.file, mod.version ?? '')} · {mod.enabled ? m.ownOn : m.ownOff}
                </p>
                {mod.name === null ? <p className="text-sm text-warn">{m.ownUnreadable}</p> : null}
              </li>
            ))}
          </ul>
        </Section>
      )}
    </div>
  );
}
