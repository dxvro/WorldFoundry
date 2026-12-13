import { ArrowDownToLine, Check, Copy, Download, Send } from 'lucide-react';
import { lazy, memo, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { LazyBoundary } from '../../components/ErrorBoundary';
import { Button, Notice, cx } from '../../components/ui';
import { consoleDownloadFileName, downloadTextFile, formatConsolePlainText } from '../../console/export';
import { CommandHistory, loadHistory, saveHistory } from '../../console/history';
import { MAX_CONSOLE_LINES, filterRows, type ConsoleRow } from '../../console/model';
import { followAfterScroll, unseenCount } from '../../console/scroll';
import { CommandError } from '../../console/session';
import { useConsole } from '../../console/useConsole';
import { errorMessage, renderRef, useI18n } from '../../i18n';
import { copyText } from '../../lib/clipboard';
import { formatClock } from '../../lib/format';
import { useRouter } from '../../lib/router';
import type { ConsoleStream, RuntimeStatus, ServerView } from '../../lib/types';
import { useLive } from '../../live/LiveProvider';
import { CrashPanel } from './CrashPanel';

export { CrashPanel } from './CrashPanel';

const STREAMS: ConsoleStream[] = ['stdout', 'stderr', 'input', 'system'];
const STREAM_MARK: Record<ConsoleStream | 'gap', string> = { stdout: ' ', stderr: '!', input: '›', system: '·', gap: '…' };
const STREAM_TEXT: Record<ConsoleStream | 'gap', string> = {
  stdout: 'text-dim',
  stderr: 'text-warn',
  input: 'text-accent',
  system: 'text-faint italic',
  gap: 'text-faint italic',
};

function Highlighted({ text, needle }: { text: string; needle: string }): ReactNode {
  if (needle === '') return text;
  const lower = text.toLowerCase();
  const parts: ReactNode[] = [];
  let from = 0;
  for (;;) {
    const at = lower.indexOf(needle, from);
    if (at < 0) break;
    if (at > from) parts.push(text.slice(from, at));
    parts.push(<mark key={at} className="rounded-sm bg-accent/30 text-ink">{text.slice(at, at + needle.length)}</mark>);
    from = at + needle.length;
  }
  parts.push(text.slice(from));
  return parts;
}

const Row = memo(function Row({ row, needle }: { row: ConsoleRow; needle: string }): ReactNode {
  const { t } = useI18n();
  return (
    <div className={cx('flex gap-2 px-3', STREAM_TEXT[row.stream])} data-stream={row.stream}>
      <span aria-hidden className="num hidden w-16 shrink-0 text-faint sm:inline">
        {formatClock(row.time)}
      </span>
      <span aria-hidden className="w-3 shrink-0 text-center">
        {STREAM_MARK[row.stream]}
      </span>
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
        <span className="sr-only">{row.stream === 'gap' ? '' : `${t.console.stream[row.stream]}: `}</span>
        <Highlighted text={renderRef(row.textRef, t, row.text)} needle={needle} />
      </span>
    </div>
  );
});

const LogFiles = lazy(async () => ({ default: (await import('./LogFiles')).LogFiles }));

const linkedLog = (): string | null => new URLSearchParams(window.location.search).get('log');

// The live console and the log files. The console stays mounted, so its connection, filter and position survive a look
// into a file.
export function ConsoleTab({ server, status }: { server: ServerView; status: RuntimeStatus }): ReactNode {
  const { t } = useI18n();
  const { visit } = useRouter();
  const [log, setLog] = useState(linkedLog);
  const [files, setFiles] = useState(log !== null);
  // a link to a crash report, also while this tab is already open
  useEffect(() => {
    const linked = linkedLog();
    if (linked === null) return;
    setLog(linked);
    setFiles(true);
  }, [visit]);
  return (
    <div className="space-y-3">
      <div role="group" aria-label={t.console.views.label} className="flex flex-wrap gap-1.5">
        {[false, true].map((value) => (
          <button key={String(value)} type="button" aria-pressed={files === value} onClick={() => setFiles(value)} className={cx('btn btn-sm', files === value ? 'border-accent/60 text-accent' : 'text-faint')}>
            {value ? t.console.views.files : t.console.views.live}
          </button>
        ))}
      </div>
      <div hidden={files}>
        <LiveConsole server={server} status={status} visible={!files} />
      </div>
      {files ? (
        <LazyBoundary resetKey={server.id}>
          <LogFiles serverId={server.id} initial={log} />
        </LazyBoundary>
      ) : null}
    </div>
  );
}

function LiveConsole({ server, status, visible }: { server: ServerView; status: RuntimeStatus; visible: boolean }): ReactNode {
  const { t } = useI18n();
  const { state } = useLive();
  const consoleState = useConsole(server.id);
  const { model, connection, send } = consoleState;
  const [filterText, setFilterText] = useState('');
  const deferredFilter = useDeferredValue(filterText);
  const [streams, setStreams] = useState<ReadonlySet<ConsoleStream>>(() => new Set(STREAMS));
  const [following, setFollowing] = useState(true);
  const [unseen, setUnseen] = useState(0);
  const [command, setCommand] = useState('');
  const [sendError, setSendError] = useState<CommandError | null>(null);
  const [sending, setSending] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const scroller = useRef<HTMLDivElement>(null);
  const previousSeq = useRef(0);
  const history = useRef<CommandHistory>(new CommandHistory());
  const copyTimer = useRef<number | null>(null);
  const mounted = useRef(true);
  const pendingRevokes = useRef<Set<() => void>>(new Set());

  useEffect(() => {
    mounted.current = true;
    const revokes = pendingRevokes.current;
    return () => {
      mounted.current = false;
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      for (const revoke of revokes) revoke();
      revokes.clear();
    };
  }, []);

  useEffect(() => {
    history.current = new CommandHistory(loadHistory(server.id));
  }, [server.id]);

  const needle = deferredFilter.trim().toLowerCase();
  const rows = useMemo(() => filterRows(model.rows, { text: deferredFilter, streams }, (row) => renderRef(row.textRef, t, row.text)), [model.rows, deferredFilter, streams, t]);

  useLayoutEffect(() => {
    const element = scroller.current;
    const added = model.lastSeq - previousSeq.current;
    previousSeq.current = model.lastSeq;
    if (element === null) return;
    if (following) element.scrollTop = element.scrollHeight;
    setUnseen((value) => unseenCount(following, value, Math.max(0, added)));
    // a hidden element has no scroll position: go to the end again when it is shown
  }, [rows, model.lastSeq, following, visible]);

  const onScroll = (): void => {
    const element = scroller.current;
    if (element !== null) setFollowing(followAfterScroll(element));
  };

  const jumpToNewest = (): void => {
    const element = scroller.current;
    if (element !== null) element.scrollTop = element.scrollHeight;
    setFollowing(true);
    setUnseen(0);
  };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const text = command.trim();
    if (text === '' || sending) return;
    setSending(true);
    setSendError(null);
    try {
      await send(text);
      history.current.push(text);
      saveHistory(server.id, history.current.items);
      setCommand('');
      jumpToNewest();
    } catch (cause) {
      setSendError(cause instanceof CommandError ? cause : new CommandError('UNKNOWN', t.console.command.sendFailed));
    } finally {
      setSending(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowUp') {
      const previous = history.current.previous(command);
      if (previous !== null) {
        event.preventDefault();
        setCommand(previous);
      }
    } else if (event.key === 'ArrowDown') {
      const next = history.current.next();
      if (next !== null) {
        event.preventDefault();
        setCommand(next);
      }
    }
  };

  const toggleStream = (stream: ConsoleStream): void =>
    setStreams((current) => {
      const next = new Set(current);
      if (next.has(stream)) next.delete(stream);
      else next.add(stream);
      return next;
    });

  // Plain text is formatted only when requested so 2000 live lines never slow down rendering.
  const copyShown = async (): Promise<void> => {
    if (rows.length === 0) return;
    const text = formatConsolePlainText(rows, (row) => renderRef(row.textRef, t, row.text));
    const ok = await copyText(text);
    if (!mounted.current) return;
    setCopyState(ok ? 'copied' : 'failed');
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => {
      copyTimer.current = null;
      if (mounted.current) setCopyState('idle');
    }, 2000);
  };

  const downloadShown = (): void => {
    if (rows.length === 0) return;
    const text = formatConsolePlainText(rows, (row) => renderRef(row.textRef, t, row.text));
    let revoke: (() => void) | null = null;
    revoke = downloadTextFile(text, consoleDownloadFileName(server.name), () => {
      if (revoke !== null) pendingRevokes.current.delete(revoke);
    });
    pendingRevokes.current.add(revoke);
  };

  const crash = status.state === 'crashed' ? state.crashes[server.id] : undefined;
  const crashLines = useMemo(() => {
    if (status.state !== 'crashed') return [];
    return (
      crash?.lastLines.map((line, index) => renderRef(crash.lastLinesRefs?.[index], t, line)) ??
      model.rows
        .filter((row) => row.stream !== 'gap')
        .slice(-15)
        .map((row) => renderRef(row.textRef, t, row.text))
    );
  }, [status.state, crash, model.rows, t]);
  const live = status.state;
  const connectionText = connection === 'open' ? null : connection === 'connecting' ? t.console.connection.connecting : t.console.connection.reconnecting;

  return (
    <div className="space-y-3">
      {status.state === 'crashed' ? <CrashPanel serverId={server.id} status={status} startedAt={server.lastStartedAt} lastLines={crashLines} restart={crash?.restart} /> : null}
      {connectionText === null ? null : <Notice tone="warn">{connectionText}</Notice>}

      <div className="flex flex-wrap items-center gap-2">
        <input
          type="search"
          aria-label={t.console.filter.label}
          placeholder={t.console.filter.placeholder}
          value={filterText}
          onChange={(event) => setFilterText(event.target.value)}
          className="input min-w-0 flex-1 basis-48 sm:max-w-xs"
        />
        <div role="group" aria-label={t.console.filter.streamsLabel} className="flex flex-wrap gap-1.5">
          {STREAMS.map((stream) => (
            <button
              key={stream}
              type="button"
              aria-pressed={streams.has(stream)}
              onClick={() => toggleStream(stream)}
              className={cx('btn btn-sm', streams.has(stream) ? 'border-accent/60 text-accent' : 'text-faint')}
            >
              {t.console.stream[stream]}
            </button>
          ))}
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <p className="num hint">
            {rows.length === model.rows.length ? t.console.filter.lines(model.rows.length) : t.console.filter.linesOf(rows.length, model.rows.length)}
            {model.rows.length >= MAX_CONSOLE_LINES ? t.console.filter.max : ''}
          </p>
          <Button size="sm" icon={copyState === 'copied' ? Check : Copy} disabled={rows.length === 0} onClick={() => void copyShown()}>
            {copyState === 'copied' ? t.console.actions.copied : copyState === 'failed' ? t.console.actions.copyFailed : t.console.actions.copy}
          </Button>
          <Button size="sm" icon={Download} disabled={rows.length === 0} onClick={downloadShown}>
            {t.console.actions.download}
          </Button>
        </div>
      </div>

      <div className="relative">
        <div
          ref={scroller}
          onScroll={onScroll}
          role="log"
          aria-label={t.console.log.label(server.name)}
          tabIndex={0}
          className="console-body relative h-[55dvh] min-h-72 overflow-y-auto rounded-lg border border-line bg-canvas py-2"
        >
          {model.rows.length === 0 ? (
            <p className="px-3 text-faint">{connection === 'open' ? t.console.log.empty : t.console.log.waiting}</p>
          ) : rows.length === 0 ? (
            <p className="px-3 text-faint">{t.console.log.noMatch}</p>
          ) : (
            rows.map((row) => <Row key={row.seq} row={row} needle={needle} />)
          )}
        </div>
        {following ? null : (
          <Button size="sm" icon={ArrowDownToLine} onClick={jumpToNewest} className="absolute right-4 bottom-4 border-accent shadow-lg shadow-black/50">
            {unseen > 0 ? t.console.log.newLines(unseen) : t.console.log.jumpToNewest}
          </Button>
        )}
      </div>

      <form onSubmit={(event) => void submit(event)} className="space-y-2">
        <div className="flex gap-2">
          <input
            aria-label={t.console.command.label}
            aria-describedby={sendError === null ? undefined : 'console-send-error'}
            aria-invalid={sendError === null ? undefined : true}
            className="input console-body min-w-0 flex-1"
            placeholder={live === 'online' || live === 'starting' ? t.console.command.placeholderOnline : t.console.command.placeholderOffline}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            value={command}
            maxLength={1024}
            onChange={(event) => {
              setCommand(event.target.value);
              history.current.resetCursor();
              if (sendError !== null) setSendError(null);
            }}
            onKeyDown={onKeyDown}
          />
          <Button type="submit" variant="primary" icon={Send} loading={sending} disabled={command.trim() === ''}>
            {t.console.command.send}
          </Button>
        </div>
        {sendError === null ? null : (
          <p id="console-send-error" role="alert" className="text-sm text-bad">
            {errorMessage(sendError, t)}
          </p>
        )}
        <p className="hint">{t.console.command.historyHint}</p>
      </form>
    </div>
  );
}
