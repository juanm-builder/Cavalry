import React from 'react';
import { PrivateValue } from '../../shared/PrivateValue.jsx';
import { CavalryIcon } from '../../shared/CavalryIcon.jsx';
import { accountForReview, signedMoney } from './notes-review.js';

function categoryBadge(entry) {
  if (entry.template === 'transfer') return ['transfer', 'swap_horiz'];
  if (entry.template === 'income_received') return ['income', 'payments'];
  const descriptor = `${entry.categoryName} ${entry.description}`.toLowerCase();
  if (/transport|commute|fare|taxi|grab/.test(descriptor)) return ['transport', 'directions_car'];
  if (/coffee|cafe/.test(descriptor)) return ['food', 'local_cafe'];
  if (/grocery|groceries|market/.test(descriptor)) return ['food', 'shopping_cart'];
  if (/food|meal|dining|restaurant/.test(descriptor)) return ['food', 'restaurant'];
  if (/utility|electric|water|internet/.test(descriptor)) return ['bills', 'bolt'];
  if (/subscription|membership/.test(descriptor)) return ['bills', 'autorenew'];
  if (/health|medical|doctor|medicine/.test(descriptor)) return ['other', 'medical_services'];
  if (/shopping|clothes/.test(descriptor)) return ['other', 'shopping_bag'];
  return ['other', 'receipt_long'];
}

export function ReviewEntry({
  entry,
  position,
  workbook,
  isEditing,
  disabled,
  onEdit,
  onAccount,
  linked,
  onLink
}) {
  const transfer = entry.template === 'transfer';
  const income = entry.template === 'income_received';
  const saved = Boolean(entry.transactionId);
  const hasAmount = Number.isFinite(Number(entry.amount)) && Number(entry.amount) > 0;
  const amount = signedMoney(income ? entry.amount : -entry.amount, entry.currency, transfer);
  const direction = transfer ? 'Transfer' : income ? 'Income' : 'Expense';
  const [hue, icon] = categoryBadge(entry);
  const issue = entry.issues.find(
    (item) =>
      !['primaryAccountId', 'secondaryAccountId'].includes(item.field) ||
      item.code === 'transfer_currency_unsupported'
  );
  function account(field, prompt) {
    const id = accountForReview(entry, field);
    const name = workbook.accounts?.find(
      (item) =>
        String(item.id) === String(id) && (saved || (item.isActive !== false && !item.isSystem))
    )?.name;
    if (saved) return <PrivateValue>{name || prompt}</PrivateValue>;
    const check =
      !name ||
      entry.issues.some(
        (item) => item.field === field && item.code !== 'transfer_currency_unsupported'
      );
    return (
      <PrivateValue
        as="button"
        type="button"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-label={
          check
            ? `${prompt} for ${entry.description}`
            : `Change ${field === 'secondaryAccountId' ? 'destination' : 'account'} for ${entry.description}, ${name}`
        }
        className={`notes-payment-pill${check ? ' needs-review' : ''}`}
        onClick={() => onAccount(entry, field)}
      >
        {check ? prompt : name}
        <CavalryIcon name={check ? 'chevron_right' : 'expand_more'} />
      </PrivateValue>
    );
  }
  return (
    <article
      className={`notes-review-entry${entry.issues.length ? ' needs-review' : ''}${linked ? ' is-linked' : ''}${saved ? ' is-added' : ''}${amount.length > 12 ? ' is-wide' : ''}`}
      onMouseEnter={() => onLink(entry)}
      onMouseLeave={() => onLink(null)}
      onFocus={() => onLink(entry)}
      onBlur={() => onLink(null)}
    >
      <span className="notes-category-icon" data-hue={hue}>
        <CavalryIcon name={entry.categoryIcon || icon} />
      </span>
      <div className="notes-entry-copy">
        <PrivateValue
          as="button"
          type="button"
          className="notes-edit-button"
          id={`notes-edit-${entry.id}`}
          aria-haspopup="dialog"
          aria-expanded={isEditing}
          aria-label={`Edit transaction ${position}: ${entry.description}`}
          onClick={() => onEdit(entry)}
          disabled={disabled}
        >
          {transfer && entry.autoTransferDescription ? 'Transfer' : entry.description}
        </PrivateValue>
        <div className="notes-entry-meta">
          {!transfer && (
            <>
              <PrivateValue>{entry.categoryName}</PrivateValue>
              <span aria-hidden="true">·</span>
            </>
          )}
          {account('primaryAccountId', transfer ? 'Choose source' : 'Choose account')}
          {transfer && (
            <>
              <span aria-hidden="true">→</span>
              {account('secondaryAccountId', 'Choose destination')}
            </>
          )}
          {saved && <span className="notes-ready">· Added</span>}
        </div>
        {issue && (
          <PrivateValue as="small" className="notes-check">
            {issue.message}
          </PrivateValue>
        )}
      </div>
      <PrivateValue
        as="strong"
        amount={hasAmount}
        aria-label={hasAmount ? `${direction} ${amount.replace(/^[+−]/, '')}` : 'Check amount'}
        className={`notes-entry-amount ${!hasAmount ? 'notes-check' : transfer ? '' : income ? 'notes-ready' : 'notes-expense'}`}
      >
        {hasAmount ? amount : 'Check amount'}
      </PrivateValue>
      <CavalryIcon className="notes-row-icon" name={saved ? 'check_circle' : 'edit'} />
    </article>
  );
}
