import { StartBillingMonth } from './StartBillingMonth.jsx';
import { renderInBody } from '../../shared/render-in-body.js';
import React from 'react';
import { manageDialogFocus } from '../../shared/ModalFocus.jsx';
import { PrivateValue } from '../../shared/PrivateValue.jsx';
import { CavalryIcon } from '../../shared/CavalryIcon.jsx';
import { useModalDismiss } from '../../shared/use-modal-dismiss.js';
import {
  canPost,
  getReconciliationPayload,
  getReconciliationTone,
  getRowReconciliation
} from './BillsReconciliation.jsx';

function shortDate(value) {
  return String(value || '').replace(/^([A-Za-z]{3})[a-z]+ /, '$1 ');
}

function transactionDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return value || '';
  return new Intl.DateTimeFormat('en', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC'
  }).format(new Date(`${value}T00:00:00Z`));
}

function emit(onAction, type, payload = {}) {
  return typeof onAction === 'function' ? onAction({ type, payload }) : undefined;
}

function LinkedTransactions({ row, reconciliation, onAction }) {
  return (
    <section className="bill-detail-match">
      <div className="bill-detail-match-heading">
        <h4>Linked transactions ({reconciliation.entries.length})</h4>
      </div>
      {reconciliation.excessCopy && (
        <PrivateValue as="p" className="bill-detail-partial">
          {reconciliation.excessCopy} above the expected amount. Check for a duplicate.
        </PrivateValue>
      )}
      {reconciliation.entries.map((entry, index) => (
        <div className="bill-linked-entry" key={entry.id}>
          <div className="bill-detail-transaction">
            <CavalryIcon name="receipt_long" />
            <div>
              <PrivateValue as="strong">{entry.description || row.name}</PrivateValue>
              <PrivateValue as="small">
                {[transactionDate(entry.date), entry.accountName].filter(Boolean).join(' · ')}
              </PrivateValue>
            </div>
            <strong className="bill-detail-transaction-amount">
              <PrivateValue amount>{entry.appliedCopy}</PrivateValue>
              {entry.amountCopy !== entry.appliedCopy && (
                <small>
                  of <PrivateValue amount>{entry.amountCopy}</PrivateValue>
                </small>
              )}
            </strong>
          </div>
          <div className="bill-detail-review-actions">
            {reconciliation.canUndo && (
              <button
                type="button"
                className="btn btn-quiet"
                aria-label={`Undo match for entry ${index + 1}`}
                onClick={() =>
                  emit(
                    onAction,
                    'undo-recurring-transaction-match',
                    getReconciliationPayload(row, { transaction: entry })
                  )
                }
              >
                Undo match
              </button>
            )}
            <button
              type="button"
              className="btn"
              onClick={() => emit(onAction, 'open-transaction-detail', { transactionId: entry.id })}
            >
              View entry {index + 1}
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}

function TransactionMatch({ row, reconciliation, onAction }) {
  if (reconciliation.entries)
    return <LinkedTransactions row={row} reconciliation={reconciliation} onAction={onAction} />;
  const transaction = reconciliation.transaction;
  if (!transaction) return null;
  const candidate = reconciliation.state === 'candidate';
  const explanation = reconciliation.explanation || reconciliation.detail;
  const source =
    reconciliation.source === 'automatic'
      ? 'Automatic'
      : reconciliation.source === 'manual'
        ? 'Confirmed'
        : 'Linked';
  return (
    <section className="bill-detail-match" data-reconciliation-state={reconciliation.state}>
      <div className="bill-detail-match-heading">
        <h4>{candidate ? reconciliation.title || 'Review match' : 'Matched transaction'}</h4>
        {!candidate ? (
          <span
            className={`bill-detail-match-source ${reconciliation.state === 'matched' ? 'good' : ''}`}
          >
            {reconciliation.state === 'matched' ? <CavalryIcon name="check_circle" /> : null}
            {source}
          </span>
        ) : null}
      </div>
      <div className="bill-detail-transaction">
        <CavalryIcon name="receipt_long" />
        <div>
          <PrivateValue as="strong">{transaction.description || row.name}</PrivateValue>
          <PrivateValue as="small">
            {[transactionDate(transaction.date), transaction.accountName]
              .filter(Boolean)
              .join(' · ')}
          </PrivateValue>
        </div>
        <PrivateValue as="strong" amount className="bill-detail-transaction-amount">
          {transaction.amountCopy}
        </PrivateValue>
      </div>
      {explanation ? (
        <details className="bill-detail-evidence">
          <summary>
            <CavalryIcon name="chevron_right" />
            Why this matched
          </summary>
          <PrivateValue as="p">{explanation}</PrivateValue>
        </details>
      ) : null}
      {candidate ? (
        <div className="bill-detail-review-actions">
          {reconciliation.canReject ? (
            <button
              className="btn btn-quiet"
              type="button"
              onClick={() =>
                emit(
                  onAction,
                  'reject-recurring-transaction-match',
                  getReconciliationPayload(row, reconciliation)
                )
              }
            >
              Not this
            </button>
          ) : null}
          <button
            className="btn"
            type="button"
            onClick={() =>
              emit(onAction, 'open-transaction-detail', { transactionId: transaction.id })
            }
          >
            View transaction
          </button>
          {reconciliation.canConfirm ? (
            <button
              className="btn btn-primary"
              type="button"
              onClick={() =>
                emit(
                  onAction,
                  'confirm-recurring-transaction-match',
                  getReconciliationPayload(row, reconciliation)
                )
              }
            >
              Confirm match
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

export function BillOccurrenceModal({ row, onAction, onEdit, onClose, onPay }) {
  const dismiss = useModalDismiss(() => onClose(true), Boolean(row));
  if (!row) return null;
  const reconciliation = getRowReconciliation(row);
  const linkedTransaction =
    row.transaction ||
    (['matched', 'partial'].includes(reconciliation.state) ? reconciliation.transaction : null);
  const status =
    reconciliation.statusLabel ||
    (row.status === 'Expected charge not recorded' ? 'Not recorded' : row.status);
  const projected = row.sheetId === '';
  const canRecord = typeof onPay === 'function' && canPost(row, reconciliation);
  const charge =
    row.expectedTransactionKind !== 'liability_payment' &&
    (row.kind === 'subscription' || row.autoRenew || row.expectedTransactionKind === 'card_charge');
  const account =
    row.paymentMethod && row.paymentMethod !== 'Not set' ? row.paymentMethod : 'your account';
  const content = (
    <div className="modal-backdrop" data-modal-backdrop="true" onMouseDown={dismiss}>
      <PrivateValue
        as="div"
        aria-label={`${row.name} occurrence details`}
        aria-modal="true"
        ref={manageDialogFocus}
        tabIndex={-1}
        className="modal-card bill-occurrence-modal bills-dialog"
        role="dialog"
      >
        <div className="bill-detail-header">
          <CavalryIcon
            className="bill-detail-recurring-icon"
            name={row.kind === 'subscription' ? 'sync' : 'receipt_long'}
          />
          <div>
            <PrivateValue as="h3">{row.name}</PrivateValue>
          </div>
          <button
            aria-label="Close occurrence details"
            className="btn btn-icon bill-detail-close"
            onClick={() => onClose(true)}
            type="button"
          >
            <CavalryIcon name="close" />
          </button>
        </div>
        <div className="bill-detail-summary">
          <div>
            <span className="bill-detail-label">Expected amount</span>
            <PrivateValue as="strong" amount className="bill-detail-amount">
              {row.amountCopy || row.dueAmountCopy}
            </PrivateValue>
          </div>
          <PrivateValue
            as="span"
            className={`bill-detail-status ${getReconciliationTone(reconciliation, row.tone)}`}
          >
            {reconciliation.state === 'matched' && !reconciliation.excessCopy ? (
              <CavalryIcon name="check_circle" />
            ) : null}
            {status}
          </PrivateValue>
        </div>
        <dl className="bill-detail-facts">
          <div>
            <dt>Expected date</dt>
            <PrivateValue as="dd">{shortDate(row.dueDateCopy || row.dueDate)}</PrivateValue>
          </div>
          <div>
            <dt>Category</dt>
            <PrivateValue as="dd">{row.categoryName || 'Uncategorized'}</PrivateValue>
          </div>
          <div>
            <dt>{row.kind === 'subscription' ? 'Billing cycle' : 'Frequency'}</dt>
            <PrivateValue as="dd">{row.frequency || 'Not set'}</PrivateValue>
          </div>
          <div>
            <dt>Payment method</dt>
            <PrivateValue as="dd">{row.paymentMethod || 'Not set'}</PrivateValue>
          </div>
        </dl>
        {row.fxWarning ? (
          <PrivateValue as="p" className="bill-detail-partial">
            {row.fxWarning}
          </PrivateValue>
        ) : null}
        {reconciliation.state === 'partial' ? (
          <PrivateValue as="p" className="bill-detail-partial">
            {reconciliation.detail} recorded · {row.dueAmountCopy} remains
          </PrivateValue>
        ) : null}
        {['matched', 'partial', 'candidate'].includes(reconciliation.state) ? (
          <TransactionMatch row={row} reconciliation={reconciliation} onAction={onAction} />
        ) : row.futurePayment ? null : projected ? (
          <p className="bill-detail-unmatched">
            <strong>Forecast only</strong>
            Start this month to record a payment. This creates a blank plan and leaves the payment
            unrecorded.
          </p>
        ) : (
          <PrivateValue as="p" className="bill-detail-unmatched">
            <strong>No transaction recorded yet.</strong>
            {charge
              ? `Check ${account} for this charge before recording it.`
              : 'Record the payment once you’ve paid this bill.'}
          </PrivateValue>
        )}
        {row.futurePayment ? (
          <section className="bill-detail-match">
            <PrivateValue as="p" className="bill-detail-partial">
              A linked entry dated {transactionDate(row.futurePayment.date)} will count on that
              date.
            </PrivateValue>
            <button
              className="btn"
              type="button"
              onClick={() =>
                emit(onAction, 'open-transaction-detail', { transactionId: row.futurePayment.id })
              }
            >
              View future entry
            </button>
          </section>
        ) : null}
        {reconciliation.pendingCandidate ? (
          <TransactionMatch
            row={row}
            reconciliation={reconciliation.pendingCandidate}
            onAction={onAction}
          />
        ) : null}
        <div className="bill-detail-footer">
          <button className="btn btn-quiet" onClick={() => onEdit(row)} type="button">
            <CavalryIcon name="edit" />
            Edit recurring rule
          </button>
          {linkedTransaction && !reconciliation.entries ? (
            <button
              className="btn"
              onClick={() =>
                emit(onAction, 'open-transaction-detail', { transactionId: linkedTransaction.id })
              }
              type="button"
            >
              <CavalryIcon name="receipt_long" />
              View transaction
            </button>
          ) : null}
          {projected &&
            !row.futurePayment &&
            ['unmatched', 'partial'].includes(reconciliation.state) &&
            !reconciliation.pendingCandidate && (
              <StartBillingMonth date={row.dueDate} onAction={onAction} />
            )}
          {canRecord ? (
            <button className="btn btn-primary" type="button" onClick={() => onPay(row)}>
              {charge ? 'Record charge' : 'Record payment'}
            </button>
          ) : null}
        </div>
      </PrivateValue>
    </div>
  );
  return renderInBody(content);
}
