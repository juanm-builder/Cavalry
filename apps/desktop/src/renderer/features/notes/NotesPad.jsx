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

// WebKit paints the full ruled line height above the baseline. Use the
// measured glyph position in the existing line mirror for a collapsed caret.
// Native editing, composition, selection and undo stay in the textarea.
function positionCaret(input, mirror, composing) {
  if (!input || !mirror) return;
  const hide = () => mirror.removeAttribute('data-caret');
  if (
    input !== document.activeElement ||
    input.disabled ||
    input.readOnly ||
    composing ||
    input.selectionStart !== input.selectionEnd
  ) {
    hide();
    return;
  }
  const before = input.value.slice(0, input.selectionStart);
  const line = mirror.children[before.split('\n').length - 1];
  const offset = before.length - before.lastIndexOf('\n') - 1;
  const box = mirror.getBoundingClientRect();
  if (!box.width) return hide();

  let x;
  let center;
  if (!line?.firstChild) {
    if (offset) return hide();
    const style = getComputedStyle(mirror);
    x = parseFloat(style.paddingLeft);
    center =
      (line ? line.offsetTop : parseFloat(style.paddingTop)) + parseFloat(style.lineHeight) / 2;
  } else {
    if (offset > line.firstChild.length) return hide();
    const range = document.createRange();
    range.setStart(line.firstChild, offset);
    range.collapse(true);
    const rect = range.getBoundingClientRect?.();
    if (!rect?.height) return hide();
    x = rect.left - box.left;
    center = rect.top - box.top + rect.height / 2;
  }
  if (!Number.isFinite(x) || !Number.isFinite(center)) return hide();
  mirror.style.setProperty('--caret-left', `${Math.round(x)}px`);
  mirror.style.setProperty('--caret-center', `${Math.round(center)}px`);
  mirror.setAttribute('data-caret', '');
  for (const animation of mirror.getAnimations?.() || []) {
    if (animation.animationName === 'notes-blink') animation.currentTime = 0;
  }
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
  const composing = useRef(false);
  const value = amountsHidden ? HIDDEN_AMOUNT : text;
  const lines = useMemo(() => (value ? value.split(/\r?\n/) : []), [value]);
  const active = new Set(amountsHidden ? [] : activeLines);
  const flagged = new Set(amountsHidden ? [] : flaggedLines);
  const first = active.size ? Math.min(...active) : null;
  const last = active.size ? Math.max(...active) : null;

  function syncCaret() {
    positionCaret(inputRef.current, linesRef.current, composing.current);
  }

  useLayoutEffect(() => {
    syncCaret();
    syncScroll(inputRef.current);
  }, [value, disabled, amountsHidden]);

  useLayoutEffect(() => {
    const mirror = linesRef.current;
    const hide = () => mirror.removeAttribute('data-caret');
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(syncCaret);
    observer?.observe(mirror);
    window.addEventListener('blur', hide);
    window.addEventListener('focus', syncCaret);
    return () => {
      observer?.disconnect();
      window.removeEventListener('blur', hide);
      window.removeEventListener('focus', syncCaret);
    };
  }, []);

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
    syncCaret();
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
        onCompositionStart={() => {
          composing.current = true;
          syncCaret();
        }}
        onCompositionEnd={() => {
          composing.current = false;
          syncCaret();
        }}
        onBlur={() => {
          composing.current = false;
          linesRef.current?.removeAttribute('data-caret');
          highlight(null, false);
        }}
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
