import React from 'react';

export function StartBillingMonth({ date, onAction, className = 'btn btn-primary' }) {
  if (!onAction || !/^\d{4}-(0[1-9]|1[0-2])-\d{2}$/.test(date)) return null;
  const monthKey = date.slice(0, 7);
  const label = new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: 'long',
    timeZone: 'UTC'
  }).format(new Date(monthKey + '-01T00:00:00Z'));
  return (
    <button
      type="button"
      className={className}
      onClick={() => onAction({ type: 'start-billing-month', payload: { monthKey } })}
    >
      Start {label}
    </button>
  );
}
