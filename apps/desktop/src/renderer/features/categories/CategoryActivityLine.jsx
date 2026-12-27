import React from 'react';
import { PrivateValue } from '../../shared/PrivateValue.jsx';
import { formatMoney, formatPercent } from './category-route-utils.js';

export function CategoryActivityLine({ model }) {
  const { totals, periodLabel, currency, unverifiedCount } = model;
  if (!totals) return null;
  const fields = [
    ['Spending', -totals.expense],
    ['Income', totals.income],
    ['Debt paid', totals.debt],
    ['Saved', totals.savings]
  ];
  return (
    <PrivateValue as="div" className="category-activity-line">
      <span>{periodLabel}</span>
      {fields.map(([label, amount], index) =>
        index < 2 || amount ? (
          <span key={label}>
            {label}
            <b className={amount > 0 ? 'incoming' : amount < 0 ? 'outgoing' : ''}>
              {amount < 0 ? '−' : amount > 0 ? '+' : ''}
              {formatMoney(Math.abs(amount), currency)}
            </b>
          </span>
        ) : null
      )}
      {unverifiedCount > 0 && <span role="status">{unverifiedCount} without an exchange rate</span>}
    </PrivateValue>
  );
}

export function CategoryShare({ row }) {
  return (
    <PrivateValue as="span" className="category-card-share">
      {row.spent === 0
        ? 'No net activity'
        : [
            row.activityLabel || 'Activity',
            formatPercent(row.percent) + ' of ' + (row.shareLabel || 'activity')
          ].join(' · ')}
    </PrivateValue>
  );
}
