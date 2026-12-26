import { parseNotesLine, resolveNotesEntry } from './notes-parser.js';
import {
  withNotesBatchDuplicateReview,
  withNotesDuplicateReview
} from './notes-duplicate-review.js';

const asArray = (value) => (Array.isArray(value) ? value : []);
const asString = (value) => String(value == null ? '' : value);
export const draftKey = (id) => `cavalry.notes.draft.${id || 'workbook'}`;
export const NOTES_BEFORE_CHANGE = 'cavalry:notes-before-change';
export const NOTES_DRAFT_CHANGED = 'cavalry:notes-draft-changed';

// A chat post and its undo change only the ledger. The stable ID lets Notes
// project the posted row (or the original draft) even after closing the app.
export function noteTransactionId(entry) {
  return /^[A-Za-z0-9_.:-]{1,180}$/.test(entry.id) ? `txn_notes_${entry.id}` : '';
}

// Old versions labelled every bank "Debit card", even when a lone bank was
// selected without a warning. Check that legacy label only on storage reads,
// before reconciliation replaces it with the account's current name.
function restorePaymentChoices(workbook, draft) {
  let editingEntry = draft.editingEntry;
  const entries = asArray(draft.entries).map((entry) => {
    if (
      entry?.paymentLabel !== 'Debit card' ||
      !entry.id ||
      !entry.primaryAccountId ||
      entry.transactionId ||
      entry.manuallyReviewed ||
      entry.accountReviewed ||
      entry.template === 'transfer' ||
      !/\b(?:debit|card|debitcard|carddebit)\b/i.test(entry.sourceText)
    )
      return entry;

    // Chat edits used the same reviewed flag as parser suggestions. Preserve
    // rows already present in the recovery history and any linked ledger post.
    if (
      asArray(draft.chatRecovery).some((record) =>
        asArray(record?.before?.entries).some((prior) => prior?.id === entry.id)
      ) ||
      asArray(workbook.transactions).some((txn) => txn?.id === noteTransactionId(entry))
    )
      return entry;

    const bank = asArray(workbook.accounts).find((item) => item?.id === entry.primaryAccountId);
    if (bank?.group !== 'asset' || bank.name === 'Debit card') return entry;
    const parsed = parseNotesLine(entry.sourceText, workbook, { today: entry.date });
    if (!parsed.issues.some((item) => item.code === 'payment_unspecified')) return entry;

    const clearGuess = (row) => ({
      ...row,
      primaryAccountId: '',
      paymentLabel: parsed.paymentLabel,
      issues: [
        ...asArray(row.issues).filter((item) => item.field !== 'primaryAccountId'),
        ...parsed.issues.filter((item) => item.field === 'primaryAccountId')
      ]
    });
    if (
      editingEntry?.id === entry.id &&
      editingEntry.primaryAccountId === entry.primaryAccountId &&
      !editingEntry.transactionId &&
      !editingEntry.manuallyReviewed &&
      !editingEntry.accountReviewed
    )
      editingEntry = clearGuess(editingEntry);
    return clearGuess(entry);
  });
  return { entries, editingEntry };
}

export function readNotesDraft(workbook) {
  try {
    const saved = window.localStorage.getItem(draftKey(workbook.id));
    const draft = saved
      ? JSON.parse(saved)
      : {
          text: window.localStorage.getItem(`cavalry.notes.${workbook.id || 'workbook'}`) || '',
          entries: JSON.parse(
            window.localStorage.getItem(`cavalry.notes.entries.${workbook.id || 'workbook'}`) ||
              '[]'
          )
        };
    return reconcileNotesDraft(workbook, {
      text: asString(draft.text),
      reviewedText: asString(draft.reviewedText),
      ...restorePaymentChoices(workbook, draft)
    });
  } catch {
    return { text: '', entries: [], editingEntry: null, reviewedText: '', loadFailed: true };
  }
}

export function writeNotesDraft(workbookId, draft) {
  try {
    const key = draftKey(workbookId);
    const previous = window.localStorage.getItem(key);
    let chatRecovery;
    if (previous) {
      try {
        chatRecovery = JSON.parse(previous)?.chatRecovery;
      } catch {
        // A user can replace an unreadable draft by typing a new one.
      }
    }
    window.localStorage.setItem(key, JSON.stringify({ ...draft, chatRecovery }));
    return true;
  } catch {
    return false;
  }
}

// Repeated lines within a note remain separate; preparing the same source twice does not.
export function sourceKeys(entries) {
  const occurrences = new Map();
  return entries.map((entry) => {
    const source = JSON.stringify([
      asString(entry.date || entry.sourceContext?.date),
      asString(entry.sourceText).normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
    ]);
    const occurrence = (occurrences.get(source) || 0) + 1;
    occurrences.set(source, occurrence);
    return { ...entry, sourceKey: `${source}:${occurrence}` };
  });
}

export function prepareNotesDraftEntries(workbook, entries, parsed, batchId) {
  const keyed = sourceKeys(parsed);
  const sources = new Map(keyed.map((entry) => [entry.sourceKey, entry]));
  // A saved row can move, or its original line may be gone after the note is edited.
  const added = entries
    .filter((entry) => entry.transactionId)
    .map((entry) => {
      const source = sources.get(entry.sourceKey);
      return {
        ...entry,
        lineNumber: source?.lineNumber || entry.lineNumber,
        sourceLineNumbers: source?.sourceLineNumbers || []
      };
    });
  const savedSources = new Set(added.map((entry) => entry.sourceKey).filter(Boolean));
  const candidates = keyed.filter((entry) => !savedSources.has(entry.sourceKey));
  const prepared = withNotesBatchDuplicateReview(
    candidates.map((entry, index) => ({
      ...withNotesDuplicateReview(
        workbook,
        resolveNotesEntry(workbook, entry, { keepInferenceIssues: true })
      ),
      id: `${batchId}-${index + 1}`,
      transactionId: ''
    }))
  );
  return { added, savedSources, prepared };
}

export function transactionFingerprint(transaction) {
  if (!transaction) return '';
  return JSON.stringify(transaction);
}

function transactionPrimaryAccountId(workbook, transaction) {
  const accountsById = new Map(
    asArray(workbook && workbook.accounts).map((account) => [asString(account?.id), account])
  );
  const template = asString(transaction?.template);
  const direction = template === 'income_received' ? 'debit' : 'credit';
  const group = template === 'expense_charged' ? 'liability' : 'asset';
  const line = asArray(transaction?.lines).find((candidate) => {
    const account = accountsById.get(asString(candidate?.accountId));
    return (
      candidate?.direction === direction &&
      (template === 'transfer'
        ? ['asset', 'liability'].includes(account?.group)
        : account?.group === group)
    );
  });
  return asString(line?.accountId);
}

function entryFromTransaction(workbook, transaction, priorEntry = {}) {
  const entry = {
    ...priorEntry,
    id: asString(priorEntry.id) || `notes-transaction-${asString(transaction.id)}`,
    lineNumber: Number(priorEntry.lineNumber) || 1,
    sourceText: asString(priorEntry.sourceText) || asString(transaction.description),
    amount: Number(transaction.amount) || 0,
    currency:
      asString(
        transaction.originalCurrency || transaction.currency || workbook.currency
      ).toUpperCase() || 'PHP',
    fxRateToBase: Number(transaction.fxRateToBase) || 0,
    date: asString(transaction.date),
    description: asString(transaction.description),
    autoTransferDescription:
      priorEntry.autoTransferDescription === true &&
      asString(transaction.description) === asString(priorEntry.description),
    categoryId: asString(transaction.categoryId),
    primaryAccountId: transactionPrimaryAccountId(workbook, transaction),
    secondaryAccountId:
      transaction.template === 'transfer'
        ? asString(asArray(transaction.lines).find((line) => line.direction === 'debit')?.accountId)
        : '',
    template: asString(transaction.template),
    counterpartyId: asString(transaction.counterpartyId),
    transactionNote: asString(transaction.note),
    transactionId: asString(transaction.id),
    transactionFingerprint: transactionFingerprint(transaction),
    issues: []
  };
  return { ...resolveNotesEntry(workbook, entry), issues: [] };
}

export function reconcileEntries(workbook, entries) {
  const transactionsById = new Map(
    asArray(workbook && workbook.transactions).map((transaction) => [
      asString(transaction?.id),
      transaction
    ])
  );
  return asArray(entries)
    .map((stored) => {
      let entry = stored;
      if (!entry || typeof entry !== 'object' || !asString(entry.id)) return null;
      const linkedId = noteTransactionId(entry);
      if (
        linkedId &&
        (!entry.transactionId || (entry.transactionId === linkedId && entry.chatPendingEntry))
      ) {
        entry = entry.chatPendingEntry || entry;
        const posted = transactionsById.get(linkedId);
        if (posted)
          return entryFromTransaction(workbook, posted, { ...entry, chatPendingEntry: entry });
      }
      const transactionId = asString(entry.transactionId);
      if (transactionId) {
        const transaction = transactionsById.get(transactionId);
        return transaction ? entryFromTransaction(workbook, transaction, entry) : null;
      }
      const resolved = resolveNotesEntry(workbook, entry, { keepInferenceIssues: true });
      return withNotesDuplicateReview(workbook, { ...resolved, transactionId: '' });
    })
    .filter(Boolean);
}

export function reconcileNotesDraft(workbook, draft) {
  const entries = withNotesBatchDuplicateReview(reconcileEntries(workbook, draft.entries));
  const editingEntry =
    draft.editingEntry && entries.some((entry) => entry.id === draft.editingEntry.id)
      ? draft.editingEntry
      : null;
  return { ...draft, entries, editingEntry };
}
