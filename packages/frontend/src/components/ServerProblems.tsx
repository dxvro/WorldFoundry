import { ChevronRight, TriangleAlert } from 'lucide-react';
import { useId, type ReactNode } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { GameTile } from '../games/GameTile';
import { useI18n } from '../i18n';
import { hasProblem, headlineOf, knownCauses, solutionOf } from '../lib/diagnosis';
import { Link, serverPath } from '../lib/router';
import type { ServerView } from '../lib/types';
import { useLive } from '../live/LiveProvider';

// "What is wrong?" on the overview: the servers that crashed or could not be started; nothing while there are none
export function ServerProblems({ servers }: { servers: readonly ServerView[] }): ReactNode {
  const { t } = useI18n();
  const { statusFor } = useLive();
  const auth = useAuth();
  const id = useId();
  const affected = servers.map((server) => ({ server, status: statusFor(server) })).filter(({ server, status }) => server.installState === 'installed' && hasProblem(status));
  if (affected.length === 0) return null;
  return (
    <section aria-labelledby={id} className="panel p-4 sm:p-5">
      <h2 id={id} className="flex items-center gap-2 text-lg">
        <TriangleAlert aria-hidden className="size-5 text-bad" />
        {t.diagnosis.title}
      </h2>
      <ul className="m-0 mt-3 list-none space-y-3 p-0">
        {affected.map(({ server, status }) => {
          const [cause] = knownCauses(status, t);
          const solution = cause === undefined ? null : solutionOf(cause.action, cause, server, auth, t);
          return (
            <li key={server.id} className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <GameTile game={server.game} />
              <span className="min-w-0 flex-1 basis-48">
                <span className="block font-semibold break-words">{server.name}</span>
                <span className="block text-sm break-words text-dim">{cause === undefined ? t.diagnosis.notRecognised : headlineOf(cause, t)}</span>
              </span>
              {solution === null || solution === 'forbidden' ? null : (
                <Link to={solution.to} className="btn btn-sm no-underline">
                  {solution.label}
                </Link>
              )}
              <Link to={serverPath(server.id)} aria-label={t.diagnosis.detailsOf(server.name)} className="btn btn-sm no-underline">
                {t.diagnosis.details}
                <ChevronRight aria-hidden className="size-4" />
              </Link>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
