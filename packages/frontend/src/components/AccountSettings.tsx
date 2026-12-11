import { Pencil, Plus, Trash2, UserRound } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { authApi, type AccountInput } from '../lib/endpoints';
import { formatDateTime } from '../lib/format';
import type { AccountView } from '../lib/types';
import { useQuery } from '../lib/useQuery';
import { useLive } from '../live/LiveProvider';
import { Dialog } from './Dialog';
import { Button, ErrorNotice, Field, LoadingBlock, Notice, Section } from './ui';

type Role = AccountInput['role'];

interface Draft {
  name: string;
  password: string;
  role: Role;
  // null: every server
  servers: string[] | null;
}

const EMPTY: Draft = { name: '', password: '', role: 'operator', servers: null };

// The form of the dialog: name, password, role and the servers the account may use
function AccountForm({ draft, onChange, editing }: { draft: Draft; onChange: (draft: Draft) => void; editing: boolean }): ReactNode {
  const { t } = useI18n();
  const a = t.accounts;
  const { state } = useLive();
  const servers = state.servers ?? [];
  const toggleServer = (id: string, on: boolean): void => {
    const list = draft.servers ?? [];
    onChange({ ...draft, servers: on ? [...list, id] : list.filter((entry) => entry !== id) });
  };
  return (
    <div className="space-y-4">
      <Field label={a.name} hint={a.nameHint}>
        {(props) => (
          <input
            {...props}
            className="input w-full"
            autoComplete="off"
            maxLength={32}
            required
            value={draft.name}
            onChange={(event) => onChange({ ...draft, name: event.target.value })}
          />
        )}
      </Field>
      <Field label={editing ? a.newPassword : a.password} hint={editing ? a.newPasswordHint : a.passwordHint}>
        {(props) => (
          <input
            {...props}
            className="input w-full"
            type="password"
            autoComplete="new-password"
            data-1p-ignore
            required={!editing}
            value={draft.password}
            onChange={(event) => onChange({ ...draft, password: event.target.value })}
          />
        )}
      </Field>
      <fieldset className="space-y-2">
        <legend className="label">{a.role}</legend>
        {(['operator', 'guest'] as const).map((role) => (
          <label key={role} className="flex cursor-pointer items-start gap-2">
            <input type="radio" name="account-role" className="mt-1" checked={draft.role === role} onChange={() => onChange({ ...draft, role })} />
            <span>
              <span className="font-medium">{a.roles[role]}</span>
              <span className="hint block">{a.roleHints[role]}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <fieldset className="space-y-2">
        <legend className="label">{a.servers}</legend>
        <label className="flex cursor-pointer items-center gap-2">
          <input type="radio" name="account-scope" checked={draft.servers === null} onChange={() => onChange({ ...draft, servers: null })} />
          {a.allServers}
        </label>
        <label className="flex cursor-pointer items-center gap-2">
          <input type="radio" name="account-scope" checked={draft.servers !== null} onChange={() => onChange({ ...draft, servers: draft.servers ?? [] })} />
          {a.someServers}
        </label>
        {draft.servers === null ? null : servers.length === 0 ? (
          <p className="hint pl-6">{a.noServersYet}</p>
        ) : (
          <div className="grid gap-1 pl-6 sm:grid-cols-2">
            {servers.map((server) => (
              <label key={server.id} className="flex cursor-pointer items-center gap-2">
                <input type="checkbox" checked={draft.servers?.includes(server.id) === true} onChange={(event) => toggleServer(server.id, event.target.checked)} />
                <span className="truncate">{server.name}</span>
              </label>
            ))}
          </div>
        )}
      </fieldset>
    </div>
  );
}

// System > Accounts: the owner creates, changes and deletes the accounts of friends
export function AccountsSection(): ReactNode {
  const { t } = useI18n();
  const a = t.accounts;
  const { authRequired } = useAuth();
  const { state } = useLive();
  const query = useQuery((signal) => authApi.users(signal), []);
  const [editing, setEditing] = useState<AccountView | 'new' | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [removing, setRemoving] = useState<AccountView | null>(null);

  const serverName = (id: string): string => state.servers?.find((server) => server.id === id)?.name ?? id;
  const open = (account: AccountView | 'new'): void => {
    setError(null);
    setMessage(null);
    setDraft(account === 'new' ? EMPTY : { name: account.name, password: '', role: account.role, servers: account.servers });
    setEditing(account);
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
        const created = await authApi.createUser(draft);
        setMessage(a.created(created.name));
      } else {
        const change: Partial<AccountInput> = {};
        if (draft.name !== editing.name) change.name = draft.name;
        if (draft.password !== '') change.password = draft.password;
        if (draft.role !== editing.role) change.role = draft.role;
        if (JSON.stringify(draft.servers) !== JSON.stringify(editing.servers)) change.servers = draft.servers;
        if (Object.keys(change).length > 0) await authApi.updateUser(editing.id, change);
        setMessage(a.saved);
      }
      setEditing(null);
      query.reload();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (): Promise<void> => {
    if (removing === null) return;
    setBusy(true);
    setError(null);
    try {
      await authApi.deleteUser(removing.id);
      setRemoving(null);
      query.reload();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  const list = query.data;
  return (
    <Section
      title={a.title}
      description={a.intro}
      action={
        authRequired ? (
          <Button size="sm" icon={Plus} onClick={() => open('new')}>
            {a.add}
          </Button>
        ) : undefined
      }
    >
      {!authRequired ? (
        <Notice>{a.needsLogin}</Notice>
      ) : list === undefined ? (
        query.error === null ? (
          <LoadingBlock label={t.common.loading} />
        ) : (
          <ErrorNotice error={query.error} />
        )
      ) : (
        <div className="space-y-3">
          {list.length === 0 ? (
            <p className="hint">{a.empty}</p>
          ) : (
            <ul className="divide-y divide-line">
              {list.map((account) => (
                <li key={account.id} className="flex flex-wrap items-center gap-3 py-2.5">
                  <UserRound aria-hidden className="size-4 shrink-0 text-dim" />
                  <div className="min-w-0 flex-1">
                    <p className="font-medium">
                      {account.name} <span className="text-dim">· {a.roles[account.role]}</span>
                    </p>
                    <p className="hint">
                      {account.servers === null ? a.everything : account.servers.length === 0 ? a.serverCount(0) : account.servers.map(serverName).join(', ')}
                      {' · '}
                      {account.lastLoginAt === null ? a.neverLoggedIn : a.lastLogin(formatDateTime(account.lastLoginAt))}
                    </p>
                  </div>
                  <Button size="sm" variant="ghost" iconOnly icon={Pencil} aria-label={a.edit(account.name)} onClick={() => open(account)} />
                  <Button size="sm" variant="danger" iconOnly icon={Trash2} aria-label={a.remove(account.name)} onClick={() => setRemoving(account)} />
                </li>
              ))}
            </ul>
          )}
          {message === null ? null : <p className="hint">{message}</p>}
          {error !== null && editing === null && removing === null ? <ErrorNotice error={error} /> : null}
        </div>
      )}

      <Dialog open={editing !== null} title={editing === 'new' ? a.add : editing === null ? '' : a.edit(editing.name)} onClose={close}>
        <form onSubmit={(event) => void save(event)} className="space-y-4">
          <AccountForm draft={draft} onChange={setDraft} editing={editing !== 'new'} />
          {error === null ? null : <ErrorNotice error={error} />}
          <div className="flex flex-wrap justify-end gap-2">
            <Button disabled={busy} onClick={close}>
              {a.cancel}
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={busy}
              disabled={draft.name.trim().length < 2 || (editing === 'new' && draft.password === '') || (draft.servers !== null && draft.servers.length === 0)}
            >
              {editing === 'new' ? a.create : a.save}
            </Button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={removing !== null}
        title={removing === null ? '' : a.removeTitle(removing.name)}
        onClose={() => {
          if (!busy) setRemoving(null);
        }}
        footer={
          <>
            <Button disabled={busy} onClick={() => setRemoving(null)}>
              {a.cancel}
            </Button>
            <Button variant="danger-solid" icon={Trash2} loading={busy} onClick={() => void remove()}>
              {a.removeConfirm}
            </Button>
          </>
        }
      >
        <p className="text-dim">{a.removeText}</p>
        {error === null ? null : <ErrorNotice error={error} className="mt-3" />}
      </Dialog>
    </Section>
  );
}

// a friend's own password; the session continues with the new cookie the answer brings
export function OwnPasswordSection(): ReactNode {
  const { t } = useI18n();
  const p = t.accounts.ownPassword;
  const { apply } = useAuth();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState(false);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setDone(false);
    try {
      apply(await authApi.changeOwnPassword({ currentPassword: current, newPassword: next }));
      setCurrent('');
      setNext('');
      setDone(true);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title={p.title}>
      <form onSubmit={(event) => void submit(event)} className="max-w-sm space-y-4">
        <Field label={p.current}>
          {(props) => <input {...props} className="input w-full" type="password" autoComplete="current-password" value={current} onChange={(event) => setCurrent(event.target.value)} />}
        </Field>
        <Field label={p.next} hint={p.hint}>
          {(props) => <input {...props} className="input w-full" type="password" autoComplete="new-password" value={next} onChange={(event) => setNext(event.target.value)} />}
        </Field>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" variant="primary" loading={busy} disabled={current === '' || next === ''}>
            {p.submit}
          </Button>
          {done ? <span className="hint">{p.done}</span> : null}
        </div>
        {error === null ? null : <ErrorNotice error={error} />}
      </form>
    </Section>
  );
}
