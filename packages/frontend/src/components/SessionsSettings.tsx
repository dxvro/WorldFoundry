import { LogOut, Monitor } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { authApi } from '../lib/endpoints';
import { describeBrowser, formatDateTime } from '../lib/format';
import type { SessionView } from '../lib/types';
import { useQuery } from '../lib/useQuery';
import { Button, ErrorNotice, LoadingBlock, Notice, Section } from './ui';

// System > Signed-in browsers: who is signed in, with which browser and from where; any of them can be signed out
export function SessionsSection(): ReactNode {
  const { t } = useI18n();
  const s = t.password.sessions;
  const query = useQuery((signal) => authApi.sessions(signal), []);
  const [ending, setEnding] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState(false);

  const who = (session: SessionView): string =>
    session.kind === 'owner' ? s.owner : session.kind === 'guest' ? s.guest : s.member(session.name ?? '', session.role === 'guest' ? t.accounts.roles.guest : t.accounts.roles.operator);

  const end = async (id: string): Promise<void> => {
    setEnding(id);
    setError(null);
    setDone(false);
    try {
      await authApi.endSession(id);
      query.setData((query.data ?? []).filter((entry) => entry.id !== id));
      setDone(true);
    } catch (cause) {
      setError(cause);
      query.reload();
    } finally {
      setEnding(null);
    }
  };

  const sessions = query.data;
  return (
    <Section title={s.title} description={s.description}>
      {sessions === undefined ? (
        query.error === null ? (
          <LoadingBlock />
        ) : (
          <ErrorNotice error={query.error} />
        )
      ) : (
        <div className="space-y-3">
          {sessions.length === 0 ? (
            <p className="hint">{s.empty}</p>
          ) : (
            <ul className="divide-y divide-line rounded-lg border border-line" aria-label={s.title}>
              {sessions.map((session) => (
                <li key={session.id} className="flex flex-wrap items-center gap-3 p-3">
                  <Monitor aria-hidden className="size-4 shrink-0 text-faint" />
                  <div className="min-w-0 flex-1">
                    <p className="font-medium">
                      {who(session)}
                      {session.current ? <span className="chip chip-ok ml-2">{s.current}</span> : null}
                    </p>
                    <p className="hint" title={session.userAgent ?? undefined}>
                      {[describeBrowser(session.userAgent) ?? s.unknownBrowser, session.ip === null ? null : s.from(session.ip)].filter((part) => part !== null).join(' · ')}
                    </p>
                    <p className="hint">
                      {s.lastSeen(formatDateTime(session.lastSeenAt))} · {s.signedInAt(formatDateTime(session.createdAt))}
                    </p>
                  </div>
                  {session.current ? null : (
                    <Button size="sm" icon={LogOut} loading={ending === session.id} disabled={ending !== null} onClick={() => void end(session.id)}>
                      {s.signOut}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {error === null ? null : <ErrorNotice error={error} />}
          {done ? (
            <Notice tone="success">
              <p>{s.signedOut}</p>
            </Notice>
          ) : null}
        </div>
      )}
    </Section>
  );
}
