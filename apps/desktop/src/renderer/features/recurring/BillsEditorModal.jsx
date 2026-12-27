import { renderInBody } from '../../shared/render-in-body.js';
import { manageDialogFocus } from '../../shared/ModalFocus.jsx';
import { PrivateValue } from '../../shared/PrivateValue.jsx';
import React, { useMemo, useState } from 'react';
import { getRecurringScheduleSummary } from '@cavalry/finance-core';
import { normalizeRecurringDateKey } from '@cavalry/finance-core/application/recurring/recurring-schedule.js';

import { CategorizedSelect } from '../../shared/CategorizedSelect.jsx';
import { CavalrySelect } from '../../shared/CavalrySelect.jsx';
import { CavalryIcon, CavalryIconDisc } from '../../shared/CavalryIcon.jsx';
import { FinancialValueInput, formatFinancialValue } from '../../shared/FinancialValueInput.jsx';
import { useModalDismiss } from '../../shared/use-modal-dismiss.js';
import { CATEGORY_ACTIONS } from '../categories/category-controller.js';

const RECURRING_CATEGORY_TYPES = Object.freeze(['expense', 'debt']);

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function emit(onAction, type, payload = {}) {
  return typeof onAction === 'function' ? onAction({ type, payload }) : undefined;
}

const previewDate = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'UTC'
});

function SchedulePreview({ values, today, options }) {
  const { dueDate, frequency, endDate, isActive } = values;
  const dates = useMemo(() => {
    if (isActive === false || !dueDate) return [];
    // Preview the usual rule only. Per-month exceptions are kept when the editor saves.
    const rule = { anchorDate: dueDate, frequency, endDate };
    const start = today || dueDate;
    let schedule = getRecurringScheduleSummary(rule, start);
    const next = schedule.currentOccurrenceDate === start ? [start] : [];
    while (next.length < 3 && normalizeRecurringDateKey(schedule.nextExpectedDate)) {
      const date = schedule.nextExpectedDate;
      next.push(date);
      if (next.length === 3) break;
      schedule = getRecurringScheduleSummary(rule, date);
    }
    return next;
  }, [today, dueDate, frequency, endDate, isActive]);
  const subscription = values.kind === 'subscription';
  const account = asArray(options.accounts).find((item) => item.value === values.accountId);
  return (
    <aside className="bill-preview-panel" aria-label="Schedule preview">
      <div className="bill-preview-row">
        <CavalryIconDisc className="mini-icon info" name={subscription ? 'sync' : 'receipt_long'} />
        <span>
          <PrivateValue as="strong">
            {values.name || (subscription ? 'Subscription' : 'Bill')}
          </PrivateValue>
          <PrivateValue as="small">{frequency || 'Monthly'}</PrivateValue>
        </span>
      </div>
      <div className="bill-preview-details">
        <PrivateValue as="b" amount className="amount neutral">
          {[formatFinancialValue(values.amount || 0), values.currency || options.currency]
            .filter(Boolean)
            .join(' ')}
        </PrivateValue>
      </div>
      <div className="bill-preview-footer" aria-live="polite">
        {dates.length ? (
          <>
            <strong>{dates.length === 1 ? 'Next date' : 'Next dates'}</strong>
            {dates.map((date) => (
              <time key={date} dateTime={date}>
                <CavalryIcon name="calendar_month" />
                {previewDate.format(new Date(date + 'T00:00:00Z'))}
              </time>
            ))}
          </>
        ) : (
          <span>
            {isActive === false
              ? 'Inactive schedule'
              : dueDate
                ? 'No upcoming dates'
                : 'Choose a date'}
          </span>
        )}
      </div>
      {account ? <PrivateValue as="small">{account.label}</PrivateValue> : null}
    </aside>
  );
}

export function BillsEditorModal({ initialValues, today, options, onAction, onClose }) {
  const dismiss = useModalDismiss(() => onClose(true));
  const [values, setValues] = useState(initialValues);
  const [error, setError] = useState(null);
  const isSubscription = values.kind === 'subscription';
  const update = (key, value) => {
    if (error && (!error.field || error.field === key)) setError(null);
    setValues((current) => ({ ...current, [key]: value }));
  };

  function fieldProps(field) {
    return {
      id: `recurring-${field}`,
      'aria-invalid': error?.field === field || undefined,
      'aria-describedby': error?.field === field ? 'recurring-error' : undefined
    };
  }

  function submit(event) {
    event.preventDefault();
    function showError(field, message) {
      setError({ field, message });
      event.currentTarget.querySelector(`#recurring-${field}`)?.focus();
    }
    if (!String(values.name || '').trim()) {
      showError('name', 'Name is required.');
      return;
    }
    if (!values.categoryId) {
      showError('categoryId', 'Pick an expense or debt category.');
      return;
    }
    if (!values.dueDate) {
      showError('dueDate', 'Choose a valid due date.');
      return;
    }
    const amount = Number(values.amount);
    if (!Number.isFinite(amount) || amount < 0) {
      showError('amount', 'Enter a valid amount.');
      return;
    }
    const result = emit(onAction, 'save-recurring-item', {
      ...values,
      amount,
      autoRenew: values.autoRenew === true,
      isActive: values.isActive !== false
    });
    if (result && result.ok === false) {
      setError({
        message: result.errors?.[0]?.message || 'The recurring item could not be saved.'
      });
      return;
    }
    onClose(false);
  }

  const content = (
    <div className="modal-backdrop" data-modal-backdrop="true" onMouseDown={dismiss}>
      <PrivateValue
        as="div"
        aria-label={`${values.recurringItemId ? 'Edit' : 'Add'} bill or subscription`}
        aria-modal="true"
        ref={manageDialogFocus}
        tabIndex={-1}
        className="modal-card modal-card-wide bill-form-modal bills-dialog"
        role="dialog"
      >
        <div className="bill-form-header">
          <div>
            <PrivateValue as="h3">
              {values.recurringItemId
                ? `Edit ${isSubscription ? 'Subscription' : 'Bill'}`
                : `Add ${isSubscription ? 'Subscription' : 'Bill'}`}
            </PrivateValue>
            <PrivateValue as="p">
              {values.recurringItemId
                ? 'Edit the usual schedule. Changes for specific months stay in place.'
                : isSubscription
                  ? 'Track a recurring service or membership'
                  : 'Create a recurring payment reminder'}
            </PrivateValue>
          </div>
          <button
            aria-label="Close"
            className="btn btn-icon"
            onClick={() => onClose(true)}
            title="Close"
            type="button"
          >
            <CavalryIcon name="close" />
          </button>
        </div>
        <form className="bill-subscription-form" noValidate onSubmit={submit}>
          <div className="bill-kind-toggle" role="radiogroup" aria-label="Recurring item type">
            <label className={!isSubscription ? 'active' : ''}>
              <input
                checked={!isSubscription}
                name="kind"
                onChange={() => update('kind', 'bill')}
                type="radio"
                value="bill"
              />
              <CavalryIcon name="receipt_long" />
              Bill
            </label>
            <label className={isSubscription ? 'active' : ''}>
              <input
                checked={isSubscription}
                name="kind"
                onChange={() => update('kind', 'subscription')}
                type="radio"
                value="subscription"
              />
              <CavalryIcon name="sync" />
              Subscription
            </label>
          </div>
          {error ? (
            <PrivateValue
              as="div"
              className="panel-note status-bad"
              id="recurring-error"
              role="alert"
            >
              {error.message}
            </PrivateValue>
          ) : null}
          <div className="bill-form-body">
            <div className="bill-form-grid">
              <div className="field">
                <PrivateValue as="label" htmlFor="recurring-name">
                  {isSubscription ? 'Service Name *' : 'Name *'}
                </PrivateValue>
                <input
                  {...fieldProps('name')}
                  data-initial-focus
                  required
                  aria-label="Recurring name"
                  name="name"
                  onChange={(event) => update('name', event.currentTarget.value)}
                  type="text"
                  value={values.name || ''}
                />
              </div>
              <div className="field">
                <label htmlFor="recurring-amount">Amount *</label>
                <FinancialValueInput
                  allowNegative={false}
                  {...fieldProps('amount')}
                  aria-label="Recurring amount"
                  min="0"
                  name="amount"
                  onChange={(event) => update('amount', event.currentTarget.value)}
                  value={values.amount || ''}
                />
              </div>
              <div className="field">
                <PrivateValue as="label" htmlFor="recurring-dueDate">
                  {isSubscription ? 'Billing Anchor Date *' : 'Due Date *'}
                </PrivateValue>
                <input
                  {...fieldProps('dueDate')}
                  required
                  aria-label="Recurring due date"
                  name="dueDate"
                  onChange={(event) => update('dueDate', event.currentTarget.value)}
                  type="date"
                  value={values.dueDate || ''}
                />
                {isSubscription ? (
                  <small>Use a past or upcoming charge date to set the billing cycle.</small>
                ) : null}
              </div>
              <div className="field">
                <PrivateValue as="label" htmlFor="recurring-frequency">
                  {isSubscription ? 'Billing Cycle *' : 'Frequency *'}
                </PrivateValue>
                <CavalrySelect
                  id="recurring-frequency"
                  aria-label="Recurring frequency"
                  name="frequency"
                  onChange={(event) => update('frequency', event.currentTarget.value)}
                  options={asArray(options.frequencies).map((frequency) => ({
                    value: frequency,
                    label: frequency
                  }))}
                  showLeadingIcon={false}
                  value={values.frequency || 'Monthly'}
                />
              </div>
              <div className="field">
                <label htmlFor="recurring-categoryId">Category *</label>
                <CategorizedSelect
                  id="recurring-categoryId"
                  aria-label="Recurring category"
                  createCategoryType="expense"
                  createCategoryTypes={RECURRING_CATEGORY_TYPES}
                  name="categoryId"
                  onChange={(event) => update('categoryId', event.currentTarget.value)}
                  onCreateCategory={(payload) => emit(onAction, CATEGORY_ACTIONS.CREATE, payload)}
                  options={options.categories}
                  placeholder="Select category"
                  value={values.categoryId || ''}
                />
              </div>
              <div className="field">
                <label htmlFor="recurring-accountId">Payment Method</label>
                <CavalrySelect
                  id="recurring-accountId"
                  aria-label="Recurring payment account"
                  leadingIcon="account_balance_wallet"
                  name="accountId"
                  onChange={(event) => update('accountId', event.currentTarget.value)}
                  options={[
                    { value: '', label: 'Not set', icon: 'select_all' },
                    ...asArray(options.accounts).map((option) => ({
                      value: option.value,
                      label: option.label,
                      icon: option.icon || 'account_balance_wallet'
                    }))
                  ]}
                  placeholder="Not set"
                  value={values.accountId || ''}
                />
              </div>
              {isSubscription ? (
                <label className="bill-auto-renew-toggle bill-form-full">
                  <input
                    checked={values.autoRenew === true}
                    name="autoRenew"
                    onChange={(event) => update('autoRenew', event.currentTarget.checked)}
                    type="checkbox"
                  />
                  <CavalryIcon name="autorenew" />
                  <span>
                    <strong>Auto-renews</strong>
                    <small>Show this as a recurring subscription renewal.</small>
                  </span>
                </label>
              ) : null}
              <div className="field bill-form-full">
                <label htmlFor="recurring-note">
                  Notes <span className="label-optional">(Optional)</span>
                </label>
                <textarea
                  id="recurring-note"
                  name="note"
                  onChange={(event) => update('note', event.currentTarget.value)}
                  value={values.note || ''}
                />
              </div>
            </div>
            <SchedulePreview values={values} today={today} options={options} />
          </div>
          <div className="bill-form-footer">
            <label className="bill-active-toggle">
              <input
                checked={values.isActive !== false}
                name="isActive"
                onChange={(event) => update('isActive', event.currentTarget.checked)}
                type="checkbox"
              />
              <span>
                <strong>Active</strong>
                <small>Inactive items stay saved and can be restored later.</small>
              </span>
            </label>
            <div className="modal-actions">
              <button className="btn" onClick={() => onClose(true)} type="button">
                Cancel
              </button>
              <PrivateValue as="button" className="btn btn-primary" type="submit">
                Save {isSubscription ? 'Subscription' : 'Bill'}
              </PrivateValue>
            </div>
          </div>
        </form>
      </PrivateValue>
    </div>
  );
  return renderInBody(content);
}
