import React, { useState } from 'react';
import { PrivateValue } from '../../shared/PrivateValue.jsx';
import { CavalryIcon } from '../../shared/CavalryIcon.jsx';
import { CavalrySelect } from '../../shared/CavalrySelect.jsx';
import { getRowReconciliation } from './BillsReconciliation.jsx';
import { BILLS_AGENDA_DAYS } from './bills-agenda-options.js';

const horizonOptions = BILLS_AGENDA_DAYS.map((days) => ({
  value: String(days),
  label: 'Next ' + days + ' days'
}));

function dateLabel(value, options = { month: 'short', day: 'numeric' }) {
  if (!value) return '';
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime())
    ? date.toLocaleDateString('en-US', { ...options, timeZone: 'UTC' })
    : '';
}

export function BillsPeriod({ model, onAction }) {
  const header = model.header || {};
  const agenda = model.agenda;
  const sheets = header.sheetOptions || [];
  const index = sheets.findIndex((option) => option.value === header.sheetId);
  function choose(value) {
    if (value) onAction?.({ type: 'set-bills-sheet', payload: { value } });
  }
  return (
    <div className="bills-period">
      {agenda ? (
        <strong>
          Today, {dateLabel(model.today, { month: 'short', day: 'numeric', year: 'numeric' })}
        </strong>
      ) : (
        <button
          className="bills-icon"
          type="button"
          aria-label="Previous month"
          disabled={index <= 0}
          onClick={() => choose(sheets[index - 1].value)}
        >
          <CavalryIcon name="chevron_left" />
        </button>
      )}
      <CavalrySelect
        className={agenda ? 'bills-switch' : 'bills-switch bills-selected-month'}
        aria-label="Bills month"
        options={sheets}
        value={agenda ? '' : header.sheetId}
        placeholder="View by month"
        disabled={!sheets.length}
        showLeadingIcon={false}
        onChange={(event) => choose(event.currentTarget.value)}
      />
      {!agenda && (
        <>
          <button
            className="bills-icon"
            type="button"
            aria-label="Next month"
            disabled={index < 0 || index === sheets.length - 1}
            onClick={() => choose(sheets[index + 1].value)}
          >
            <CavalryIcon name="chevron_right" />
          </button>
          {model.view === 'month' && sheets.length > 0 && (
            <button
              type="button"
              className="bills-link"
              onClick={() => onAction?.({ type: 'set-bills-agenda', payload: {} })}
            >
              <span>Back to today</span>
              <span>Today</span>
            </button>
          )}
        </>
      )}
    </div>
  );
}

function ServiceMark({ row }) {
  // Keep all service marks local. Other merchants use the workbook's existing icon.
  if (/^vercel$/i.test(row.name))
    return (
      <span className="bills-mark vercel" aria-hidden="true">
        <svg viewBox="0 0 24 24">
          <path d="M12 2 24 22H0Z" fill="currentColor" />
        </svg>
      </span>
    );
  if (/^chatgpt\b/i.test(row.name))
    return (
      <span className="bills-mark chatgpt" aria-hidden="true">
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          {Array.from({ length: 6 }, (_, i) => (
            <path
              key={i}
              transform={'rotate(' + i * 60 + ' 12 12)'}
              d="M9.1 13.68V7.56l5.08-2.93c3.1-1.79 7.26.57 7.26 4.33q0 1.18-.64 2.38"
            />
          ))}
        </svg>
      </span>
    );
  return (
    <span className={'bills-mark ' + row.kind}>
      <CavalryIcon name={row.icon || 'receipt_long'} />
    </span>
  );
}

function reviewText(row, reconciliation, status, today) {
  const automatic =
    row.kind === 'subscription' || row.autoRenew || row.expectedTransactionKind === 'card_charge';
  const date = row.dueDate === today ? 'today' : dateLabel(row.dueDate);
  const when = (automatic ? 'Expected ' : 'Due ') + date;
  if (reconciliation.pendingCandidate) return when + ' · ' + status + ' · Review possible match';
  if (reconciliation.state === 'candidate') return when + ' · Review match';
  if (reconciliation.state === 'partial' || row.status === 'Partial')
    return when + ' · ' + status + ' · Balance remaining';
  const account = row.paymentMethod && row.paymentMethod !== 'Not set' ? row.paymentMethod : '';
  if (row.dueDate === today) return [when, account].filter(Boolean).join(' · ');
  if (automatic) return when + ' · No matching transaction' + (account ? ' on ' + account : '');
  return [when, status, account].filter(Boolean).join(' · ');
}

export function BillAgendaItem({ row, group, agenda, today, status, reconciliation, onSelect }) {
  const review = group === 'review',
    recorded = group === 'recorded';
  const transaction = row.transaction || reconciliation.transaction;
  const date = (recorded && (row.recordedDate || transaction?.date)) || row.dueDate;
  const relative = recorded
    ? date === today
      ? 'Today'
      : dateLabel(date, { weekday: 'long' })
    : row.relativeDateLabel;
  const account = (recorded && transaction?.accountName) || row.paymentMethod;
  const kind = row.kind === 'subscription' ? 'subscription' : 'bill';
  const description = review
    ? reviewText(row, reconciliation, status, today)
    : recorded
      ? agenda && reconciliation.source === 'automatic' && !row.excessAmount
        ? 'Matched automatically'
        : status
      : row.frequency
        ? row.frequency + ' ' + kind
        : row.metaLabel;
  const amount = recorded
    ? row.recordedAmountCopy || row.amountCopy
    : row.dueAmountCopy || row.amountCopy;
  const open = () => onSelect(row);
  return (
    <>
      <PrivateValue
        as="button"
        className="bills-item"
        type="button"
        aria-haspopup="dialog"
        onClick={open}
        aria-label={review ? undefined : status + ': ' + row.name}
        aria-description={
          review
            ? undefined
            : [dateLabel(date), description, account, amount].filter(Boolean).join(' · ')
        }
      >
        {!review && (
          <time dateTime={date}>
            <strong>{dateLabel(date)}</strong>
            <small>{relative}</small>
          </time>
        )}
        <ServiceMark row={row} />
        <span className="bills-service">
          <strong>{row.name}</strong>
          <small className={row.excessAmount > 0 ? 'bills-check-entries' : undefined}>
            {description}
          </small>
        </span>
        {!review && (
          <span className="bills-method">
            {account && account !== 'Not set' ? (
              <>
                <CavalryIcon
                  name={
                    row.expectedTransactionKind === 'card_charge' ||
                    row.expectedTransactionKind === 'liability_payment'
                      ? 'credit_card'
                      : 'account_balance_wallet'
                  }
                />
                {account}
              </>
            ) : null}
          </span>
        )}
        <PrivateValue as="b" amount className="bills-amount">
          {amount}
        </PrivateValue>
      </PrivateValue>
      {review && (
        <PrivateValue
          as="button"
          className="bills-primary bills-review"
          type="button"
          aria-haspopup="dialog"
          aria-label={status + ': ' + row.name}
          onClick={open}
        >
          Review
        </PrivateValue>
      )}
    </>
  );
}

function monthlyGroups(model) {
  const groups = { reviewRows: [], upcomingRows: [], recordedRows: [] };
  for (const row of model.rows || []) {
    const { state } = getRowReconciliation(row);
    if (state === 'candidate' || state === 'partial') groups.reviewRows.push(row);
    else if (state === 'matched' || row.status === 'Paid') groups.recordedRows.push(row);
    else if (row.status === 'Upcoming' && row.dueDate !== model.today)
      groups.upcomingRows.push(row);
    else groups.reviewRows.push(row);
  }
  return groups;
}

function MonthOverview({ overview }) {
  return (
    <section className="bills-month-totals" aria-label="Billing overview">
      {(
        overview || ['Scheduled', 'Recorded', 'To review'].map((label) => ({ label, value: '—' }))
      ).map((item) => (
        <div key={item.label}>
          <PrivateValue amount as="strong">
            {item.value}
          </PrivateValue>{' '}
          {item.label.toLowerCase()}
        </div>
      ))}
    </section>
  );
}

export function BillsAgenda({ model, renderRow, onAction, filtered }) {
  const [collapsed, setCollapsed] = useState(false);
  const agenda = model.agenda;
  const { reviewRows, upcomingRows, recordedRows } = agenda || monthlyGroups(model);
  const empty = !reviewRows.length && !upcomingRows.length && !recordedRows.length;
  const canChangeRange =
    agenda && (!model.filters?.status || ['all', 'upcoming', 'due'].includes(model.filters.status));
  const count = agenda?.reviewCount ?? reviewRows.length;
  const reviewKind = reviewRows.every((row) => row.kind === 'subscription')
    ? 'charge'
    : reviewRows.every((row) => row.kind === 'bill')
      ? 'bill'
      : 'item';
  const historyTitle = agenda
    ? 'Recorded in ' + dateLabel(model.today, { month: 'long' })
    : 'Recorded';
  const partialCount = agenda?.partialCount ?? 0;
  const shownHistoryCount = (agenda?.recordedCount ?? recordedRows.length) + partialCount;
  const partialsOnly =
    partialCount > 0 &&
    !agenda.recordedCount &&
    reviewRows.some((row) => row.status === 'Partial' && row.recordedAmount > 0);
  const excessCount = agenda?.excessCount ?? model.excessCount ?? 0;
  return (
    <>
      {!agenda && <MonthOverview overview={model.overview} />}
      {reviewRows.length > 0 && (
        <section className="bills-review-list">
          <h2>
            <CavalryIcon name="info" />
            {count} {reviewKind}
            {count !== 1 ? 's' : ''} to check
          </h2>
          {reviewRows.map((row) => renderRow(row, 'review'))}
        </section>
      )}
      {excessCount > 0 && (
        <div className="bills-clear bills-check-payments">
          <CavalryIcon name="info" />
          <span>
            {excessCount === 1 ? 'One item has' : `${excessCount} items have`} more recorded than
            expected.
          </span>
          {model.filters?.status !== 'attention' && (
            <button
              type="button"
              className="bills-link"
              onClick={() =>
                onAction?.({ type: 'set-bills-status', payload: { billsStatus: 'attention' } })
              }
            >
              Show items to check
            </button>
          )}
        </div>
      )}
      {agenda && !agenda.reviewCount && !excessCount && !filtered && !empty && (
        <div className="bills-clear">
          <CavalryIcon name="check_circle" />
          Nothing needs review today.
        </div>
      )}
      {(upcomingRows.length > 0 || canChangeRange) && (
        <section className="bills-timeline">
          <header>
            <h2>{agenda ? 'Coming up' : 'Upcoming'}</h2>
            {agenda && (
              <>
                <CavalrySelect
                  className="bills-switch bills-range"
                  aria-label="Upcoming date range"
                  options={horizonOptions}
                  value={String(agenda.days)}
                  showLeadingIcon={false}
                  onChange={(event) =>
                    onAction?.({
                      type: 'set-bills-agenda',
                      payload: { days: Number(event.currentTarget.value) }
                    })
                  }
                />
                <div className="bills-forecast" aria-live="polite">
                  <span>
                    {dateLabel(agenda.startDate)} – {dateLabel(agenda.endDate)}
                  </span>
                  {agenda.upcomingCount > 0 && (
                    <PrivateValue amount as="strong">
                      {agenda.upcomingTotalCopy}
                    </PrivateValue>
                  )}
                </div>
              </>
            )}
          </header>
          {upcomingRows.map((row) => renderRow(row, 'upcoming'))}
          {agenda && !upcomingRows.length && !empty && (
            <p className="bills-muted">
              {agenda.upcomingCount
                ? 'Upcoming items are on another page.'
                : filtered
                  ? 'No upcoming items match these filters.'
                  : 'Nothing scheduled in the next ' + agenda.days + ' days.'}
            </p>
          )}
        </section>
      )}
      {(recordedRows.length > 0 || partialsOnly) && (
        <section className="bills-timeline bills-recorded">
          <h2>
            <button
              type="button"
              aria-expanded={!collapsed}
              onClick={() => setCollapsed(!collapsed)}
            >
              {historyTitle} <small>({shownHistoryCount})</small>
              {agenda && (collapsed || shownHistoryCount > 1) && (
                <PrivateValue amount as="span">
                  {agenda.recordedTotalCopy}
                </PrivateValue>
              )}
              <CavalryIcon name={collapsed ? 'chevron_right' : 'expand_more'} />
            </button>
          </h2>
          {!collapsed && partialCount > 0 && (
            <div className="bills-partial-total">
              <span>
                Partial payments on {partialCount} open {partialCount === 1 ? 'item' : 'items'}
              </span>
              <PrivateValue amount as="strong">
                {agenda.partialTotalCopy}
              </PrivateValue>
            </div>
          )}
          {!collapsed && recordedRows.map((row) => renderRow(row, 'recorded'))}
        </section>
      )}
      {agenda?.unresolvedFxCount > 0 && (
        <p className="bills-muted" role="status">
          Totals exclude items without a verified exchange rate.
        </p>
      )}
      {empty && model.filters?.status === 'attention' && (
        <div className="bills-clear" role="status">
          <CavalryIcon name="check_circle" />
          <span>Nothing needs review in this view.</span>
          <button
            type="button"
            className="bills-link"
            onClick={() =>
              onAction?.({ type: 'set-bills-status', payload: { billsStatus: 'all' } })
            }
          >
            Show all statuses
          </button>
        </div>
      )}
      {empty && model.filters?.status !== 'attention' && (
        <div className="empty-state compact-empty" role="status">
          <strong>
            {agenda && model.filters?.filterKind === 'subscription'
              ? 'No subscriptions match this view.'
              : 'No bills match this view.'}
          </strong>
          <p>
            {!model.header?.sheetId
              ? 'Choose a billing month to get started.'
              : filtered
                ? 'Try another search or clear the filters.'
                : 'Add an item or use Find recurring to review past charges.'}
          </p>
        </div>
      )}
    </>
  );
}
