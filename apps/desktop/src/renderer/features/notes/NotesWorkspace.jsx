import React, { useMemo, useRef, useState, useLayoutEffect } from 'react';
import { PrivateValue } from '../../shared/PrivateValue.jsx';
import { CavalryIcon } from '../../shared/CavalryIcon.jsx';
import { NotesPad } from './NotesPad.jsx';
import { ReviewEntry } from './NotesReviewEntry.jsx';
import { readyTotals, signedMoney, sourceLines } from './notes-review.js';

const dayLabel = new Intl.DateTimeFormat('en-US', {
  weekday: 'long',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'UTC'
});

function groupByDay(entries) {
  const groups = new Map();
  entries.forEach((entry, index) => {
    const date = new Date(entry.date + 'T00:00:00Z');
    const day =
      Number.isFinite(date.valueOf()) && date.toISOString().startsWith(entry.date)
        ? dayLabel.format(date)
        : 'Choose a date';
    if (!groups.has(day)) groups.set(day, []);
    groups.get(day).push({ entry, position: index + 1 });
  });
  return Array.from(groups);
}

function ReviewTotals({ ready, checks, currency }) {
  if (!ready.length)
    return <span>{checks ? 'Check the highlighted details.' : 'All transactions added.'}</span>;
  const totals = readyTotals(ready);
  if (!totals.size) totals.set(currency || 'PHP', 0);
  return (
    <div className="notes-totals">
      {checks ? 'Net change · ready only' : 'Net change'}
      <div>
        {Array.from(totals, ([code, cents]) => (
          <PrivateValue
            key={code}
            amount
            as="strong"
            className={cents < 0 ? 'notes-expense' : cents > 0 ? 'notes-ready' : ''}
          >
            {signedMoney(cents / 100, code)}
          </PrivateValue>
        ))}
      </div>
    </div>
  );
}

function ReviewPlaceholder({ draft, amountsHidden, onChange, removed }) {
  const { text, reviewedText } = draft;
  const blank = !text.trim();
  let title = 'Nothing to review yet';
  let hint = 'Write a note, then review your transactions.';
  if (amountsHidden) {
    title = 'Amounts hidden';
    hint = 'Show amounts to read and review your note.';
  } else if (!blank && text === reviewedText) {
    title = removed ? 'No entries left to review' : 'No transactions found';
    hint = removed ? 'Your note is unchanged.' : 'Try a description, an amount and an account.';
  } else if (!blank) {
    title = reviewedText ? 'Your note has changed' : 'Ready when you are';
    hint = reviewedText
      ? 'Review it again to update the list.'
      : 'Review your note to see the transactions here.';
  }
  return (
    <div className="notes-review-empty">
      <CavalryIcon name="receipt_long" />
      <strong>{title}</strong>
      <p>{hint}</p>
      {!amountsHidden && blank && !draft.loadFailed && (
        <button
          type="button"
          onClick={() => {
            const input = document.getElementById('notes-quick-entry');
            onChange(input.placeholder);
            input.focus();
          }}
        >
          Try an example <CavalryIcon name="chevron_right" />
        </button>
      )}
    </div>
  );
}

export function NotesWorkspace({
  draft,
  workbook,
  processing,
  stale,
  removed,
  ready,
  pending,
  headingRef,
  amountsHidden,
  onChange,
  onReview,
  onAdd,
  onEdit,
  onAccount
}) {
  const { entries, editingEntry, text, reviewedText } = draft;
  const [linked, setLinked] = useState(null);
  const listRef = useRef(null);
  const groups = useMemo(() => groupByDay(entries), [entries]);
  const current = text === reviewedText && !amountsHidden;
  const checks = pending.length - ready.length;
  const added = entries.length - pending.length;
  const disabled = processing || amountsHidden;
  const freshReview = current && entries.length > 0;
  const reviewDisabled = !text.trim() || disabled || Boolean(editingEntry);
  const lines = current ? linked?.lines || [] : [];
  const flagged = current
    ? pending.filter((entry) => entry.issues.length).flatMap(sourceLines)
    : [];
  useLayoutEffect(() => {
    if (current && linked?.keyboard)
      listRef.current?.querySelector('.is-linked')?.scrollIntoView?.({ block: 'nearest' });
  }, [current, linked]);
  useLayoutEffect(() => {
    listRef.current.scrollTop = 0;
  }, [reviewedText]);

  return (
    <div className="notes-workspace">
      <section className="notes-entry-panel" aria-labelledby="notes-writing-heading">
        <header className="notes-panel-title">
          <h2 id="notes-writing-heading">Your note</h2>
        </header>
        <NotesPad
          text={text}
          disabled={processing}
          amountsHidden={amountsHidden}
          onChange={onChange}
          onReview={() => onReview()}
          activeLines={lines}
          flaggedLines={flagged}
          onActiveLine={(line, keyboard) => setLinked(line ? { lines: [line], keyboard } : null)}
        />
        <footer className="notes-actions notes-writing-actions">
          <button
            className="notes-button notes-ai"
            disabled={reviewDisabled}
            onClick={() => onReview(true)}
            type="button"
          >
            <CavalryIcon name="auto_awesome" /> Use AI
          </button>
          <button
            aria-keyshortcuts="Meta+Enter Control+Enter"
            className={`notes-button notes-process-button${freshReview ? '' : ' notes-primary'}`}
            disabled={reviewDisabled}
            onClick={() => onReview()}
            title="Review transactions (⌘Return)"
            type="button"
          >
            {processing ? 'Reviewing…' : 'Review transactions'}
            {!processing && <kbd aria-hidden="true">⌘↵</kbd>}
          </button>
        </footer>
      </section>
      <section
        aria-busy={processing}
        aria-labelledby="notes-review-heading"
        className="notes-review-panel"
      >
        <header className="notes-panel-title">
          <h2 id="notes-review-heading" ref={headingRef} tabIndex={-1}>
            Review
          </h2>
          <div className="notes-counts" aria-live="polite">
            {freshReview && (
              <>
                {ready.length > 0 && (
                  <span className="notes-ready">
                    <CavalryIcon name="check_circle" />
                    {ready.length} ready
                  </span>
                )}
                {checks > 0 && (
                  <span className="notes-check">
                    <b aria-hidden="true">!</b>
                    {checks} to check
                  </span>
                )}
                {added > 0 && <span>{added} added</span>}
              </>
            )}
          </div>
        </header>
        <div className="notes-review-list" ref={listRef}>
          {stale || amountsHidden || !entries.length ? (
            <ReviewPlaceholder
              draft={draft}
              removed={removed}
              amountsHidden={amountsHidden}
              onChange={onChange}
            />
          ) : (
            groups.map(([day, rows]) => (
              <section key={day} className="notes-day">
                <h3>
                  <CavalryIcon name="calendar_month" />
                  {day}
                </h3>
                {rows.map(({ entry, position }) => (
                  <ReviewEntry
                    key={entry.id}
                    entry={entry}
                    workbook={workbook}
                    position={position}
                    isEditing={editingEntry?.id === entry.id}
                    disabled={disabled}
                    onAccount={onAccount}
                    onEdit={onEdit}
                    linked={sourceLines(entry).some((n) => lines.includes(n))}
                    onLink={(item) => setLinked(item ? { lines: sourceLines(item) } : null)}
                  />
                ))}
              </section>
            ))
          )}
        </div>
        <footer className="notes-actions notes-review-actions">
          {freshReview && (
            <ReviewTotals ready={ready} checks={checks} currency={workbook.currency} />
          )}
          {pending.length > 0 && !amountsHidden && (
            <button
              type="button"
              className="notes-button notes-primary"
              disabled={disabled || stale || !ready.length || Boolean(editingEntry)}
              onClick={onAdd}
            >
              <CavalryIcon name="add" /> Add {ready.length} transaction
              {ready.length === 1 ? '' : 's'}
            </button>
          )}
        </footer>
      </section>
    </div>
  );
}
