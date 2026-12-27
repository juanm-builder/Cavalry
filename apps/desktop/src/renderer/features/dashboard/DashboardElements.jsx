import React, { createContext, useContext, useId } from 'react';
import { useAmountVisibility } from '../../app/AmountVisibilityProvider.jsx';
import { PrivateValue } from '../../shared/PrivateValue.jsx';
import { formatCurrencyAmount } from '../../shared/currency-format.js';
import { manageDialogFocus } from '../../shared/ModalFocus.jsx';
import { renderInBody } from '../../shared/render-in-body.js';
import { useModalDismiss } from '../../shared/use-modal-dismiss.js';
import { isDebt } from './dashboard-activity.js';

const marks = {
  close: 'M5 5L19 19M5 19L19 5',
  open: 'M6 18 18 6M7 6h11v11',
  back: 'M20 12H4m7-7-7 7 7 7',
  'chevron-up': 'M5 15l7-7 7 7',
  'chevron-down': 'M5 9l7 7 7-7',
  'chevron-right': 'M9 5l7 7-7 7',
  'chevron-left': 'M15 5l-7 7 7 7',
  check: 'M4 13l5 5L20 6',
  'calendar-days':
    'M5 4.5h14Q21 4.5 21 7v12q0 2-2 2H5q-2 0-2-2V7q0-2.5 2-2.5ZM7.5 2v5M16.5 2v5M3 9.5h18M8 13h.2m3.8 0h.2m3.8 0h.2M8 17h.2m3.8 0h.2m3.8 0h.2',
  'sliders-horizontal':
    'M2 6h5m4 0h11M2 12h11m4 0h5M2 18h5m4 0h11M7 4v4h4V4ZM13 10v4h4v-4ZM7 16v4h4v-4Z',
  info: 'M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20ZM12 7.5v.3M11 11.5h1v5h1.5',
  landmark: 'M2 8l10-6 10 6H2ZM5 11v7m4.7-7v7m4.6-7v7m4.7-7v7M2 21h20',
  'chart-no-axes-combined': 'M3 20v-3m6 3v-8m6 8v-5m6 5V9M2 13l7-7 5 4 8-8m-5 0h5v5',
  'piggy-bank':
    'M5 8q3-4 9-3l5-2v4l2 3h1.5v5H20l-3 3v3h-3l-.6-2H9l-1 2H5v-4Q1 13 5 8ZM3 11H2a1.5 1.5 0 0 1 0-3M16 10h.1M9 8h3',
  banknote: 'M2 5h20v14H2ZM12 9a3 3 0 1 0 0 6 3 3 0 1 0 0-6M6 12h.2m11.6 0h.2',
  layers: 'M2 7l10-5 10 5-10 5ZM2 12l10 5 10-5M2 17l10 5 10-5',
  'credit-card': 'M4 4h16q2 0 2 2v12q0 2-2 2H4q-2 0-2-2V6q0-2 2-2ZM2 9h20M6 15h4'
};

export function Icon({ name }) {
  return (
    <span className="ic" aria-hidden="true">
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d={marks[name]} />
      </svg>
    </span>
  );
}

export const MoneyFormat = createContext({ currency: 'PHP', centavos: true });
export function dashboardCurrency(value, currency, centavos) {
  const amount = Math.abs(value);
  try {
    const formatted = formatCurrencyAmount(amount, currency);
    return centavos
      ? formatted
      : formatCurrencyAmount(Math.round(amount), currency).replace(/\.00$/, '');
  } catch {
    return amount.toFixed(centavos ? 2 : 0) + ' ' + currency;
  }
}
export function Money({ value, currency, signed = true, neutral = false }) {
  const { amountsHidden } = useAmountVisibility();
  const options = useContext(MoneyFormat);
  const tone = amountsHidden || !value || neutral ? '' : value < 0 ? 'negative' : 'positive';
  const sign = signed && value && !neutral ? (value < 0 ? '−' : '+') : '';
  return (
    <PrivateValue className={'money ' + tone} amount>
      {sign + dashboardCurrency(value, currency || options.currency, options.centavos)}
    </PrivateValue>
  );
}

export function Balance({ account, value, base = false }) {
  return (
    <Money
      value={isDebt(account) ? -value : value}
      signed={value < 0}
      currency={base ? undefined : account.currency}
    />
  );
}

export function DashboardDialog({
  title,
  caption,
  summary,
  variant = '',
  onClose,
  onBack,
  children,
  onKeyDown
}) {
  const id = useId();
  const dismiss = useModalDismiss(onClose);
  return renderInBody(
    <div className="dashboard-overlay" onMouseDown={dismiss}>
      <section
        ref={manageDialogFocus}
        className={'cv-box ' + variant}
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        onKeyDown={onKeyDown}
      >
        <div className="cv-box-title">
          {onBack && (
            <button
              type="button"
              className="smallnav"
              onClick={onBack}
              aria-label="Back"
              data-initial-focus
            >
              <Icon name="back" />
            </button>
          )}
          <div className="modal-name">
            <div className="cv-caption">{caption}</div>
            <PrivateValue as="h2" id={id}>
              {title}
            </PrivateValue>
          </div>
          {summary}
          <button
            type="button"
            className="cv-x"
            onClick={onClose}
            aria-label="Close"
            data-initial-focus
          >
            <Icon name="close" />
          </button>
        </div>
        <div className="cv-box-inner">{children}</div>
      </section>
    </div>
  );
}
