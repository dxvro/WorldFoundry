import { Link2, Trash2, UserPlus } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { authApi, networkApi, type InviteInput } from '../lib/endpoints';
import { formatDateTime } from '../lib/format';
import { invitePath } from '../lib/router';
import type { InviteCreated, InviteView, NetworkState, TailscaleState } from '../lib/types';
import { useQuery } from '../lib/useQuery';
import { AccessFields, isAccessComplete } from './AccountAccess';
import { CopyButton } from './CopyButton';
import { Dialog } from './Dialog';
import { LazyQrCode } from './LazyQrCode';
import { Button, ErrorNotice, Field, LoadingBlock, Notice, Section } from './ui';

const EMPTY: InviteInput = { name: '', role: 'operator', servers: null, hours: 72 };
const HOURS = [24, 72, 168, 720] as const;

type AddressKind = 'public' | 'tailscale' | 'own' | 'home' | 'here';
interface Address {
  kind: AddressKind;
  url: string;
}

// Where a friend can open WorldFoundry, the widest reach first. Without any of them the address of this browser is
// the best guess.
export function inviteAddresses(tailscale: TailscaleState | undefined, network: NetworkState | undefined, here: string): Address[] {
  const found: Address[] = [];
  const add = (kind: AddressKind, url: string | null | undefined): void => {
    if (url !== null && url !== undefined && !found.some((entry) => entry.url === url)) found.push({ kind, url });
  };
  add('public', tailscale?.publicLink.url);
  add('tailscale', tailscale?.urls[0]);
  add('own', network?.publicUrl);
  // not the address that only works on this computer (nothing in the home network reaches it)
  add('home', network?.lan.find((entry) => network.active.urls.includes(entry.url))?.url);
  if (found.length === 0) add('here', here);
  return found;
}

// The finished link: it is shown only now, because WorldFoundry keeps no copy of it
function InviteLink({ created, addresses, onClose }: { created: InviteCreated; addresses: Address[]; onClose: () => void }): ReactNode {
  const { t } = useI18n();
  const i = t.friends.invites;
  const [kind, setKind] = useState<AddressKind | null>(null);
  const address = addresses.find((entry) => entry.kind === kind) ?? addresses[0];
  if (address === undefined) return null;
  const link = `${address.url}${invitePath(created.token)}`;
  const { name, expiresAt } = created.invite;
  return (
    <div className="space-y-4 rounded-lg border border-accent p-4">
      <div>
        <p className="font-medium">{i.linkFor(name)}</p>
        <p className="hint">{i.linkHint(formatDateTime(expiresAt))}</p>
      </div>
      <Field label={i.address} hint={i.addressHints[address.kind]}>
        {(props) => (
          <select {...props} className="input w-full" value={address.kind} onChange={(event) => setKind(event.target.value as AddressKind)}>
            {addresses.map((entry) => (
              <option key={entry.kind} value={entry.kind}>
                {i.addressKinds[entry.kind]}: {entry.url}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field label={i.link}>
        {(props) => (
          <div className="flex items-center gap-2">
            <input {...props} className="input w-full font-mono" readOnly value={link} onFocus={(event) => event.target.select()} />
            <CopyButton value={link} label={i.copyLink} />
          </div>
        )}
      </Field>
      <LazyQrCode value={link} label={i.qrLabel(name)} loading={i.qrLoading} unavailable={i.qrUnavailable} />
      <Button onClick={onClose}>{i.done}</Button>
    </div>
  );
}

// System > Friends: invitation links. The friend opens one, chooses a password and has an account.
export function InvitesSection({ tailscale }: { tailscale: TailscaleState | undefined }): ReactNode {
  const { t } = useI18n();
  const i = t.friends.invites;
  const a = t.accounts;
  const { authRequired } = useAuth();
  const query = useQuery((signal) => authApi.invites(signal), [], authRequired);
  const network = useQuery((signal) => networkApi.state(signal), [], authRequired);
  const [draft, setDraft] = useState<InviteInput | null>(null);
  const [created, setCreated] = useState<InviteCreated | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const form = draft ?? EMPTY;

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      setCreated(await authApi.createInvite(form));
      setDraft(null);
      query.reload();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (invite: InviteView): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await authApi.removeInvite(invite.id);
      if (created?.invite.id === invite.id) setCreated(null);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
      query.reload();
    }
  };

  const list = query.data;
  return (
    <Section
      title={i.title}
      description={i.intro}
      action={
        authRequired ? (
          <Button
            size="sm"
            variant="primary"
            icon={UserPlus}
            onClick={() => {
              setError(null);
              setDraft(EMPTY);
            }}
          >
            {i.add}
          </Button>
        ) : undefined
      }
    >
      {!authRequired ? (
        <Notice>{a.needsLogin}</Notice>
      ) : (
        <div className="space-y-4">
          {created === null ? null : <InviteLink key={created.invite.id} created={created} addresses={inviteAddresses(tailscale, network.data, window.location.origin)} onClose={() => setCreated(null)} />}
          {list === undefined ? (
            query.error === null ? (
              <LoadingBlock label={t.common.loading} />
            ) : (
              <ErrorNotice error={query.error} />
            )
          ) : list.length === 0 ? (
            <p className="hint">{i.empty}</p>
          ) : (
            <ul aria-label={i.open} className="divide-y divide-line">
              {list.map((invite) => (
                <li key={invite.id} className="flex flex-wrap items-center gap-3 py-2.5">
                  <Link2 aria-hidden className="size-4 shrink-0 text-dim" />
                  <div className="min-w-0 flex-1">
                    <p className="font-medium">
                      {invite.name} <span className="text-dim">· {a.roles[invite.role]}</span>
                    </p>
                    <p className="hint">
                      {invite.servers === null ? a.everything : a.serverCount(invite.servers.length)} · {i.validUntil(formatDateTime(invite.expiresAt))}
                    </p>
                  </div>
                  <Button size="sm" variant="danger" iconOnly icon={Trash2} disabled={busy} aria-label={i.remove(invite.name)} onClick={() => void remove(invite)} />
                </li>
              ))}
            </ul>
          )}
          {error !== null && draft === null ? <ErrorNotice error={error} /> : null}
        </div>
      )}

      <Dialog
        open={draft !== null}
        title={i.add}
        onClose={() => {
          if (!busy) setDraft(null);
        }}
      >
        <form onSubmit={(event) => void submit(event)} className="space-y-4">
          <Field label={a.name} hint={a.nameHint}>
            {(props) => <input {...props} className="input w-full" autoComplete="off" maxLength={32} required value={form.name} onChange={(event) => setDraft({ ...form, name: event.target.value })} />}
          </Field>
          <AccessFields value={form} onChange={(access) => setDraft({ ...form, ...access })} />
          <Field label={i.validFor}>
            {(props) => (
              <select {...props} className="input w-full" value={form.hours} onChange={(event) => setDraft({ ...form, hours: Number(event.target.value) })}>
                {HOURS.map((hours) => (
                  <option key={hours} value={hours}>
                    {i.days(hours / 24)}
                  </option>
                ))}
              </select>
            )}
          </Field>
          {error === null ? null : <ErrorNotice error={error} />}
          <div className="flex flex-wrap justify-end gap-2">
            <Button disabled={busy} onClick={() => setDraft(null)}>
              {a.cancel}
            </Button>
            <Button type="submit" variant="primary" loading={busy} disabled={form.name.trim().length < 2 || !isAccessComplete(form)}>
              {i.create}
            </Button>
          </div>
        </form>
      </Dialog>
    </Section>
  );
}
