import { ChevronDown, ChevronUp, Download, FileText, RefreshCw, Skull } from 'lucide-react';
import { memo, useDeferredValue, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Button, EmptyState, ErrorNotice, LoadingBlock, Notice, cx } from '../../components/ui';
import { useI18n } from '../../i18n';
import { logsApi } from '../../lib/endpoints';
import { formatBytes, formatDateTime } from '../../lib/format';
import { findMatches, stepMatch, type Matches } from '../../lib/textSearch';
import type { LogFileInfo } from '../../lib/types';
import { useQuery } from '../../lib/useQuery';

type Kind = 'all' | LogFileInfo['kind'];
const KINDS: Kind[] = ['all', 'log', 'crash'];

// The text in pieces: the marks are elements, everything between them plain text
const LogText = memo(function LogText({ text, matches }: { text: string; matches: Matches }): ReactNode {
  const parts: ReactNode[] = [];
  let from = 0;
  for (const [index, start] of matches.starts.entries()) {
    if (start > from) parts.push(text.slice(from, start));
    parts.push(
      <mark key={start} data-match={index} className="rounded-sm bg-accent/30 text-ink">
        {text.slice(start, start + matches.length)}
      </mark>,
    );
    from = start + matches.length;
  }
  parts.push(text.slice(from));
  return parts;
});

function LogViewer({ serverId, info }: { serverId: string; info: LogFileInfo }): ReactNode {
  const { t } = useI18n();
  const l = t.console.files;
  const [wide, setWide] = useState(false);
  const content = useQuery((signal) => logsApi.read(serverId, info.id, wide ? logsApi.maxTailKb : undefined, signal), [serverId, info.id, wide]);
  const [query, setQuery] = useState('');
  const needle = useDeferredValue(query);
  const [current, setCurrent] = useState(0);
  const view = useRef<HTMLPreElement>(null);
  const text = content.data?.text ?? '';
  const matches = useMemo(() => findMatches(text, needle), [text, needle]);
  const count = matches.starts.length;

  useEffect(() => setCurrent(0), [matches]);

  // the end of a log is what matters; a crash report starts with the cause
  useEffect(() => {
    const element = view.current;
    if (element !== null && content.data !== undefined) element.scrollTop = info.kind === 'crash' ? 0 : element.scrollHeight;
  }, [content.data, info.kind]);

  useEffect(() => {
    const element = view.current;
    if (element === null) return;
    element.querySelector('[data-current]')?.removeAttribute('data-current');
    const mark = element.querySelector<HTMLElement>(`[data-match="${current}"]`);
    if (mark === null) return;
    mark.setAttribute('data-current', '');
    mark.scrollIntoView?.({ block: 'center' });
  }, [current, matches]);

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    setCurrent((value) => stepMatch(value, count, event.shiftKey ? -1 : 1));
  };

  return (
    <section aria-label={l.viewer(info.name)} className="min-w-0 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="num mr-auto min-w-0 break-all text-sm font-semibold">{info.name}</h3>
        <Button size="sm" icon={RefreshCw} loading={content.loading} onClick={content.reload}>
          {l.refresh}
        </Button>
        <a className="btn btn-sm" href={logsApi.downloadUrl(serverId, info.id)} download>
          <Download aria-hidden className="size-4" />
          {l.download}
        </a>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input type="search" className="input min-w-0 flex-1 basis-48 sm:max-w-xs" aria-label={l.search} placeholder={l.search} value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={onKeyDown} />
        <Button size="sm" icon={ChevronUp} aria-label={l.previous} disabled={count === 0} onClick={() => setCurrent((value) => stepMatch(value, count, -1))} />
        <Button size="sm" icon={ChevronDown} aria-label={l.next} disabled={count === 0} onClick={() => setCurrent((value) => stepMatch(value, count, 1))} />
        <p role="status" className="num hint">
          {needle === '' ? '' : count === 0 ? l.noMatch : l.matches(current + 1, count, matches.capped)}
        </p>
      </div>
      {content.error === null ? null : <ErrorNotice error={content.error} />}
      {content.data === undefined ? (
        content.error === null ? <LoadingBlock /> : null
      ) : (
        <>
          {content.data.truncated ? (
            <div className="flex flex-wrap items-center gap-2">
              <p className="hint">{l.truncated(formatBytes(text.length))}</p>
              {wide ? null : (
                <Button size="sm" variant="ghost" onClick={() => setWide(true)}>
                  {l.showMore}
                </Button>
              )}
            </div>
          ) : null}
          <pre ref={view} tabIndex={0} aria-label={l.text(info.name)} className="console-body h-[55dvh] min-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line log-ground p-3 text-dim [&_[data-current]]:bg-accent [&_[data-current]]:text-on-accent">
            {text === '' ? <span className="text-faint">{l.emptyFile}</span> : <LogText text={text} matches={matches} />}
          </pre>
          <p className="hint">{l.masked}</p>
        </>
      )}
    </section>
  );
}

// Log files and crash reports the game left in its folder
export function LogFiles({ serverId, initial }: { serverId: string; initial: string | null }): ReactNode {
  const { t } = useI18n();
  const l = t.console.files;
  const files = useQuery((signal) => logsApi.list(serverId, signal), [serverId]);
  const [kind, setKind] = useState<Kind>('all');
  const [selected, setSelected] = useState<string | null>(initial);
  useEffect(() => {
    if (initial !== null) setSelected(initial);
  }, [initial]);

  if (files.data === undefined) return files.error === null ? <LoadingBlock /> : <ErrorNotice error={files.error} action={<Button size="sm" onClick={files.reload}>{t.common.retry}</Button>} />;
  if (files.data.length === 0) return <EmptyState icon={FileText} title={l.none}>{l.noneHint}</EmptyState>;
  const shown = kind === 'all' ? files.data : files.data.filter((file) => file.kind === kind);
  const info = files.data.find((file) => file.id === selected) ?? null;

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(14rem,20rem)_minmax(0,1fr)]">
      <div className="min-w-0 space-y-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <div role="group" aria-label={l.filter} className="flex flex-wrap gap-1.5">
            {KINDS.map((entry) => (
              <button key={entry} type="button" aria-pressed={kind === entry} onClick={() => setKind(entry)} className={cx('btn btn-sm', kind === entry ? 'border-accent/60 text-accent' : 'text-faint')}>
                {l.kinds[entry]}
              </button>
            ))}
          </div>
          <Button size="sm" variant="ghost" icon={RefreshCw} aria-label={l.refreshList} loading={files.loading} onClick={files.reload} className="ml-auto" />
        </div>
        {files.error === null ? null : <ErrorNotice error={files.error} />}
        {shown.length === 0 ? <p className="hint">{l.noneOfKind}</p> : null}
        <ul aria-label={l.list} className="max-h-[60dvh] space-y-1 overflow-y-auto">
          {shown.map((file) => (
            <li key={file.id}>
              <button
                type="button"
                aria-current={file.id === selected ? 'true' : undefined}
                onClick={() => setSelected(file.id)}
                className={cx('w-full cursor-pointer rounded-md border px-3 py-2 text-left text-sm', file.id === selected ? 'border-accent/60 bg-hover' : 'border-line bg-transparent hover:bg-hover')}
              >
                <span className="num flex items-start gap-1.5 break-all text-ink">
                  {file.kind === 'crash' ? <Skull aria-hidden className="mt-0.5 size-4 shrink-0 text-bad" /> : null}
                  <span className="min-w-0">{file.name}</span>
                </span>
                <span className="hint block">
                  {file.kind === 'crash' ? `${l.crashReport} · ` : ''}
                  {formatDateTime(file.modifiedAt)} · {formatBytes(file.sizeBytes)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>
      {info !== null ? <LogViewer key={info.id} serverId={serverId} info={info} /> : selected !== null ? <Notice tone="warn">{l.gone}</Notice> : <p className="hint self-center text-center">{l.pick}</p>}
    </div>
  );
}
