import type { ReactNode } from 'react';
import { Button, Notice } from '../../../components/ui';
import { useI18n } from '../../../i18n';
import { givenUpValues, waitingValues, type OpenDocument, type TypedValue } from './document';

const MAX_VALUES = 5;
const MAX_LENGTH = 200;

function Values({ title, hint, values }: { title: string; hint: string; values: readonly TypedValue[] }): ReactNode {
  const { t } = useI18n();
  const m = t.modSettings.typed;
  return (
    <div className="space-y-1">
      <p className="font-medium text-ink">{title}</p>
      <p>{hint}</p>
      <ul className="list-disc space-y-1 pl-5 [overflow-wrap:anywhere]">
        {values.slice(0, MAX_VALUES).map(({ id, name, value }) => (
          <li key={id}>
            {name}: {value === null ? m.secret : value === '' ? m.empty : <code className="num whitespace-pre-wrap text-ink">{value.length > MAX_LENGTH ? `${value.slice(0, MAX_LENGTH)}…` : value}</code>}
          </li>
        ))}
        {values.length > MAX_VALUES ? <li>{m.more(values.length - MAX_VALUES)}</li> : null}
      </ul>
    </div>
  );
}

// Names the values from the form that are not in the text. One notice for both kinds: it stays in place when values
// that waited are given up, so that a screen reader reads out the change.
export function TypedValuesNotice({ doc, onDismiss }: { doc: OpenDocument; onDismiss: () => void }): ReactNode {
  const { t } = useI18n();
  const m = t.modSettings.typed;
  const waiting = waitingValues(doc);
  const givenUp = givenUpValues(doc);
  if (waiting.length === 0 && givenUp.length === 0) return null;
  return (
    <Notice
      tone="warn"
      {...(givenUp.length === 0
        ? {}
        : {
            action: (
              <Button size="sm" onClick={onDismiss}>
                {m.dismiss}
              </Button>
            ),
          })}
    >
      <div className="space-y-3">
        {waiting.length === 0 ? null : <Values title={m.waiting} hint={m.waitingHint} values={waiting} />}
        {givenUp.length === 0 ? null : <Values title={m.givenUp} hint={m.givenUpHint} values={givenUp} />}
      </div>
    </Notice>
  );
}
