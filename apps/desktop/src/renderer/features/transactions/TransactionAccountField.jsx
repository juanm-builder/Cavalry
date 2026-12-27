import React from 'react';
import { useActionBindings } from '../../shared/action-binding.jsx';
import { CavalrySelect } from '../../shared/CavalrySelect.jsx';
import { PrivateValue } from '../../shared/PrivateValue.jsx';

// Keep a single source for the balance in both editors. The menu has space
// for the account type, while the closed field only needs the current balance.
export function accountSelectOptions(options, disabledOptionId = '', fallbackIcon) {
  return (Array.isArray(options) ? options : []).map((option) => {
    const balance =
      option.balanceLabel && option.contextKind === 'credit_card'
        ? `${option.balanceLabel} owed`
        : option.balanceLabel;
    const detail = option.hasCurrencyIntegrityIssue ? 'Repair currency first' : balance;
    return {
      value: option.value,
      label: option.name || option.label,
      icon: option.icon || fallbackIcon || 'account_balance_wallet',
      group: option.groupLabel || '',
      meta: [option.contextLabel || option.institution, detail].filter(Boolean).join(' · '),
      triggerMeta: detail || '',
      disabled: option.disabled || option.value === disabledOptionId
    };
  });
}

export function TransactionAccountField({
  field,
  id,
  label,
  value,
  options,
  disabledOptionId = '',
  fallbackIcon = 'account_balance_wallet',
  editing = false,
  placeholder = 'Choose account'
}) {
  const actions = useActionBindings();
  const variant = editing
    ? 'transaction-edit-field transaction-edit-account-field'
    : 'transaction-account-field';
  return (
    <div className={`field ${variant}`}>
      <PrivateValue as="label" htmlFor={id}>
        {label}
      </PrivateValue>
      <CavalrySelect
        aria-label={label}
        className="transaction-account-select"
        data-initial-focus={(!editing && field === 'primaryAccountId') || undefined}
        id={id}
        leadingIcon={fallbackIcon}
        options={accountSelectOptions(options, disabledOptionId, fallbackIcon)}
        placeholder={placeholder}
        value={value || ''}
        {...actions.change('transaction-composer-change', { field })}
      />
    </div>
  );
}
