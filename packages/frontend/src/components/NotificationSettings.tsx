import { BellRing, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { notificationsApi } from '../lib/endpoints';
import { formatDateTime } from '../lib/format';
import type { NotificationEvent, NotificationFormat, NotificationTargetUpdate, NotificationTargetView } from '../lib/types';
import { useQuery } from '../lib/useQuery';
import { useLive } from '../live/LiveProvider';
import { Dialog } from './Dialog';
import { Button, ErrorNotice, Field, LoadingBlock, Notice, Section, Switch, Toggle } from './ui';

const MAX_TARGETS = 10;

const ALERT_EVENTS: readonly NotificationEvent[] = [
  'crash',
  'crashGaveUp',
  'backupFailed',
  'backupCopyFailed',
  'backupBroken',
  'diskLow',
  'loginBlocked',
  'update',
  'modUpdates',
];

const ACTIVITY_EVENTS: readonly NotificationEvent[] = ['serverStarted', 'serverStopped', 'playerJoined', 'playerLeft'];

const ALL_EVENTS: readonly NotificationEvent[] = [...ALERT_EVENTS, ...ACTIVITY_EVENTS];

const DEFAULT_EVENTS: Record<NotificationEvent, boolean> = {
  crash: true,
  crashGaveUp: true,
  backupFailed: true,
  backupCopyFailed: true,
  backupBroken: true,
  diskLow: true,
  loginBlocked: true,
  update: true,
  modUpdates: true,
  serverStarted: false,
  serverStopped: false,
  playerJoined: false,
  playerLeft: false,
};

interface Draft {
  name: string;
  format: NotificationFormat;
  url: string;
  enabled: boolean;
  events: Record<NotificationEvent, boolean>;
  // null: all servers
  servers: string[] | null;
}

const emptyDraft = (): Draft => ({
  name: '',
  format: 'discord',
  url: '',
  enabled: true,
  events: { ...DEFAULT_EVENTS },
  servers: null,
});

function draftFromTarget(target: NotificationTargetView): Draft {
  return {
    name: target.name,
    format: target.format,
    // full URL is never returned; empty means "keep stored URL"
    url: '',
    enabled: target.enabled,
    events: { ...DEFAULT_EVENTS, ...target.events },
    servers: target.servers === null ? null : [...target.servers],
  };
}

function TargetForm({
  draft,
  onChange,
  editing,
}: {
  draft: Draft;
  onChange: (draft: Draft) => void;
  editing: NotificationTargetView | null;
}): ReactNode {
  const { t } = useI18n();
  const n = t.system.notifications;
  const { state } = useLive();
  const servers = state.servers ?? [];

  const toggleEvent = (key: NotificationEvent, checked: boolean): void => {
    onChange({ ...draft, events: { ...draft.events, [key]: checked } });
  };

  const toggleServer = (id: string, checked: boolean): void => {
    const list = draft.servers ?? [];
    onChange({ ...draft, servers: checked ? [...list, id] : list.filter((entry) => entry !== id) });
  };

  return (
    <div className="space-y-4">
      <Field label={n.name}>
        {(props) => (
          <input
            {...props}
            className="input w-full"
            autoComplete="off"
            maxLength={60}
            required
            placeholder={n.namePlaceholder}
            value={draft.name}
            onChange={(event) => onChange({ ...draft, name: event.target.value })}
          />
        )}
      </Field>

      <Field label={n.format}>
        {(props) => (
          <select
            {...props}
            className="input w-full"
            value={draft.format}
            onChange={(event) => onChange({ ...draft, format: event.target.value as NotificationFormat })}
          >
            <option value="discord">{n.formats.discord}</option>
            <option value="ntfy">{n.formats.ntfy}</option>
            <option value="json">{n.formats.json}</option>
          </select>
        )}
      </Field>

      <Field label={editing === null ? n.url : n.newUrl} hint={editing === null ? n.urlHint : n.urlKeepHint(editing.urlHint)}>
        {(props) => (
          <input
            {...props}
            className="input w-full"
            type="url"
            inputMode="url"
            autoComplete="off"
            required={editing === null}
            placeholder="https://discord.com/api/webhooks/…"
            value={draft.url}
            onChange={(event) => onChange({ ...draft, url: event.target.value })}
          />
        )}
      </Field>

      <Toggle
        checked={draft.enabled}
        onChange={(enabled) => onChange({ ...draft, enabled })}
        label={n.enabled}
        description={n.enabledDescription}
      />

      <fieldset className="space-y-2">
        <legend className="label">{n.alertEvents}</legend>
        <div className="space-y-2">
          {ALERT_EVENTS.map((key) => (
            <label key={key} className="flex cursor-pointer items-start gap-2.5 py-0.5 text-sm">
              <input
                type="checkbox"
                className="mt-1 shrink-0"
                checked={draft.events[key]}
                onChange={(event) => toggleEvent(key, event.target.checked)}
              />
              <span>{n.events[key]}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="space-y-2">
        <legend className="label">{n.activityEvents}</legend>
        <p className="hint">{n.playerBundleHint}</p>
        <div className="space-y-2">
          {ACTIVITY_EVENTS.map((key) => (
            <label key={key} className="flex cursor-pointer items-start gap-2.5 py-0.5 text-sm">
              <input
                type="checkbox"
                className="mt-1 shrink-0"
                checked={draft.events[key]}
                onChange={(event) => toggleEvent(key, event.target.checked)}
              />
              <span>{n.events[key]}</span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="space-y-2">
        <legend className="label">{n.servers}</legend>
        <p className="hint">{n.serversHint}</p>
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <input
            type="radio"
            name="notify-server-scope"
            checked={draft.servers === null}
            onChange={() => onChange({ ...draft, servers: null })}
          />
          {n.allServers}
        </label>
        <label className="flex cursor-pointer items-center gap-2 text-sm">
          <input
            type="radio"
            name="notify-server-scope"
            checked={draft.servers !== null}
            onChange={() => onChange({ ...draft, servers: draft.servers ?? [] })}
          />
          {n.someServers}
        </label>
        {draft.servers === null ? null : servers.length === 0 ? (
          <p className="hint pl-6">{n.noServersYet}</p>
        ) : (
          <div className="space-y-1.5 pl-6">
            <div className="grid gap-1.5 sm:grid-cols-2">
              {servers.map((server) => (
                <label key={server.id} className="flex cursor-pointer items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={draft.servers?.includes(server.id) === true}
                    onChange={(event) => toggleServer(server.id, event.target.checked)}
                  />
                  <span className="truncate">{server.name}</span>
                </label>
              ))}
            </div>
            {draft.servers.length === 0 ? <p className="hint">{n.noServersSelected}</p> : null}
          </div>
        )}
      </fieldset>
    </div>
  );
}

// System > Notifications: up to 10 webhook targets (Discord, ntfy or JSON), each with its own events, server filter and delivery status
export function NotificationsSection(): ReactNode {
  const { t } = useI18n();
  const n = t.system.notifications;
  const { state } = useLive();
  const query = useQuery((signal) => notificationsApi.list(signal), []);
  const [editing, setEditing] = useState<NotificationTargetView | 'new' | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [removing, setRemoving] = useState<NotificationTargetView | null>(null);
  const [busy, setBusy] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [message, setMessage] = useState<string | null>(null);

  const targets = query.data;
  const serverName = (id: string): string => state.servers?.find((server) => server.id === id)?.name ?? id;

  const replaceTarget = (updated: NotificationTargetView): void => {
    if (targets === undefined) return;
    query.setData(targets.map((entry) => (entry.id === updated.id ? updated : entry)));
  };

  const open = (target: NotificationTargetView | 'new'): void => {
    setError(null);
    setMessage(null);
    setDraft(target === 'new' ? emptyDraft() : draftFromTarget(target));
    setEditing(target);
  };

  const close = (): void => {
    if (!busy) setEditing(null);
  };

  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (editing === null) return;
    setBusy(true);
    setError(null);
    try {
      if (editing === 'new') {
        const created = await notificationsApi.create({
          name: draft.name.trim(),
          format: draft.format,
          url: draft.url.trim(),
          enabled: draft.enabled,
          events: draft.events,
          servers: draft.servers,
        });
        if (targets !== undefined) query.setData([...targets, created]);
        else query.reload();
        setMessage(n.created(created.name));
      } else {
        const change: NotificationTargetUpdate = {};
        const trimmedName = draft.name.trim();
        const trimmedUrl = draft.url.trim();
        if (trimmedName !== editing.name) change.name = trimmedName;
        if (draft.format !== editing.format) change.format = draft.format;
        if (trimmedUrl !== '') change.url = trimmedUrl;
        if (draft.enabled !== editing.enabled) change.enabled = draft.enabled;
        if (ALL_EVENTS.some((key) => draft.events[key] !== editing.events[key])) change.events = draft.events;
        if (JSON.stringify(draft.servers) !== JSON.stringify(editing.servers)) change.servers = draft.servers;
        if (Object.keys(change).length > 0) {
          replaceTarget(await notificationsApi.update(editing.id, change));
        }
        setMessage(n.saved);
      }
      setEditing(null);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  const toggleEnabled = async (target: NotificationTargetView, enabled: boolean): Promise<void> => {
    setTogglingId(target.id);
    setError(null);
    setMessage(null);
    try {
      replaceTarget(await notificationsApi.update(target.id, { enabled }));
    } catch (cause) {
      setError(cause);
    } finally {
      setTogglingId(null);
    }
  };

  const remove = async (): Promise<void> => {
    if (removing === null) return;
    setBusy(true);
    setError(null);
    try {
      await notificationsApi.remove(removing.id);
      if (targets !== undefined) query.setData(targets.filter((entry) => entry.id !== removing.id));
      else query.reload();
      setMessage(n.removed(removing.name));
      setRemoving(null);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  const test = async (target: NotificationTargetView): Promise<void> => {
    setTestingId(target.id);
    setError(null);
    setMessage(null);
    try {
      const result = await notificationsApi.test(target.id);
      replaceTarget({ ...target, lastResult: result.lastResult });
      setMessage(n.testSent(target.name));
    } catch (cause) {
      setError(cause);
      // reload so the failed lastResult recorded by the backend appears on the target
      query.reload();
    } finally {
      setTestingId(null);
    }
  };

  const atLimit = targets !== undefined && targets.length >= MAX_TARGETS;
  const activeEventCount = (target: NotificationTargetView): number => ALL_EVENTS.filter((key) => target.events[key]).length;
  const scopeLabel = (target: NotificationTargetView): string =>
    target.servers === null
      ? n.allServersShort
      : target.servers.length === 0
        ? n.serverCount(0)
        : target.servers.map(serverName).join(', ');

  return (
    <Section
      title={n.title}
      description={n.description}
      {...(targets === undefined
        ? {}
        : {
            action: (
              <Button
                size="sm"
                icon={Plus}
                disabled={atLimit}
                {...(atLimit ? { title: n.limitReached(MAX_TARGETS) } : {})}
                onClick={() => open('new')}
              >
                {n.add}
              </Button>
            ),
          })}
    >
      {targets === undefined ? (
        query.error === null ? (
          <LoadingBlock label={n.loading} />
        ) : (
          <ErrorNotice error={query.error} />
        )
      ) : (
        <div className="space-y-3">
          {targets.length === 0 ? (
            <p className="hint">{n.empty}</p>
          ) : (
            <ul className="divide-y divide-line">
              {targets.map((target) => (
                <li key={target.id} className="flex flex-col gap-3 py-3 sm:flex-row sm:items-start">
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="font-medium">
                      <span className={target.enabled ? '' : 'text-dim'}>{target.name}</span>
                      <span className="text-dim"> · {n.formatShort[target.format]}</span>
                      {target.enabled ? null : <span className="text-dim"> · {n.disabled}</span>}
                    </p>
                    <p className="font-mono text-xs break-all text-dim">{target.urlHint}</p>
                    <p className="hint">
                      {scopeLabel(target)} · {n.eventCount(activeEventCount(target))}
                    </p>
                    {target.lastResult === null ? (
                      <p className="hint">{n.lastNone}</p>
                    ) : target.lastResult.ok ? (
                      <p className="text-xs text-ok">{n.lastOk(formatDateTime(target.lastResult.at))}</p>
                    ) : (
                      <p className="text-xs break-words text-bad">
                        {n.lastFailed(formatDateTime(target.lastResult.at), target.lastResult.error ?? t.common.unknownError)}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <Switch
                      checked={target.enabled}
                      onChange={(enabled) => void toggleEnabled(target, enabled)}
                      disabled={togglingId === target.id}
                      label={n.toggleEnabled(target.name)}
                    />
                    <Button
                      size="sm"
                      icon={BellRing}
                      loading={testingId === target.id}
                      aria-label={n.testLabel(target.name)}
                      onClick={() => void test(target)}
                    >
                      {n.test}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      iconOnly
                      icon={Pencil}
                      aria-label={n.edit(target.name)}
                      onClick={() => open(target)}
                    />
                    <Button
                      size="sm"
                      variant="danger"
                      iconOnly
                      icon={Trash2}
                      aria-label={n.remove(target.name)}
                      onClick={() => {
                        setError(null);
                        setRemoving(target);
                      }}
                    />
                  </div>
                </li>
              ))}
            </ul>
          )}
          {message === null ? null : <Notice tone="success">{message}</Notice>}
          {error !== null && editing === null && removing === null ? <ErrorNotice error={error} /> : null}
        </div>
      )}

      <Dialog
        open={editing !== null}
        title={editing === 'new' ? n.add : editing === null ? '' : n.edit(editing.name)}
        onClose={close}
      >
        <form onSubmit={(event) => void save(event)} className="space-y-4">
          <TargetForm draft={draft} onChange={setDraft} editing={editing === 'new' ? null : editing} />
          {error === null ? null : <ErrorNotice error={error} />}
          <div className="flex flex-wrap justify-end gap-2">
            <Button disabled={busy} onClick={close}>
              {n.cancel}
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={busy}
              disabled={draft.name.trim() === '' || (editing === 'new' && draft.url.trim() === '')}
            >
              {editing === 'new' ? n.create : n.save}
            </Button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={removing !== null}
        title={removing === null ? '' : n.removeTitle(removing.name)}
        onClose={() => {
          if (!busy) setRemoving(null);
        }}
        footer={
          <>
            <Button disabled={busy} onClick={() => setRemoving(null)}>
              {n.cancel}
            </Button>
            <Button variant="danger-solid" icon={Trash2} loading={busy} onClick={() => void remove()}>
              {n.removeConfirm}
            </Button>
          </>
        }
      >
        <p className="text-dim">{n.removeText}</p>
        {error === null ? null : <ErrorNotice error={error} className="mt-3" />}
      </Dialog>
    </Section>
  );
}
