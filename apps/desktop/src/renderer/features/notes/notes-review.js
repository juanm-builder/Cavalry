import { resolveNotesEntry, validateNotesEntry } from './notes-parser.js';
import {
  withNotesBatchDuplicateReview,
  withNotesDuplicateReview
} from './notes-duplicate-review.js';

export function sourceLines(entry) {
  return entry.sourceLineNumbers || [entry.lineNumber];
}

// Older drafts can still contain a guessed bank alongside a request for confirmation.
export function accountForReview(entry, field) {
  if (
    !entry.transactionId &&
    entry.issues?.some(
      (item) =>
        item.field === field &&
        [
          'payment_unspecified',
          'payment_ambiguous',
          'payment_unavailable',
          'transfer_account_ambiguous',
          'ai_payment_ungrounded',
          'ai_payment_mismatch',
          'ai_payment_unresolved'
        ].includes(item.code)
    )
  )
    return '';
  return entry[field];
}

export function editNotesField(entry, field, value) {
  return {
    ...entry,
    [field]: value,
    ...(field === 'description' ? { autoTransferDescription: false } : {}),
    issues: (entry.issues || []).filter((issue) => issue.field !== field)
  };
}

// Picking an account confirms only that field. Re-run structural and duplicate
// checks on the new combination without silently accepting other uncertainties.
export function applyAccountChoice(workbook, entries, selected, field, accountId) {
  const previous = validateNotesEntry(workbook, selected);
  const edited = editNotesField(selected, field, accountId);
  const resolved = resolveNotesEntry(
    workbook,
    {
      ...edited,
      manuallyReviewed: false,
      accountReviewed: true,
      issues: edited.issues.filter(
        (issue) =>
          !previous.some((check) => check.field === issue.field && check.code === issue.code)
      )
    },
    { keepInferenceIssues: true }
  );
  const next = withNotesDuplicateReview(workbook, resolved);
  return withNotesBatchDuplicateReview(
    entries.map((entry) => (entry.id === selected.id ? next : entry))
  );
}

export function readyTotals(entries) {
  const totals = new Map();
  for (const entry of entries) {
    if (entry.template === 'transfer') continue;
    const cents = Math.round(entry.amount * 100) * (entry.template === 'income_received' ? 1 : -1);
    totals.set(entry.currency, (totals.get(entry.currency) || 0) + cents);
  }
  return totals;
}

export function signedMoney(value, currency, transfer = false) {
  const absolute = Math.abs(value);
  const sign = transfer || !value ? '' : value > 0 ? '+' : '−';
  try {
    return (
      sign +
      new Intl.NumberFormat('en-PH', {
        style: 'currency',
        currency,
        minimumFractionDigits: absolute % 1 ? 2 : 0,
        maximumFractionDigits: 2
      }).format(absolute)
    );
  } catch {
    return sign + currency + ' ' + absolute.toLocaleString('en-PH');
  }
}
