import React, { useLayoutEffect, useRef, useState } from 'react';
import { CavalryIcon } from '../../shared/CavalryIcon.jsx';
import { CavalrySelect } from '../../shared/CavalrySelect.jsx';
import { manageDialogFocus } from '../../shared/ModalFocus.jsx';
import { PrivateValue } from '../../shared/PrivateValue.jsx';
import { renderInBody } from '../../shared/render-in-body.js';
import { useModalDismiss } from '../../shared/use-modal-dismiss.js';
import { notesBalanceAccounts } from './notes-parser.js';
import { accountForReview, signedMoney } from './notes-review.js';
import './notes-dialog.css';

function findById(items, id) {
  return id ? items.find((item) => String(item.id) === String(id)) : null;
}

function optionIcon(item, category) {
  if (item?.icon) return item.icon;
  if (category) return 'category';
  if (['bank', 'checking', 'savings'].includes(item?.subtype)) return 'account_balance';
  if (item?.subtype === 'cash') return 'payments';
  if (item?.subtype === 'credit_card') return 'credit_card';
  if (item?.subtype === 'investment') return 'trending_up';
  if (item?.subtype === 'time_deposit') return 'savings';
  return 'account_balance_wallet';
}

function dialogTitle(entry, field) {
  if (field === 'categoryId') return 'Choose category';
  if (field === 'secondaryAccountId') return 'Choose destination';
  if (field === 'primaryAccountId') {
    return entry.template === 'transfer' ? 'Choose source account' : 'Choose asset account';
  }
  const duplicate = entry.issues?.some((item) =>
    ['existing_transaction_review', 'batch_transfer_duplicate_review'].includes(item.code)
  );
  return duplicate ? 'Check possible duplicate' : 'Edit transaction';
}

function NotesChoices({ entry, field, choices, selected, income, onChoose, disabled }) {
  const category = field === 'categoryId';
  const transfer = entry.template === 'transfer';
  const option = (item) => {
    const active = item === selected;
    return (
      <button
        className="notes-dialog-option"
        type="button"
        key={item.id}
        disabled={disabled}
        aria-pressed={active}
        onClick={() => onChoose(String(item.id))}
      >
        <CavalryIcon name={optionIcon(item, category)} />
        <PrivateValue>{item.name}</PrivateValue>
        {active && <CavalryIcon name="check" />}
      </button>
    );
  };
  const amount = Number(entry.amount);
  return (
    <>
      <div className="notes-dialog-context">
        <PrivateValue>{entry.description}</PrivateValue>
        {amount > 0 && Number.isFinite(amount) && (
          <PrivateValue
            amount
            as="strong"
            className={transfer ? '' : income ? 'income' : 'expense'}
          >
            {signedMoney(income ? amount : -amount, entry.currency, transfer)}
          </PrivateValue>
        )}
      </div>
      <div
        className={category ? 'notes-dialog-options' : 'notes-dialog-options notes-dialog-assets'}
      >
        {!choices.length ? (
          <p>
            {category
              ? 'No active categories available.'
              : transfer
                ? 'No other active asset accounts available.'
                : 'No active asset accounts available.'}
          </p>
        ) : category ? (
          ['expense', 'income'].map((type) => {
            const group = choices.filter((item) => item.type.toLowerCase() === type);
            return group.length ? (
              <section key={type}>
                <h3>{type === 'income' ? 'Income' : 'Expenses'}</h3>
                {group.map(option)}
              </section>
            ) : null;
          })
        ) : (
          choices.map(option)
        )}
      </div>
    </>
  );
}

function NotesEditFields({
  entry,
  workbook,
  accounts,
  selected,
  income,
  onChange,
  openPicker,
  disabled
}) {
  const transfer = entry.template === 'transfer';
  const base = String(workbook?.currency || 'PHP').toUpperCase();
  const accountCurrency = String(
    selected.primaryAccountId?.currency || entry.currency
  ).toUpperCase();
  const currencies = new Set(
    [base, entry.currency, ...accounts.map((account) => account.currency), 'PHP', 'USD']
      .map((code) => String(code || '').toUpperCase())
      .filter((code) => /^[A-Z]{3}$/.test(code))
  );
  // The highlighted chooser already asks for a missing value. Keep the more
  // specific warnings, including account conflicts and unsupported transfers.
  const issues = (entry.issues || []).filter(
    (item) =>
      ![
        'payment_missing',
        'payment_unspecified',
        'transfer_destination_missing',
        'category_missing'
      ].includes(item.code)
  );
  const issueId = (index) => `${entry.id}-issue-${index}`;
  function fieldProps(field) {
    const messages = issues
      .map((item, index) => (item.field === field ? issueId(index) : ''))
      .filter(Boolean);
    return {
      id: `${entry.id}-${field}`,
      'aria-invalid': !!messages.length || (Object.hasOwn(selected, field) && !selected[field]),
      'aria-describedby': messages.join(' ') || undefined,
      disabled
    };
  }
  function textField(field, type = 'text') {
    return (
      <input
        {...fieldProps(field)}
        type={type}
        className="notes-dialog-input"
        {...(type === 'number'
          ? { inputMode: 'decimal', min: 0, step: field === 'amount' ? '0.01' : 'any' }
          : {})}
        value={entry[field] ?? ''}
        onChange={(event) => onChange(field, event.target.value)}
      />
    );
  }
  function choiceField(field, label, hint) {
    const item = selected[field];
    const name = item?.name || hint;
    return (
      <div className="notes-dialog-field notes-dialog-wide">
        <span>{label}</span>
        <PrivateValue
          as="button"
          type="button"
          {...fieldProps(field)}
          className={item ? 'notes-dialog-input' : 'notes-dialog-input needs-choice'}
          data-field={field}
          aria-label={`${label} · ${name}`}
          onClick={() => openPicker(field)}
        >
          <CavalryIcon name={optionIcon(item, field === 'categoryId')} />
          <span>{name}</span>
          <CavalryIcon name="chevron_right" />
        </PrivateValue>
      </div>
    );
  }
  return (
    <div className="notes-dialog-body">
      <blockquote>
        <small>
          {entry.sourceLineNumbers?.length === 0 ? 'Original note' : `Line ${entry.lineNumber}`}
        </small>
        <PrivateValue>{entry.sourceText}</PrivateValue>
      </blockquote>
      <div className="notes-dialog-grid">
        <label className="notes-dialog-field notes-dialog-wide">
          Description{textField('description')}
        </label>
        <div className="notes-dialog-field">
          <label htmlFor={`${entry.id}-amount`}>Amount</label>
          <div className="notes-dialog-amount">
            {textField('amount', 'number')}
            <CavalrySelect
              {...fieldProps('currency')}
              aria-label="Currency"
              compact
              showLeadingIcon={false}
              options={[...currencies].map((value) => ({ value, label: value }))}
              value={entry.currency}
              onChange={(event) => onChange('currency', event.target.value)}
            />
          </div>
        </div>
        <label className="notes-dialog-field">Date{textField('date', 'date')}</label>
        {(entry.currency !== base || accountCurrency !== entry.currency) && (
          <label className="notes-dialog-field notes-dialog-wide">
            {entry.currency} to {base} rate{textField('fxRateToBase', 'number')}
          </label>
        )}
        {!transfer && choiceField('categoryId', 'Category', 'Choose category')}
        {choiceField(
          'primaryAccountId',
          transfer ? 'From account' : income ? 'Received in' : 'Paid from',
          'Choose account'
        )}
        {transfer && choiceField('secondaryAccountId', 'To account', 'Choose destination')}
      </div>
      {issues.length > 0 && (
        <ul aria-label={`Line ${entry.lineNumber} issues`}>
          {issues.map((item, index) => (
            <PrivateValue as="li" id={issueId(index)} key={issueId(index)}>
              {item.message}
            </PrivateValue>
          ))}
        </ul>
      )}
    </div>
  );
}

export function NotesDialog({
  entry,
  workbook,
  quickField,
  onPick,
  onCancel,
  onChange,
  onSave,
  onRemove,
  disabled,
  error,
  position
}) {
  const [picker, setPicker] = useState(null);
  const field = quickField || picker;
  const previousField = useRef(null);
  const body = useRef(null);
  const dismiss = useModalDismiss(picker ? () => setPicker(null) : onCancel);

  useLayoutEffect(() => {
    const lastField = previousField.current;
    previousField.current = field;
    const root = body.current;
    if (field) {
      const current = root.querySelector('[aria-pressed="true"]');
      const target =
        current || root.querySelector('button') || root.parentElement.querySelector('button');
      target?.focus({ preventScroll: true });
      current?.scrollIntoView?.({ block: 'center' });
      return;
    }
    const trigger = lastField && root.querySelector(`[data-field="${lastField}"]`);
    const invalid = root.querySelector('[aria-invalid="true"]');
    const target = trigger || invalid || root.querySelector('input');
    target?.focus();
  }, [field, entry.id]);

  useLayoutEffect(() => {
    if (error && !field) body.current.querySelector('[aria-invalid="true"]')?.focus();
  }, [error, field, entry.issues]);

  const transfer = entry.template === 'transfer';
  const categories = (workbook?.categories || []).filter(
    (item) => item?.isActive !== false && ['expense', 'income'].includes(item?.type?.toLowerCase())
  );
  // Existing charges can keep their original account. Only assets are offered for new selections.
  const accounts = notesBalanceAccounts(workbook);
  const selected = {
    categoryId: findById(categories, entry.categoryId),
    primaryAccountId: findById(accounts, accountForReview(entry, 'primaryAccountId')),
    secondaryAccountId: findById(accounts, accountForReview(entry, 'secondaryAccountId'))
  };
  const income = selected.categoryId
    ? selected.categoryId.type.toLowerCase() === 'income'
    : entry.template === 'income_received';
  const other =
    field === 'primaryAccountId' ? selected.secondaryAccountId : selected.primaryAccountId;
  const choices =
    field === 'categoryId'
      ? categories
      : accounts.filter(
          (item) => item.group.toLowerCase() === 'asset' && (!transfer || item !== other)
        );
  function choose(id) {
    if (quickField) onPick(quickField, id);
    else {
      onChange(field, id);
      setPicker(null);
    }
  }

  return renderInBody(
    <div className="notes-overlay" data-react-modal="notes" onMouseDown={dismiss}>
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="notes-dialog-title"
        className="notes-dialog"
        id={`notes-editor-${entry.id}`}
        ref={manageDialogFocus}
        onKeyDown={(event) => {
          if (event.defaultPrevented || event.nativeEvent.isComposing) return;
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            event.stopPropagation();
            if (!disabled && !field) onSave();
          }
        }}
      >
        <header>
          {picker && (
            <button type="button" aria-label="Back to transaction" onClick={() => setPicker(null)}>
              <CavalryIcon name="arrow_back" />
            </button>
          )}
          <h2 id="notes-dialog-title">{dialogTitle(entry, field)}</h2>
          <button type="button" aria-label="Close" aria-keyshortcuts="Escape" onClick={onCancel}>
            <CavalryIcon name="close" />
          </button>
        </header>
        <div className="notes-dialog-content" ref={body}>
          {field ? (
            <NotesChoices
              entry={entry}
              field={field}
              choices={choices}
              selected={selected[field]}
              income={income}
              onChoose={choose}
              disabled={disabled}
            />
          ) : (
            <NotesEditFields
              entry={entry}
              workbook={workbook}
              accounts={accounts}
              selected={selected}
              income={income}
              onChange={onChange}
              openPicker={setPicker}
              disabled={disabled}
            />
          )}
          {error && (
            <PrivateValue as="p" className="notes-dialog-error" role="alert">
              {error}
            </PrivateValue>
          )}
        </div>
        {!field && (
          <footer>
            {!entry.transactionId && (
              <button
                className="notes-dialog-remove"
                aria-label={`Remove draft ${position}`}
                type="button"
                disabled={disabled}
                onClick={onRemove}
              >
                <CavalryIcon name="delete" /> Remove
              </button>
            )}
            <button type="button" aria-keyshortcuts="Escape" onClick={onCancel}>
              Cancel
            </button>
            <button
              type="button"
              aria-keyshortcuts="Meta+Enter Control+Enter"
              className="notes-dialog-confirm"
              disabled={disabled}
              onClick={onSave}
            >
              {entry.transactionId ? 'Save changes' : 'Confirm details'}
            </button>
          </footer>
        )}
      </section>
    </div>
  );
}
