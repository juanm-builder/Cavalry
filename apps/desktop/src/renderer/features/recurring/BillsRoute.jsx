import { renderInBody } from '../../shared/render-in-body.js';
import { manageDialogFocus } from '../../shared/ModalFocus.jsx';
import { PrivateValue } from '../../shared/PrivateValue.jsx';
import React, { useEffect, useRef, useState } from 'react';
import { BillsAgenda, BillsPeriod, BillAgendaItem } from './BillsAgenda.jsx';
import { CavalryIcon, CavalryIconDisc } from '../../shared/CavalryIcon.jsx';
import { ActionMenu } from '../../shared/ActionMenu.jsx';
import { CategorizedSelect } from '../../shared/CategorizedSelect.jsx';
import { CavalrySelect } from '../../shared/CavalrySelect.jsx';
import { StartBillingMonth } from './StartBillingMonth.jsx';
import { BillsSuggestionsDialog } from './BillsSuggestionsDialog.jsx';
import { BillsEditorModal } from './BillsEditorModal.jsx';
import { BillOccurrenceModal } from './BillOccurrenceModal.jsx';
import { useModalDismiss } from '../../shared/use-modal-dismiss.js';
import {
  canPost,
  getReconciliationPayload,
  getReconciliationTone,
  getRowReconciliation
} from './BillsReconciliation.jsx';

function Icon({ name, className = '' }) {
  return <CavalryIcon className={className} name={name} />;
}

function IconDisc({ name, className = '' }) {
  return <CavalryIconDisc className={className} name={name} />;
}

const BILL_PAGE_SIZE_OPTIONS = Object.freeze([
  { value: '10', label: '10' },
  { value: '25', label: '25' }
]);

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function emit(onAction, type, payload = {}) {
  return typeof onAction === 'function' ? onAction({ type, payload }) : undefined;
}

function ControlSelect({ id, icon, label, options = [], value, className = '', onChange }) {
  return (
    <CavalrySelect
      className={className}
      id={id}
      aria-label={label}
      leadingIcon={icon || ''}
      onChange={(event) => onChange(event.currentTarget.value)}
      options={asArray(options)}
      showLeadingIcon={Boolean(icon)}
      value={value || ''}
    />
  );
}

function KindTabs({ activeKind, onAction }) {
  const tabs = [
    ['all', 'All'],
    ['bill', 'Bills'],
    ['subscription', 'Subscriptions']
  ];
  return (
    <div className="bill-kind-tabs" aria-label="Bill type" role="group">
      {tabs.map(([kind, label]) => (
        <PrivateValue
          as="button"
          key={kind}
          className={activeKind === kind ? 'active' : ''}
          type="button"
          aria-pressed={activeKind === kind}
          onClick={() => emit(onAction, 'set-bills-kind', { billsKind: kind })}
        >
          {label}
        </PrivateValue>
      ))}
    </div>
  );
}

function BillActionMenu({ children, name }) {
  if (!React.Children.toArray(children).length) return null;
  return (
    <ActionMenu className="action-menu">
      <PrivateValue
        as="summary"
        className="btn btn-icon action-menu-trigger"
        aria-description={name}
        title={`Bill actions for ${name}`}
        aria-label="Bill actions"
      >
        <Icon name="more_horiz" />
      </PrivateValue>
      <PrivateValue as="div" className="action-menu-popover">
        {children}
      </PrivateValue>
    </ActionMenu>
  );
}

function BillMenuButton({ label, icon, onClick }) {
  return (
    <button type="button" aria-label={label} onClick={onClick}>
      <Icon name={icon} />
      {label}
    </button>
  );
}

function ArchiveModal({ row, onAction, onClose }) {
  const [error, setError] = useState('');
  const dismiss = useModalDismiss(() => onClose(true));
  function archive() {
    const result = emit(onAction, 'archive-recurring-item', {
      recurringItemId: row.recurringItemId
    });
    if (result && result.ok === false) {
      setError(
        result.errors && result.errors[0]
          ? result.errors[0].message
          : 'The recurring item could not be archived.'
      );
      return;
    }
    onClose(false);
  }
  return renderInBody(
    <div className="modal-backdrop" data-modal-backdrop="true" onMouseDown={dismiss}>
      <div
        className="modal-card bills-dialog bills-archive-dialog"
        role="dialog"
        aria-modal="true"
        ref={manageDialogFocus}
        tabIndex={-1}
        aria-label="Archive recurring item"
      >
        <div className="panel-header">
          <div>
            <div className="badge">
              <Icon name="archive" />
              Archive Recurring Item
            </div>
            <PrivateValue as="h3">{row.name}</PrivateValue>
          </div>
          <button
            className="btn btn-icon"
            type="button"
            onClick={() => onClose(true)}
            aria-label="Close"
          >
            <Icon name="close" />
          </button>
        </div>
        <div className="panel-note">
          Future occurrences will be hidden. Posted transactions remain in the ledger.
        </div>
        {error ? (
          <PrivateValue as="div" className="panel-note status-bad" role="alert">
            {error}
          </PrivateValue>
        ) : null}
        <div className="modal-actions">
          <button className="btn" type="button" onClick={() => onClose(true)}>
            Cancel
          </button>
          <button className="btn btn-danger" type="button" onClick={archive}>
            <Icon name="archive" />
            Archive
          </button>
        </div>
      </div>
    </div>
  );
}

function BillRow({ row, group, agenda, today, onAction, onEdit, onArchive, onSelect, onPay }) {
  const reconciliation = getRowReconciliation(row);
  const reconciliationTransaction = reconciliation.transaction;
  const linkedTransaction =
    row.transaction ||
    (['matched', 'partial'].includes(reconciliation.state) ? reconciliationTransaction : null);
  const displayTone = getReconciliationTone(reconciliation, row.tone);
  const displayStatus =
    reconciliation.state === 'candidate'
      ? reconciliation.statusLabel || 'Review match'
      : reconciliation.state !== 'unmatched' && reconciliation.statusLabel
        ? reconciliation.statusLabel
        : row.status === 'Expected charge not recorded'
          ? 'Not recorded'
          : row.status;
  const reconciliationPayload = getReconciliationPayload(row, reconciliation);
  return (
    <div className={`bill-register-row ${displayTone || ''}`}>
      <BillAgendaItem
        row={row}
        group={group}
        agenda={agenda}
        today={today}
        status={displayStatus || 'Upcoming'}
        reconciliation={reconciliation}
        onSelect={onSelect}
      />
      <div className="bills-actions">
        <BillActionMenu name={row.name}>
          {canPost(row, reconciliation) ? (
            <BillMenuButton
              label="Post linked transaction"
              onClick={() => onPay(row)}
              icon="payments"
            />
          ) : null}
          {reconciliation.entries ? (
            <BillMenuButton
              label="Review linked transactions"
              onClick={() => onSelect(row)}
              icon="visibility"
            />
          ) : row.actions && row.actions.canOpenTransaction && linkedTransaction ? (
            <BillMenuButton
              label={
                reconciliation.state === 'unmatched'
                  ? 'View paid transaction'
                  : 'View matched transaction'
              }
              onClick={() =>
                emit(onAction, 'open-transaction-detail', { transactionId: linkedTransaction.id })
              }
              icon="visibility"
            />
          ) : null}
          {row.actions && row.actions.canReviewPossibleTransaction && row.possibleTransaction ? (
            <BillMenuButton
              label="Review possible matching transaction"
              onClick={() =>
                emit(onAction, 'open-transaction-detail', {
                  transactionId: row.possibleTransaction.id
                })
              }
              icon="rule"
            />
          ) : null}
          {!reconciliation.entries &&
          reconciliation.canUndo &&
          reconciliationPayload.transactionId ? (
            <BillMenuButton
              label="Undo matched transaction"
              onClick={() =>
                emit(onAction, 'undo-recurring-transaction-match', reconciliationPayload)
              }
              icon="undo"
            />
          ) : null}
          {row.actions && row.actions.canEdit ? (
            <BillMenuButton label="Edit recurring item" onClick={() => onEdit(row)} icon="edit" />
          ) : null}
          {row.actions && row.actions.canArchive ? (
            <BillMenuButton
              label="Archive recurring item"
              onClick={() => onArchive(row)}
              icon="archive"
            />
          ) : null}
        </BillActionMenu>
      </div>
    </div>
  );
}

function Pagination({ pagination, onAction }) {
  const data = pagination || {};
  if (!data.visible) return null;
  return (
    <div className="table-pagination bills-table-footer">
      <PrivateValue as="span" className="table-page-copy" role="status">
        Showing {data.showingStart} to {data.showingEnd} of {data.rowCount} items
      </PrivateValue>
      <div>
        <button
          className="btn btn-icon"
          type="button"
          aria-label="Previous page of bills"
          onClick={() => emit(onAction, 'bills-prev-page', { page: data.currentPage })}
          disabled={data.currentPage <= 1}
        >
          <Icon name="chevron_left" />
        </button>
        <PrivateValue
          as="button"
          className="btn btn-quiet"
          type="button"
          aria-label={`Page ${data.currentPage} of ${data.totalPages}. Go to first page`}
          disabled={data.currentPage <= 1}
          title="Go to first page"
          onClick={() => emit(onAction, 'bills-first-page')}
        >
          {data.currentPage} / {data.totalPages}
        </PrivateValue>
        <button
          className="btn btn-icon"
          type="button"
          aria-label="Next page of bills"
          onClick={() => emit(onAction, 'bills-next-page', { page: data.currentPage })}
          disabled={data.currentPage >= data.totalPages}
        >
          <Icon name="chevron_right" />
        </button>
      </div>
      <span className="rows-per-page">
        Rows per page:
        <CavalrySelect
          aria-label="Bills rows per page"
          onChange={(event) =>
            emit(onAction, 'set-bills-rows-per-page', { value: Number(event.currentTarget.value) })
          }
          options={BILL_PAGE_SIZE_OPTIONS}
          showLeadingIcon={false}
          value={String(data.rowsPerPage || 10)}
        />
      </span>
    </div>
  );
}

function FilterPanel({ filters, options, model, onAction }) {
  const [searching, setSearching] = useState(Boolean(filters.search || !model.view));
  const [changes, setDraft] = useState({});
  const draft = { ...filters, ...changes };
  const update = (key, value) => setDraft((current) => ({ ...current, [key]: value }));
  const toggleRef = useRef(null);
  function toggleSearch() {
    if (searching) {
      update('search', filters.search || '');
      toggleRef.current?.focus();
    }
    setSearching(!searching);
  }
  return (
    <form
      className="bills-controls"
      id="bills-filter-form"
      onSubmit={(event) => {
        event.preventDefault();
        emit(onAction, 'apply-bills-filter', draft);
      }}
    >
      <div className="bills-toolbar">
        <BillsPeriod model={model} onAction={onAction} />
        <div className="bills-tools">
          <button
            className="bills-icon"
            type="button"
            onClick={toggleSearch}
            ref={toggleRef}
            aria-label="Search items"
            aria-expanded={searching}
            aria-controls={searching ? 'bills-search' : undefined}
          >
            <Icon name="search" />
          </button>
          <button
            type="button"
            className="bills-link"
            onClick={() => emit(onAction, 'toggle-bills-filter')}
            aria-expanded={draft.filterOpen}
            aria-controls={draft.filterOpen ? 'bill-filters' : undefined}
            title="Filter and sort bills"
            aria-label="Filter and sort bills"
          >
            <Icon name="tune" /> <span>Filter</span>
          </button>
        </div>
      </div>
      {searching && (
        <div className="bill-search-field">
          <Icon name="search" />
          <input
            id="bills-search"
            aria-label="Search bills"
            autoFocus={!filters.search && Boolean(model.view)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                toggleSearch();
              }
            }}
            type="search"
            name="search"
            value={draft.search || ''}
            onChange={(event) => update('search', event.currentTarget.value)}
            placeholder="Search items"
          />
          <button className="bill-search-submit" type="submit" aria-label="Apply bill search">
            <Icon name="chevron_right" />
          </button>
        </div>
      )}
      {draft.filterOpen ? (
        <div className="bill-filter-panel" id="bill-filters">
          <div className="field">
            <label htmlFor="bill-filter-sort">Sort</label>
            <ControlSelect
              id="bill-filter-sort"
              label="Sort bills"
              options={options.sorts}
              value={draft.sort}
              onChange={(value) => emit(onAction, 'set-bills-sort', { value })}
            />
          </div>
          <div className="field">
            <label htmlFor="bill-filter-date">Due Date</label>
            <input
              id="bill-filter-date"
              type="date"
              value={draft.date || ''}
              onChange={(event) => update('date', event.currentTarget.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="bill-filter-status">Status</label>
            <CavalrySelect
              id="bill-filter-status"
              aria-label="Status"
              onChange={(event) => update('status', event.currentTarget.value)}
              options={asArray(options.statuses)}
              showLeadingIcon={false}
              value={draft.status || 'all'}
            />
          </div>
          <div className="field">
            <label htmlFor="bill-filter-category">Category</label>
            <CategorizedSelect
              id="bill-filter-category"
              aria-label="Filter bills by category"
              clearLabel="All Categories"
              options={asArray(options.categories).filter((item) => item.value)}
              placeholder="All Categories"
              value={draft.categoryId || ''}
              onChange={(event) => update('categoryId', event.currentTarget.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="bill-filter-account">Account</label>
            <CavalrySelect
              id="bill-filter-account"
              aria-label="Account"
              leadingIcon="account_balance_wallet"
              onChange={(event) => update('accountId', event.currentTarget.value)}
              options={asArray(options.accounts).map((item) => ({
                ...item,
                icon: item.icon || (item.value ? 'account_balance_wallet' : 'select_all')
              }))}
              value={draft.accountId || ''}
            />
          </div>
          <div className="bill-filter-actions">
            <button className="btn btn-primary" type="submit">
              <Icon name="filter_alt" />
              Apply
            </button>
            <button
              className="btn"
              type="button"
              onClick={() => {
                setDraft({});
                emit(onAction, 'reset-bills-filter');
              }}
            >
              Reset
            </button>
          </div>
        </div>
      ) : null}
    </form>
  );
}

function InactiveRecurring({ items, onAction }) {
  if (!asArray(items).length) return null;
  return (
    <details className="bill-inactive-section">
      <summary>
        <Icon name="archive" />
        <PrivateValue as="span">Inactive ({items.length})</PrivateValue>
        <Icon name="expand_more" />
      </summary>
      <div className="bill-due-queue">
        {items.map((item) => (
          <div className="bill-due-row" key={item.id}>
            <IconDisc
              className="mini-icon info"
              name={item.kind === 'subscription' ? 'sync' : 'archive'}
            />
            <span>
              <PrivateValue as="strong">{item.name}</PrivateValue>
              <PrivateValue as="small">
                {item.frequency} • {item.categoryName}
              </PrivateValue>
            </span>
            <PrivateValue as="b" className="amount neutral">
              {item.amountCopy}
            </PrivateValue>
            <PrivateValue
              as="button"
              aria-label={`Restore ${item.name}`}
              className="btn btn-icon"
              onClick={() =>
                emit(onAction, 'restore-recurring-item', { recurringItemId: item.recurringItemId })
              }
              type="button"
            >
              <Icon name="restore" />
            </PrivateValue>
          </div>
        ))}
      </div>
    </details>
  );
}

export function BillsRoute({
  model,
  onAction,
  initialTargetRecurringItem = null,
  targetRequestKey = 0,
  onTargetHandled
}) {
  const data = model || {};
  const filters = data.filters || {};
  const header = data.header || {};
  const options = data.filterOptions || {
    accounts: [],
    categories: [],
    statuses: [],
    sorts: data.sortOptions || []
  };
  const [editor, setEditor] = useState(null);
  const [editorInstanceKey, setEditorInstanceKey] = useState(0);
  const [dismissed, setDismissed] = useState([]);
  const [archiveRow, setArchiveRow] = useState(null);
  const [detailRow, setDetailRow] = useState(null);

  useEffect(() => {
    if (!targetRequestKey || !initialTargetRecurringItem?.recurringItemId) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setArchiveRow(null);
      setDetailRow(null);
      setEditor({ ...initialTargetRecurringItem });
      setEditorInstanceKey((current) => current + 1);
      onTargetHandled?.(targetRequestKey);
    });
    return () => {
      cancelled = true;
    };
  }, [initialTargetRecurringItem, onTargetHandled, targetRequestKey]);

  function openEditor(row) {
    setDetailRow(null);
    const values =
      row && row.editorValues
        ? row.editorValues
        : {
            recurringItemId: '',
            kind: filters.filterKind === 'subscription' ? 'subscription' : 'bill',
            name: '',
            categoryId: '',
            accountId: '',
            amount: '',
            currency: data.currency || 'PHP',
            frequency: 'Monthly',
            dueDate: data.today || '',
            autoRenew: false,
            isActive: true,
            note: ''
          };
    setEditor(values);
    setEditorInstanceKey((current) => current + 1);
    emit(onAction, 'open-bill-subscription', {
      sheetId: header.sheetId || '',
      recurringItemId: values.recurringItemId || ''
    });
  }

  function openCandidate(candidate) {
    const editorOptions = data.editorOptions || {};
    const categoryIds = new Set(asArray(editorOptions.categories).map((option) => option.value));
    const accountIds = new Set(asArray(editorOptions.accounts).map((option) => option.value));
    const values = {
      recurringItemId: '',
      kind: candidate.kind === 'subscription' ? 'subscription' : 'bill',
      name: candidate.name || '',
      categoryId: categoryIds.has(candidate.categoryId) ? candidate.categoryId : '',
      accountId: accountIds.has(candidate.accountId) ? candidate.accountId : '',
      amount: candidate.amount || '',
      currency: candidate.currency || data.currency || 'PHP',
      frequency: candidate.frequency || 'Monthly',
      dueDate: candidate.nextDueDate || data.today || '',
      autoRenew: candidate.kind === 'subscription',
      isActive: true,
      note: candidate.reason
        ? `Suggested from your transaction history: ${candidate.reason}`
        : `Suggested from ${candidate.transactionCount || 0} similar transactions. Review before saving.`
    };
    setDetailRow(null);
    setArchiveRow(null);
    setEditor(values);
    setEditorInstanceKey((current) => current + 1);
    emit(onAction, 'open-bill-subscription', {
      sheetId: header.sheetId || '',
      recurringItemId: '',
      source: 'recurring-suggestion',
      candidateId: candidate.id || ''
    });
  }

  function closeEditor(notify) {
    setEditor(null);
    if (notify) emit(onAction, 'close-modal');
  }

  function closeArchive(notify) {
    setArchiveRow(null);
    if (notify) emit(onAction, 'close-modal');
  }

  function closeDetail(notify) {
    setDetailRow(null);
    if (notify) emit(onAction, 'close-modal');
  }

  function pay(row) {
    if (!canPost(row)) return;
    setDetailRow(null);
    return emit(onAction, 'pay-bill-row', {
      sheetId: row.sheetId ?? header.sheetId,
      recurringItemId: row.recurringItemId,
      dueDate: row.dueDate,
      billRowId: row.id,
      amount: Number(row.paymentAmount) || row.amount,
      currency: row.currency,
      description: row.name,
      categoryId: row.categoryId,
      primaryAccountId:
        row.expectedTransactionKind === 'liability_payment'
          ? row.fundingAccountId || ''
          : row.accountId,
      secondaryAccountId: row.expectedTransactionKind === 'liability_payment' ? row.accountId : '',
      template: row.paymentTemplate,
      sourceRoute: 'bills',
      recurringTrackingMode: 'link',
      recurringOccurrenceDate: row.dueDate
    });
  }

  function handleDetailAction(action) {
    const result = onAction?.(action);
    if (
      result?.ok &&
      [
        'confirm-recurring-transaction-match',
        'reject-recurring-transaction-match',
        'undo-recurring-transaction-match'
      ].includes(action.type)
    ) {
      setDetailRow(null);
    }
    return result;
  }

  const needsMonth = !header.sheetId && !header.sheetOptions?.length && Boolean(data.today);
  const agenda = data.agenda;
  const detail =
    detailRow &&
    ([
      ...asArray(agenda?.reviewRows),
      ...asArray(agenda?.upcomingRows),
      ...asArray(agenda?.recordedRows),
      ...asArray(data.rows)
    ].find((row) => row.id === detailRow.id) ||
      detailRow);
  const filtered = asArray(data.filterChips).some((chip) => chip !== 'All recurring items');
  const review = data.subscriptionReview;
  const candidates = asArray(review?.candidates);
  const suggestions = candidates.filter((candidate) => !dismissed.includes(candidate.id));
  const reviewCount = suggestions.length;
  const finderOpen = review?.status === 'complete' && !review.closed && !review.error;
  return (
    <section data-react-route="bills" className="bills-route">
      <header className="bills-title">
        <h1>
          <Icon name="calendar_month" />
          Bills &amp; Subscriptions
        </h1>
        {!needsMonth && (
          <div className="bills-head-tools">
            <KindTabs activeKind={filters.filterKind || 'all'} onAction={onAction} />
            <button
              aria-label="Create bill or subscription"
              className="bills-primary"
              disabled={!header.sheetId}
              onClick={() => openEditor(null)}
              type="button"
            >
              <Icon name="add" /> Add item
            </button>
          </div>
        )}
      </header>
      <div className="bills-body">
        {data.feedback && data.feedback.error ? (
          <PrivateValue as="div" className="panel-note status-bad" role="alert">
            {data.feedback.error}
          </PrivateValue>
        ) : null}
        {data.subscriptionReview && data.subscriptionReview.error ? (
          <PrivateValue as="div" className="panel-note status-bad" role="alert">
            {data.subscriptionReview.error}
          </PrivateValue>
        ) : null}
        {needsMonth ? (
          <section className="bills-start-month">
            <Icon name="calendar_month" />
            <h2>Start your first billing month</h2>
            <p>
              Create a blank month for bills and budgets. Your existing schedules will appear here.
            </p>
            <StartBillingMonth date={data.today} onAction={onAction} className="bills-primary" />
          </section>
        ) : (
          <>
            <FilterPanel
              key={[
                filters.search,
                filters.status,
                filters.categoryId,
                filters.accountId,
                filters.date,
                header.sheetId
              ].join('|')}
              filters={{ ...filters, filterOpen: data.filterOpen === true }}
              model={data}
              options={options}
              onAction={onAction}
            />
            {filtered ? (
              <div className="bills-active-filter-note">
                <PrivateValue as="span">
                  {asArray(data.filterChips)
                    .filter((chip) => chip !== 'All recurring items')
                    .join(' · ')}
                </PrivateValue>
                <button
                  className="btn btn-quiet"
                  type="button"
                  onClick={() => emit(onAction, 'reset-bills-filter')}
                >
                  Clear
                </button>
              </div>
            ) : null}
            <BillsAgenda
              key={[data.view, header.sheetId, filters.status].join('|')}
              model={data}
              filtered={filtered}
              onAction={onAction}
              renderRow={(row, group) => (
                <BillRow
                  key={row.id}
                  row={row}
                  group={group}
                  agenda={Boolean(agenda)}
                  today={data.today}
                  onAction={onAction}
                  onEdit={openEditor}
                  onArchive={setArchiveRow}
                  onSelect={setDetailRow}
                  onPay={pay}
                />
              )}
            />
            <Pagination pagination={agenda?.pagination || data.pagination} onAction={onAction} />
          </>
        )}
        <footer className="bills-footer">
          <InactiveRecurring items={data.inactiveItems} onAction={onAction} />
          {!needsMonth && (
            <button
              className="bills-link bills-scan-button"
              disabled={!header.sheetId || header.scanDisabled}
              onClick={() =>
                emit(onAction, 'scan-subscription-review', { sheetId: header.sheetId || '' })
              }
              type="button"
            >
              <Icon name={header.scanDisabled ? header.scanIcon : 'auto_awesome'} />
              {header.scanDisabled ? header.scanLabel : 'Find recurring'}
              {reviewCount > 0 && !header.scanDisabled ? <span>{reviewCount}</span> : null}
            </button>
          )}
        </footer>
      </div>
      {finderOpen && !editor && !archiveRow && !detail && (
        <BillsSuggestionsDialog
          candidates={suggestions}
          hiddenCount={candidates.length - reviewCount}
          onDismiss={(id) => setDismissed((current) => [...current, id])}
          onRestore={() => setDismissed([])}
          onReview={openCandidate}
          onClose={() => emit(onAction, 'close-subscription-review')}
        />
      )}
      {detail ? (
        <BillOccurrenceModal
          row={detail}
          onPay={pay}
          onAction={handleDetailAction}
          onEdit={openEditor}
          onClose={closeDetail}
        />
      ) : null}
      {editor ? (
        <BillsEditorModal
          today={data.today}
          key={`${editor.recurringItemId || 'new'}:${editorInstanceKey}`}
          initialValues={editor}
          options={
            data.editorOptions || {
              currency: data.currency || 'PHP',
              categories: [],
              accounts: [],
              frequencies: ['Monthly']
            }
          }
          onAction={onAction}
          onClose={closeEditor}
        />
      ) : null}
      {archiveRow ? (
        <ArchiveModal row={archiveRow} onAction={onAction} onClose={closeArchive} />
      ) : null}
    </section>
  );
}
