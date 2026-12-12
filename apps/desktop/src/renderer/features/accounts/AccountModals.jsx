import { renderInBody } from '../../shared/render-in-body.js';
import { PrivateValue } from '../../shared/PrivateValue.jsx';
import React, { useEffect, useMemo, useState } from 'react';
import { getStatementCheck } from '@cavalry/finance-core';
import { FinancialValueInput } from '../../shared/FinancialValueInput.jsx';

import { manageDialogFocus } from '../../shared/ModalFocus.jsx';
import { CavalryIcon } from '../../shared/CavalryIcon.jsx';

function Icon({ name, className = '' }) {
  return <CavalryIcon className={className} name={name} />;
}

function ModalFrame({ title, error, children, onCancel, className = '' }) {
  useEffect(() => {
    const closeOnEscape = (event) => {
      if (event.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [onCancel]);

  return renderInBody(
    <div
      className="modal-backdrop"
      onMouseDown={(event) => event.target === event.currentTarget && onCancel()}
    >
      <PrivateValue
        as="section"
        aria-labelledby="account-modal-title"
        aria-modal="true"
        ref={manageDialogFocus}
        className={`modal-card account-create-modal ${className}`}
        role="dialog"
      >
        <div className="page-header">
          <PrivateValue as="h2" id="account-modal-title">
            {title}
          </PrivateValue>
          <button aria-label="Close" className="btn btn-icon" onClick={onCancel} type="button">
            <Icon name="close" />
          </button>
        </div>
        {error ? (
          <PrivateValue as="div" className="panel-note status-bad" role="alert">
            {error}
          </PrivateValue>
        ) : null}
        {children}
      </PrivateValue>
    </div>
  );
}
export { AccountCreateWizard } from './AccountCreateWizard.jsx';

function formatCurrency(value, currency) {
  const code = String(currency || 'PHP').toUpperCase();
  try {
    return new Intl.NumberFormat('en-PH', {
      style: 'currency',
      currency: code,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(Number(value) || 0);
  } catch (_error) {
    return `${code} ${(Number(value) || 0).toFixed(2)}`;
  }
}

export function AccountStatementModal({
  account,
  workbook,
  defaultDate,
  error,
  onCancel,
  onSubmit
}) {
  const [date, setDate] = useState(defaultDate);
  const [balance, setBalance] = useState('');
  const hasBalance = balance !== '' && balance !== '-';
  const check = useMemo(
    () => getStatementCheck(workbook, account.id, date, hasBalance ? balance : 0),
    [workbook, account.id, date, hasBalance, balance]
  );
  const canSave = check.ok && check.matches && hasBalance;
  return (
    <ModalFrame title="Check statement" onCancel={onCancel} error={error}>
      <form
        className="stack-list"
        onSubmit={(event) => {
          event.preventDefault();
          if (canSave) onSubmit({ accountId: account.id, date, balance });
        }}
      >
        <PrivateValue as="strong">{account.name}</PrivateValue>
        <div className="field">
          <label htmlFor="statement-closing-date">Closing date</label>
          <input
            id="statement-closing-date"
            type="date"
            value={date}
            onChange={(event) => setDate(event.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="statement-closing-balance">
            Statement closing balance ({account.currency || workbook.currency})
          </label>
          <FinancialValueInput
            id="statement-closing-balance"
            value={balance}
            onChange={(event) => setBalance(event.currentTarget.value)}
          />
          {account.group === 'liability' ? (
            <small>Enter the amount owed as positive and a credit balance as negative.</small>
          ) : null}
        </div>
        {check.ok ? (
          <div className="account-detail-grid" aria-live="polite">
            <span>Ledger balance on closing date</span>
            <PrivateValue as="b">
              {formatCurrency(check.ledgerBalance, check.currency)}
            </PrivateValue>
            {hasBalance ? (
              <>
                <span>Difference</span>
                <PrivateValue as="b" className={check.matches ? 'good' : 'status-warn'}>
                  {formatCurrency(Math.abs(check.difference), check.currency)}
                </PrivateValue>
              </>
            ) : null}
          </div>
        ) : (
          <PrivateValue as="p" className="panel-note status-warn" role="status">
            {check.message}
          </PrivateValue>
        )}
        <div className="modal-actions">
          <button className="btn" type="button" onClick={onCancel}>
            Cancel
          </button>
          <button className="btn btn-primary" type="submit" disabled={!canSave}>
            Save matched statement
          </button>
        </div>
      </form>
    </ModalFrame>
  );
}

export function AccountCurrencyRepairModal({ account, preview, error, onCancel, onConfirm }) {
  const blockers = Array.isArray(preview?.blockers) ? preview.blockers : [];
  const canConfirm = preview?.ok === true && preview?.requiresConfirmation === true;
  const postingCurrencies = Array.isArray(preview?.postingCurrencies)
    ? preview.postingCurrencies.join(', ')
    : '';
  return (
    <ModalFrame
      className="account-currency-repair-modal"
      error={error}
      onCancel={onCancel}
      title="Review Currency Repair"
    >
      <div className="stack-list">
        <PrivateValue as="div" className="panel-note status-warn" role="alert">
          <strong>This corrects a setup mistake; it does not convert money.</strong>
          <br />
          Cavalry will keep every transaction’s existing {preview?.baseCurrency ||
            'base-currency'}{' '}
          book value and will not apply an exchange rate.
        </PrivateValue>
        <div className="account-detail-grid">
          <span>Account</span>
          <PrivateValue as="b">{account?.name || preview?.accountName || 'Account'}</PrivateValue>
          <span>Current setting</span>
          <PrivateValue as="b">{preview?.configuredCurrency || '—'}</PrivateValue>
          <span>Ledger postings</span>
          <PrivateValue as="b">{postingCurrencies || 'No recorded currency'}</PrivateValue>
          <span>Correct setting</span>
          <PrivateValue as="b">{preview?.targetCurrency || '—'}</PrivateValue>
          <span>Transactions affected</span>
          <PrivateValue as="b">{preview?.affectedTransactionCount ?? 0}</PrivateValue>
          <span>Book value before</span>
          <PrivateValue as="b">
            {formatCurrency(preview?.before?.historicalBaseBalance, preview?.baseCurrency)}
          </PrivateValue>
          <span>Book value after</span>
          <PrivateValue as="b">
            {formatCurrency(preview?.after?.historicalBaseBalance, preview?.baseCurrency)}
          </PrivateValue>
        </div>
        {blockers.length ? (
          <div className="panel-note status-bad" role="alert">
            <strong>Automatic repair is not safe for this account.</strong>
            <ul>
              {blockers.map((blocker, index) => (
                <PrivateValue as="li" key={`${blocker?.code || 'blocker'}-${index}`}>
                  {blocker?.message || String(blocker)}
                </PrivateValue>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="modal-actions">
          <PrivateValue as="button" className="btn" onClick={onCancel} type="button">
            {canConfirm ? 'Cancel' : 'Close'}
          </PrivateValue>
          {canConfirm ? (
            <PrivateValue as="button" className="btn btn-primary" onClick={onConfirm} type="button">
              Correct Account to {preview.targetCurrency}
            </PrivateValue>
          ) : null}
        </div>
      </div>
    </ModalFrame>
  );
}

export function AccountConfirmationModal({ mode, account, error, onCancel, onConfirm }) {
  const content = {
    archive: {
      title: 'Archive Account',
      button: 'Archive Account',
      copy: 'The account will stay in workbook history but will no longer appear in normal entry choices.'
    },
    restore: {
      title: 'Restore Account',
      button: 'Restore Account',
      copy: 'The account will become available for new transactions again.'
    },
    retire: {
      title: 'Retire Liability Account',
      button: 'Retire Account',
      copy: 'The liability will remain in historical reports and be hidden from new entries.'
    },
    delete: {
      title: 'Delete Account',
      button: 'Delete Account',
      copy: account?.hasReferences
        ? 'This account is referenced, so Cavalry will archive it instead of deleting history.'
        : 'Unused accounts can be permanently deleted. Opening-balance-only setup entries are removed with them.'
    }
  }[mode];
  return (
    <ModalFrame error={error} onCancel={onCancel} title={content.title}>
      <div className="stack-list">
        <PrivateValue as="p" className="panel-note">
          <PrivateValue as="strong">{account?.name}</PrivateValue>
          <br />
          {content.copy}
        </PrivateValue>
        <div className="modal-actions">
          <button className="btn" onClick={onCancel} type="button">
            Cancel
          </button>
          <PrivateValue
            as="button"
            className={mode === 'delete' ? 'btn btn-danger' : 'btn btn-primary'}
            onClick={onConfirm}
            type="button"
          >
            {content.button}
          </PrivateValue>
        </div>
      </div>
    </ModalFrame>
  );
}
