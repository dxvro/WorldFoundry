import { ChevronDown, ChevronUp, X } from 'lucide-react';
import { useDeferredValue, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Button } from '../../components/ui';
import { useI18n } from '../../i18n';
import { findMatches, matchFrom, stepMatch, NO_MATCHES } from '../../lib/textSearch';

// Line and column (both from 1) of a position
export function positionOf(text: string, offset: number): { line: number; column: number } {
  let line = 1;
  let start = 0;
  for (let at = text.indexOf('\n'); at >= 0 && at < offset; at = text.indexOf('\n', at + 1)) {
    line++;
    start = at + 1;
  }
  return { line, column: offset - start + 1 };
}

interface TextEditorProps {
  label: string;
  value: string;
  readOnly: boolean;
  onChange: (value: string) => void;
  onSave: () => void;
}

// A plain text field with a find bar (Ctrl+F), Ctrl+S and the position of the cursor. Lines are not wrapped, so the
// height of every line is the same and a match can be scrolled to.
export function TextEditor({ label, value, readOnly, onChange, onSave }: TextEditorProps): ReactNode {
  const { t } = useI18n();
  const e = t.zomboidFiles.editor;
  const area = useRef<HTMLTextAreaElement>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const [finding, setFinding] = useState(false);
  // counts the presses of Ctrl+F: each one puts the cursor into the find bar
  const [opened, setOpened] = useState(0);
  const [needle, setNeedle] = useState('');
  const [current, setCurrent] = useState(0);
  const [cursor, setCursor] = useState(0);
  // counting lines and searching must not slow down typing in a large file
  const deferredText = useDeferredValue(value);
  const deferredCursor = useDeferredValue(cursor);
  const deferredNeedle = useDeferredValue(needle);
  const position = useMemo(() => positionOf(deferredText, Math.min(deferredCursor, deferredText.length)), [deferredText, deferredCursor]);
  const matches = useMemo(() => (finding ? findMatches(deferredText, deferredNeedle) : NO_MATCHES), [finding, deferredText, deferredNeedle]);
  const count = matches.starts.length;
  const shown = count === 0 ? 0 : Math.min(current, count - 1);
  const matchLine = useMemo(() => (matches.starts[shown] === undefined ? null : positionOf(deferredText, matches.starts[shown]).line), [matches, shown, deferredText]);

  const select = (index: number): void => {
    const element = area.current;
    const start = matches.starts[index];
    if (element === null || start === undefined) return;
    setCurrent(index);
    element.setSelectionRange(start, start + matches.length);
    setCursor(start);
    const lineHeight = Number.parseFloat(getComputedStyle(element).lineHeight);
    if (Number.isFinite(lineHeight)) element.scrollTop = Math.max(0, (positionOf(value, start).line - 1) * lineHeight - element.clientHeight / 2);
  };

  // a new search starts at the cursor
  const searched = useRef('');
  useEffect(() => {
    // the matches still belong to the search before until the deferred text has caught up
    if (!finding || deferredNeedle !== needle || searched.current === deferredNeedle) return;
    searched.current = deferredNeedle;
    if (count > 0) select(matchFrom(matches, area.current?.selectionStart ?? 0));
  });

  const openFind = (): void => {
    const element = area.current;
    // pressed inside the find bar, the search that was typed there stays
    const selection = element === null || document.activeElement !== element ? '' : value.slice(element.selectionStart, element.selectionEnd);
    if (selection !== '' && selection.length <= 200 && !selection.includes('\n')) setNeedle(selection);
    searched.current = '';
    setFinding(true);
    setOpened((value) => value + 1);
  };
  useEffect(() => {
    if (!finding) return;
    findInput.current?.focus();
    findInput.current?.select();
  }, [finding, opened]);

  const closeFind = (): void => {
    setFinding(false);
    area.current?.focus();
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey)) return;
    const key = event.key.toLowerCase();
    if (key === 's') {
      event.preventDefault();
      onSave();
    } else if (key === 'f') {
      event.preventDefault();
      openFind();
    }
  };

  const onFindKey = (event: KeyboardEvent): void => {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (count > 0) select(stepMatch(shown, count, event.shiftKey ? -1 : 1));
    }
  };
  // also while one of the buttons of the find bar has the focus
  const onFindEscape = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    closeFind();
  };

  return (
    // the shortcuts belong to the editor only: elsewhere on the page the browser keeps its own
    <div onKeyDown={onKeyDown} className="space-y-2">
      {finding ? (
        <div role="search" aria-label={e.find} onKeyDown={onFindEscape} className="flex flex-wrap items-center gap-2">
          <input ref={findInput} type="text" className="input min-w-0 flex-1 basis-48 sm:max-w-xs" aria-label={e.find} placeholder={e.find} value={needle} onChange={(event) => setNeedle(event.target.value)} onKeyDown={onFindKey} />
          <Button size="sm" iconOnly icon={ChevronUp} disabled={count === 0} onClick={() => select(stepMatch(shown, count, -1))}>
            {e.previous}
          </Button>
          <Button size="sm" iconOnly icon={ChevronDown} disabled={count === 0} onClick={() => select(stepMatch(shown, count, 1))}>
            {e.next}
          </Button>
          <p role="status" className="num hint">
            {deferredNeedle === '' ? '' : matchLine === null ? e.noMatch : e.matches(shown + 1, count, matches.capped, matchLine)}
          </p>
          <Button size="sm" variant="ghost" iconOnly icon={X} onClick={closeFind}>
            {e.closeFind}
          </Button>
        </div>
      ) : null}
      <textarea
        ref={area}
        aria-label={label}
        aria-keyshortcuts="Control+S Control+F"
        wrap="off"
        className="input num min-h-[28rem] w-full overflow-auto font-mono text-sm leading-relaxed"
        spellCheck={false}
        value={value}
        readOnly={readOnly}
        onChange={(event) => {
          onChange(event.target.value);
          setCursor(event.target.selectionStart);
        }}
        onSelect={(event) => setCursor(event.currentTarget.selectionStart)}
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="num hint">{e.position(position.line, position.column)}</p>
        <p className="hint">{e.shortcuts}</p>
      </div>
    </div>
  );
}
