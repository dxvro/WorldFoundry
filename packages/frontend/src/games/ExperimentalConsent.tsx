import type { GameId } from '@worldfoundry/backend/contract';
import { useState, type ReactNode } from 'react';
import { Notice } from '../components/ui';
import { useI18n } from '../i18n';
import { useGames } from './GamesProvider';

// A game that has not run against its real dedicated server yet: creating a server needs a tick that says so.
// `ok` is true for a tested game, and for an experimental one once the box is ticked.
export function useExperimentalConsent(game: GameId): { ok: boolean; consent: ReactNode } {
  const { t } = useI18n();
  const definition = useGames().find(game);
  const [accepted, setAccepted] = useState(false);
  if (definition === undefined || definition.tested) return { ok: true, consent: null };
  const e = t.games.experimental;
  return {
    ok: accepted,
    consent: (
      <Notice tone="warn" title={e.title}>
        <p>{e.text(definition.name)}</p>
        <label className="mt-2 flex cursor-pointer items-start gap-3">
          <input type="checkbox" checked={accepted} onChange={(event) => setAccepted(event.target.checked)} className="mt-1 size-5 shrink-0 accent-[var(--color-accent)]" />
          <span>{e.accept}</span>
        </label>
      </Notice>
    ),
  };
}
