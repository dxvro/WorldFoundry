import { ExternalLink, Eye, EyeOff, Pencil, PlugZap, Plus, Trash2 } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { discordApi } from '../lib/endpoints';
import { formatDateTime } from '../lib/format';
import { safeHref } from '../lib/markdown';
import type { DiscordAccess, DiscordBotUpdate, DiscordBotView, DiscordPerson, DiscordTestResult } from '../lib/types';
import { useQuery } from '../lib/useQuery';
import { useVisibleInterval } from '../lib/useVisibleInterval';
import { useLive } from '../live/LiveProvider';
import { CopyButton } from './CopyButton';
import { cleanKey } from './CurseForgeSettings';
import { Dialog } from './Dialog';
import { Button, ErrorNotice, Field, LoadingBlock, Notice, Section, Toggle } from './ui';

const PORTAL = 'https://discord.com/developers/applications';
const POLL_MS = 5_000;
const MAX_PEOPLE = 50;
const ACCESS: readonly DiscordAccess[] = ['view', 'start', 'manage'];
const isId = (value: string): boolean => /^[1-9]\d{14,19}$/.test(value);

const isComplete = (view: DiscordBotView): boolean => view.tokenSet && view.applicationId !== null && view.guildId !== null;

type Busy = 'save' | 'enable' | 'announce' | 'people' | 'test' | 'remove';

// every change goes through this: it says what is running and ends in a message or an error
// (onError: a dialog shows its errors itself)
type Run = (what: Busy, input: DiscordBotUpdate, done?: string, onError?: (error: unknown) => void) => Promise<boolean>;

function BotState({ view }: { view: DiscordBotView }): ReactNode {
  const { t } = useI18n();
  const d = t.discord;
  const { phase, problem, retryAt, botName } = view.state;
  return (
    <div className="space-y-3">
      {/* no green: it is kept for running servers */}
      <p role="status">
        <span className={phase === 'error' ? 'chip chip-bad' : 'chip'}>{phase === 'connected' ? d.phase.connected(botName) : d.phase[phase]}</span>
      </p>
      {problem === null ? null : (
        <Notice tone={retryAt === null ? 'error' : 'warn'}>
          <p>{d.problem[problem]}</p>
          {retryAt === null ? null : <p>{d.retryAt(formatDateTime(retryAt))}</p>}
        </Notice>
      )}
    </div>
  );
}

function Steps({ view }: { view: DiscordBotView }): ReactNode {
  const { t } = useI18n();
  const d = t.discord;
  const invite = view.inviteUrl === null ? null : safeHref(view.inviteUrl);
  // open at first while something is still to do; after that only the owner opens and closes it, so that the invite link
  // does not disappear with the saving that comes right before it
  const [open, setOpen] = useState(!isComplete(view) || view.people.length === 0);
  return (
    <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer font-medium">{d.stepsTitle}</summary>
      <ol className="mt-3 list-decimal space-y-2 pl-5 text-sm">
        <li>
          {d.steps.create}{' '}
          <a href={PORTAL} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1">
            {d.steps.createLink}
            <ExternalLink aria-hidden className="size-3.5" />
          </a>
        </li>
        <li>{d.steps.token}</li>
        <li>{d.steps.guild}</li>
        <li>{d.steps.save}</li>
        <li>
          {invite === null ? (
            d.steps.inviteLater
          ) : (
            <>
              {d.steps.invite}{' '}
              <a href={invite} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1">
                {d.steps.inviteLink}
                <ExternalLink aria-hidden className="size-3.5" />
              </a>
              <CopyButton value={invite} label={d.steps.inviteCopy} />
            </>
          )}
        </li>
        <li>{d.steps.people}</li>
      </ol>
    </details>
  );
}

function ConnectionForm({ view, busy, run }: { view: DiscordBotView; busy: Busy | null; run: Run }): ReactNode {
  const { t } = useI18n();
  const d = t.discord;
  const [applicationId, setApplicationId] = useState(view.applicationId ?? '');
  const [guildId, setGuildId] = useState(view.guildId ?? '');
  const [token, setToken] = useState('');
  const [reveal, setReveal] = useState(false);
  const application = cleanKey(applicationId);
  const guild = cleanKey(guildId);
  const secret = cleanKey(token);
  const changed = application !== (view.applicationId ?? '') || guild !== (view.guildId ?? '') || secret !== '';

  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (await run('save', { applicationId: application, guildId: guild, ...(secret === '' ? {} : { token: secret }) }, d.saved)) {
      setToken('');
      setReveal(false);
    }
  };

  const idField = (label: string, value: string, clean: string, onChange: (value: string) => void): ReactNode => (
    <Field label={label} hint={d.idHint} {...(clean !== '' && !isId(clean) ? { error: d.idInvalid } : {})}>
      {(props) => <input {...props} className="input num w-full" inputMode="numeric" autoComplete="off" spellCheck={false} maxLength={40} value={value} onChange={(event) => onChange(event.target.value)} />}
    </Field>
  );

  return (
    <form onSubmit={(event) => void save(event)} className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        {idField(d.applicationId, applicationId, application, setApplicationId)}
        {idField(d.guildId, guildId, guild, setGuildId)}
      </div>
      <Field label={view.tokenSet ? d.newToken : d.token} hint={view.tokenSet ? d.tokenKeep(view.tokenHint) : d.tokenHint}>
        {(props) => (
          <div className="flex gap-2">
            <input
              {...props}
              // "new-password" and a name of its own keep browsers from filling in the saved login password
              type={reveal ? 'text' : 'password'}
              name="discord-bot-token"
              autoComplete="new-password"
              data-1p-ignore
              data-lpignore="true"
              spellCheck={false}
              maxLength={300}
              className="input font-mono"
              value={token}
              onChange={(event) => setToken(event.target.value)}
            />
            <Button variant="ghost" iconOnly icon={reveal ? EyeOff : Eye} aria-label={reveal ? d.hideToken : d.showToken} aria-pressed={reveal} onClick={() => setReveal((value) => !value)} />
          </div>
        )}
      </Field>
      <Button type="submit" variant="primary" loading={busy === 'save'} disabled={!changed || !isId(application) || !isId(guild) || busy !== null}>
        {d.save}
      </Button>
    </form>
  );
}

function PersonDialog({ person, people, busy, error, onSave, onClose }: {
  person: DiscordPerson | null;
  people: readonly DiscordPerson[];
  busy: boolean;
  error: unknown;
  onSave: (person: DiscordPerson) => void;
  onClose: () => void;
}): ReactNode {
  const { t } = useI18n();
  const d = t.discord;
  const { state } = useLive();
  const servers = state.servers ?? [];
  const [draft, setDraft] = useState<DiscordPerson>(person ?? { userId: '', name: '', access: 'start', servers: [] });
  const userId = cleanKey(draft.userId);
  const taken = userId !== person?.userId && people.some((entry) => entry.userId === userId);
  const idError = userId === '' ? null : !isId(userId) ? d.idInvalid : taken ? d.userIdTaken : null;

  return (
    <Dialog open title={person === null ? d.addPerson : d.editPerson(person.name)} onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          onSave({ ...draft, userId, name: draft.name.trim() });
        }}
      >
        <Field label={d.name} hint={d.nameHint}>
          {(props) => <input {...props} className="input w-full" autoComplete="off" maxLength={40} required value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />}
        </Field>
        <Field label={d.userId} hint={d.userIdHint} {...(idError === null ? {} : { error: idError })}>
          {(props) => <input {...props} className="input num w-full" inputMode="numeric" autoComplete="off" maxLength={40} required value={draft.userId} onChange={(event) => setDraft({ ...draft, userId: event.target.value })} />}
        </Field>
        <Field label={d.access}>
          {(props) => (
            <select {...props} className="input w-full" value={draft.access} onChange={(event) => setDraft({ ...draft, access: event.target.value as DiscordAccess })}>
              {ACCESS.map((access) => (
                <option key={access} value={access}>
                  {d.accessOptions[access]}
                </option>
              ))}
            </select>
          )}
        </Field>
        <fieldset className="space-y-2">
          <legend className="label">{d.servers}</legend>
          <p className="hint">{d.serversHint}</p>
          {servers.length === 0 ? (
            <p className="hint">{d.noServers}</p>
          ) : (
            <div className="grid gap-1.5 sm:grid-cols-2">
              {servers.map((server) => (
                <label key={server.id} className="flex cursor-pointer items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={draft.servers.includes(server.id)}
                    onChange={(event) => setDraft({ ...draft, servers: event.target.checked ? [...draft.servers, server.id] : draft.servers.filter((id) => id !== server.id) })}
                  />
                  <span className="truncate">{server.name}</span>
                </label>
              ))}
            </div>
          )}
        </fieldset>
        {error === null ? null : <ErrorNotice error={error} />}
        <div className="flex flex-wrap justify-end gap-2">
          <Button disabled={busy} onClick={onClose}>
            {d.cancel}
          </Button>
          <Button type="submit" variant="primary" loading={busy} disabled={draft.name.trim() === '' || !isId(userId) || taken}>
            {d.save}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function People({ view, busy, run }: { view: DiscordBotView; busy: Busy | null; run: Run }): ReactNode {
  const { t } = useI18n();
  const d = t.discord;
  const { state } = useLive();
  const [editing, setEditing] = useState<DiscordPerson | 'new' | null>(null);
  const [error, setError] = useState<unknown>(null);
  const open = (person: DiscordPerson | 'new'): void => {
    setError(null);
    setEditing(person);
  };
  const serverNames = (person: DiscordPerson): string => person.servers.map((id) => state.servers?.find((server) => server.id === id)?.name ?? id).join(', ');

  const save = async (person: DiscordPerson): Promise<void> => {
    const people = editing === 'new' || editing === null ? [...view.people, person] : view.people.map((entry) => (entry.userId === editing.userId ? person : entry));
    setError(null);
    if (await run('people', { people }, d.saved, setError)) setEditing(null);
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="font-medium">{d.peopleTitle}</h3>
          <p className="hint">{d.peopleHint}</p>
        </div>
        <Button size="sm" icon={Plus} disabled={busy !== null || view.people.length >= MAX_PEOPLE} onClick={() => open('new')}>
          {d.addPerson}
        </Button>
      </div>
      {view.people.length === 0 ? (
        <p className="hint">{d.peopleEmpty}</p>
      ) : (
        <ul className="divide-y divide-line">
          {view.people.map((person) => (
            <li key={person.userId} className="flex items-start gap-3 py-3">
              <div className="min-w-0 flex-1">
                <p className="font-medium break-words">{person.name}</p>
                <p className="num text-xs text-dim">{person.userId}</p>
                <p className="hint break-words">
                  {d.accessOptions[person.access]} · {person.servers.length === 0 ? d.noServersChosen : serverNames(person)}
                </p>
              </div>
              <Button size="sm" variant="ghost" iconOnly icon={Pencil} disabled={busy !== null} aria-label={d.editPerson(person.name)} onClick={() => open(person)} />
              <Button
                size="sm"
                variant="danger"
                iconOnly
                icon={Trash2}
                disabled={busy !== null}
                aria-label={d.removePerson(person.name)}
                onClick={() => void run('people', { people: view.people.filter((entry) => entry.userId !== person.userId) }, d.saved)}
              />
            </li>
          ))}
        </ul>
      )}
      {editing === null ? null : (
        <PersonDialog
          person={editing === 'new' ? null : editing}
          people={view.people}
          busy={busy === 'people'}
          error={error}
          onSave={(person) => void save(person)}
          onClose={() => {
            if (busy === null) setEditing(null);
          }}
        />
      )}
    </div>
  );
}

// System > Integrations: the owner's Discord bot, its connection and who may use it
export function DiscordSection(): ReactNode {
  const { t } = useI18n();
  const d = t.discord;
  const query = useQuery((signal) => discordApi.view(signal), []);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [result, setResult] = useState<DiscordTestResult | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<unknown>(null);
  // a new form after the bot was removed
  const [round, setRound] = useState(0);
  const view = query.data;

  // the connection changes on its own
  useVisibleInterval(() => {
    if (view?.enabled === true && busy === null) query.reload();
  }, POLL_MS);

  const attempt = async (what: Busy, task: () => Promise<void>, onError: (error: unknown) => void = setError): Promise<boolean> => {
    setBusy(what);
    setError(null);
    setMessage(null);
    setResult(null);
    try {
      await task();
      return true;
    } catch (cause) {
      onError(cause);
      return false;
    } finally {
      setBusy(null);
    }
  };

  const run: Run = (what, input, done, onError) =>
    attempt(
      what,
      async () => {
        query.setData(await discordApi.update(input));
        if (done !== undefined) setMessage(done);
      },
      onError,
    );

  const test = (): Promise<boolean> =>
    attempt('test', async () => {
      setResult(await discordApi.test());
      query.reload();
    });

  const remove = async (): Promise<void> => {
    setRemoveError(null);
    const ok = await attempt(
      'remove',
      async () => {
        query.setData(await discordApi.remove());
        setMessage(d.removed);
        setRound((value) => value + 1);
      },
      setRemoveError,
    );
    if (ok) setRemoving(false);
  };

  if (view === undefined) {
    return (
      <Section title={d.title} description={d.description}>
        {query.error === null ? (
          <LoadingBlock label={d.loading} />
        ) : (
          <ErrorNotice
            error={query.error}
            title={d.loadFailed}
            action={
              <Button size="sm" onClick={query.reload}>
                {t.common.retry}
              </Button>
            }
          />
        )}
      </Section>
    );
  }

  const complete = isComplete(view);
  const configured = view.tokenSet || view.applicationId !== null || view.guildId !== null || view.people.length > 0;
  return (
    <Section title={d.title} description={d.description}>
      <div className="space-y-6">
        <BotState view={view} />
        <Steps key={`steps-${round}`} view={view} />
        <ConnectionForm key={`form-${round}`} view={view} busy={busy} run={run} />
        <div className="space-y-4">
          <Toggle
            checked={view.enabled}
            disabled={busy !== null || (!complete && !view.enabled)}
            onChange={(enabled) => void run('enable', { enabled })}
            label={d.enabled}
            description={complete ? d.enabledHint : d.enabledMissing}
          />
          <Toggle checked={view.announceStarts} disabled={busy !== null} onChange={(announceStarts) => void run('announce', { announceStarts })} label={d.announce} description={d.announceHint} />
        </div>
        <People view={view} busy={busy} run={run} />
        {configured ? (
          <div className="flex flex-wrap gap-2">
            <Button icon={PlugZap} loading={busy === 'test'} disabled={!complete || busy !== null} onClick={() => void test()}>
              {d.test}
            </Button>
            <Button
              variant="danger"
              icon={Trash2}
              disabled={busy !== null}
              onClick={() => {
                setRemoveError(null);
                setRemoving(true);
              }}
            >
              {d.remove}
            </Button>
          </div>
        ) : null}
        {result === null ? null : result.ok || result.problem === null ? (
          <Notice>{d.testOk(result.botName)}</Notice>
        ) : (
          <Notice tone="error" title={d.testFailed}>
            <p>{d.problem[result.problem]}</p>
          </Notice>
        )}
        {message === null ? null : <Notice>{message}</Notice>}
        {error === null ? null : <ErrorNotice error={error} />}
      </div>

      <Dialog
        open={removing}
        title={d.removeTitle}
        onClose={() => {
          if (busy === null) setRemoving(false);
        }}
        footer={
          <>
            <Button disabled={busy !== null} onClick={() => setRemoving(false)}>
              {d.cancel}
            </Button>
            <Button variant="danger-solid" icon={Trash2} loading={busy === 'remove'} onClick={() => void remove()}>
              {d.remove}
            </Button>
          </>
        }
      >
        <p className="text-dim">{d.removeText}</p>
        {removeError === null ? null : <ErrorNotice error={removeError} className="mt-3" />}
      </Dialog>
    </Section>
  );
}
