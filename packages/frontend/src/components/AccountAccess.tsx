import type { ReactNode } from 'react';
import { useI18n } from '../i18n';
import type { AccountInput } from '../lib/endpoints';
import { useLive } from '../live/LiveProvider';

export type Access = Pick<AccountInput, 'role' | 'servers'>;

// a server list without any server would lock the account out
export const isAccessComplete = (access: Access): boolean => access.servers === null || access.servers.length > 0;

// Role and servers of a friend, shared by the forms for accounts and invitations
export function AccessFields({ value, onChange }: { value: Access; onChange: (value: Access) => void }): ReactNode {
  const { t } = useI18n();
  const a = t.accounts;
  const { state } = useLive();
  const servers = state.servers ?? [];
  const toggleServer = (id: string, on: boolean): void => {
    const list = value.servers ?? [];
    onChange({ ...value, servers: on ? [...list, id] : list.filter((entry) => entry !== id) });
  };
  return (
    <>
      <fieldset className="space-y-2">
        <legend className="label">{a.role}</legend>
        {(['operator', 'guest'] as const).map((role) => (
          <label key={role} className="flex cursor-pointer items-start gap-2">
            <input type="radio" name="account-role" className="mt-1" checked={value.role === role} onChange={() => onChange({ ...value, role })} />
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
          <input type="radio" name="account-scope" checked={value.servers === null} onChange={() => onChange({ ...value, servers: null })} />
          {a.allServers}
        </label>
        <label className="flex cursor-pointer items-center gap-2">
          <input type="radio" name="account-scope" checked={value.servers !== null} onChange={() => onChange({ ...value, servers: value.servers ?? [] })} />
          {a.someServers}
        </label>
        {value.servers === null ? null : servers.length === 0 ? (
          <p className="hint pl-6">{a.noServersYet}</p>
        ) : (
          <div className="grid gap-1 pl-6 sm:grid-cols-2">
            {servers.map((server) => (
              <label key={server.id} className="flex cursor-pointer items-center gap-2">
                <input type="checkbox" checked={value.servers?.includes(server.id) === true} onChange={(event) => toggleServer(server.id, event.target.checked)} />
                <span className="truncate">{server.name}</span>
              </label>
            ))}
          </div>
        )}
      </fieldset>
    </>
  );
}
