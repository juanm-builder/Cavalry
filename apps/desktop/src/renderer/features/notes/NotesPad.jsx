import React, { memo, useLayoutEffect, useMemo, useRef } from 'react';
import { HIDDEN_AMOUNT } from '../../shared/amount-privacy.js';
import { isDateHeading } from './notes-source.js';
import './notes-pad.css';

const example = 'Sept 10\ncoffee 180 cash\ngroceries – 2,450\n\nCheck the taxi receipt later…';

const PadLine = memo(function PadLine({ line, number, active, flagged }) {
  const classes = ['notes-pad-line'];
  if (isDateHeading(line)) classes.push('is-date');
  if (active) classes.push('is-active');
  if (flagged) classes.push('is-flagged');
  return (
    <div className={classes.join(' ')} data-line={number}>
      {line}
    </div>
  );
});

// Search actual row bounds because one written line can wrap across several rules.
function lineAtY(rows, y) {
  let low = 0;
  let high = rows.length - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const { top, bottom } = rows[mid].getBoundingClientRect();
    if (y < top) high = mid - 1;
    else if (y >= bottom) low = mid + 1;
    else return mid + 1;
  }
  return null;
}

function syncScroll(input) {
  input.parentElement.style.setProperty('--pad-offset', `${-input.scrollTop}px`);
}

export function NotesPad({
  text,
  disabled,
  amountsHidden,
  onChange,
  onReview,
  activeLines,
  flaggedLines,
  onActiveLine
}) {
  const inputRef = useRef(null);
  const linesRef = useRef(null);
  const localLine = useRef(null);
  const value = amountsHidden ? HIDDEN_AMOUNT : text;
  const lines = useMemo(() => (value ? value.split(/\r?\n/) : []), [value]);
  const active = new Set(amountsHidden ? [] : activeLines);
  const flagged = new Set(amountsHidden ? [] : flaggedLines);
  const first = active.size ? Math.min(...active) : null;
  const last = active.size ? Math.max(...active) : null;

  useLayoutEffect(() => {
    // Leave caret scrolling to the native editor. Only reveal lines linked from review.
    if (!first || (localLine.current >= first && localLine.current <= last)) return;
    const input = inputRef.current;
    const rows = linesRef.current;
    const start = rows.children[first - 1];
    const end = rows.children[last - 1];
    if (!start || !end) return;
    function reveal() {
      const top = start.offsetTop;
      const bottom = end.offsetTop + end.offsetHeight;
      if (top < input.scrollTop || bottom > input.scrollTop + input.clientHeight) {
        const spare = Math.max(0, input.clientHeight - (bottom - top));
        input.scrollTop = Math.max(0, top - Math.min(30, spare));
        syncScroll(input);
      }
    }
    reveal();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(reveal);
    observer.observe(input);
    observer.observe(rows);
    return () => observer.disconnect();
  }, [first, last]);

  function highlight(line, keyboard) {
    localLine.current = line;
    onActiveLine(line, keyboard);
  }

  function followCaret(event) {
    if (amountsHidden) return;
    const input = event.currentTarget;
    const caret =
      input.selectionDirection === 'backward' ? input.selectionStart : input.selectionEnd;
    highlight(input.value.slice(0, caret).split('\n').length, true);
  }

  return (
    <div className="notes-pad">
      <span hidden id="notes-writing-help">
        {amountsHidden
          ? 'Show amounts to read and edit your note.'
          : 'Write freely. Review transactions when you’re ready.'}
      </span>
      <div aria-hidden="true" className="notes-pad-lines" ref={linesRef}>
        {lines.map((line, index) => (
          <PadLine
            key={index}
            line={line}
            number={index + 1}
            active={active.has(index + 1)}
            flagged={flagged.has(index + 1)}
          />
        ))}
      </div>
      <textarea
        aria-label="Transaction notes"
        aria-describedby="notes-writing-help"
        aria-keyshortcuts="Meta+Enter Control+Enter"
        autoCapitalize="sentences"
        autoComplete="off"
        id="notes-quick-entry"
        disabled={disabled}
        readOnly={amountsHidden}
        ref={inputRef}
        spellCheck={false}
        placeholder={amountsHidden ? '' : example}
        value={value}
        onChange={(event) => {
          if (!amountsHidden) onChange(event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          if (
            !event.nativeEvent.isComposing &&
            (event.metaKey || event.ctrlKey) &&
            event.key === 'Enter'
          ) {
            event.preventDefault();
            if (!amountsHidden) onReview();
          }
        }}
        onFocus={followCaret}
        onClick={followCaret}
        onSelect={followCaret}
        onBlur={() => highlight(null, false)}
        onScroll={(event) => syncScroll(event.currentTarget)}
        onPointerMove={(event) => {
          if (amountsHidden || event.pointerType === 'touch' || event.buttons) return;
          const line = lineAtY(linesRef.current.children, event.clientY);
          if (line !== localLine.current) highlight(line, false);
        }}
        onPointerLeave={(event) => {
          if (event.currentTarget === document.activeElement) followCaret(event);
          else highlight(null, false);
        }}
      />
    </div>
  );
}
