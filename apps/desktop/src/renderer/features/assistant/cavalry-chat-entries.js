// Prepare a single reversible batch. File access, authorization and the revision check
// belong to the caller. Keep each posting and its bill allocations in one undo step.
import {
  buildLegacyTransactionFromComposerFields,
  deleteLedgerTransactionCommand,
  getCategorySplitIssue,
  getRecurringOccurrenceDatesForMonth,
  getStatementCheck,
  isNaturalDebitGroup,
  normalizeDateKey,
  replaceLedgerTransactionCommand,
  sameCategorySplits,
  submitManualTransactionCommand,
  validateLedgerInvariants
} from '@cavalry/finance-core';
import { chatRecoveryWorkbook } from '../../../shared/cavalry-chat-delta.js';
import { buildTransactionComposerDraft } from '../transactions/transaction-model.js';
import { introducesBrokenLinks } from './cavalry-chat-dependencies.js';
import { monthRows } from './cavalry-chat-occurrences.js';
import { chatLabel, chatPayeeSuffix } from './cavalry-chat-reads.js';

const ENTRY_FIELDS = new Set([
  'operation',
  'transactionId',
  'source',
  'date',
  'template',
  'description',
  'amount',
  'currency',
  'primaryAccount',
  'secondaryAccount',
  'category',
  'categorySplits',
  'recurringItemId',
  'recurringOccurrenceDate',
  'confirmedDuplicateId',
  'confirmedDuplicateIds',
  'confirmedDuplicateRows',
  'allowCurrencyConversion',
  'payee',
  'reference',
  'note',
  'fxRateToBase'
]);
const SPLIT_FIELDS = new Set(['category', 'amount']);
const BATCH_FIELDS = new Set(['entries', 'statement', 'replaceTransactionId']);
const DELETE_FIELDS = new Set(['transactionIds']);
const TEMPLATES = new Set([
  'expense_paid',
  'expense_charged',
  'income_received',
  'merchant_refund',
  'transfer',
  'debt_payment',
  'liability_payment',
  'opening_balance'
]);
const STATEMENT_FIELDS = new Set([
  'account',
  'openingBalance',
  'closingBalance',
  'currency',
  'closingDate'
]);
const DOCUMENT_SOURCES = {
  statement: 'chat_statement',
  receipt: 'chat_receipt',
  manual: 'advisor'
};

class EntryError extends Error {
  constructor(code, message, details) {
    super(message);
    this.issue = { code, message, ...details };
  }
}

function stop(code, message, details = {}) {
  throw new EntryError(code, message, details);
}

function assertFields(value, fields) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((field) => !fields.has(field) || value[field] === null)
  ) {
    stop('invalid_fields', 'Use only the supported transaction and statement fields.');
  }
}

function text(value, field, limit = 256) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0')) {
    stop('invalid_field', 'Supply a valid ' + field + '.', { field });
  }
  return value.trim();
}

function dateKey(value, field) {
  if (typeof value !== 'string' || !normalizeDateKey(value)) {
    stop('invalid_date', 'Provide a valid calendar date in YYYY-MM-DD format.', { field });
  }
  return value.trim();
}

function currencyCode(value) {
  if (typeof value !== 'string' || !/^[a-z]{3}$/i.test(value)) {
    stop('invalid_currency', 'Use a three-letter currency code.');
  }
  return value.toUpperCase();
}

function cents(amount, field) {
  if (typeof amount !== 'number') stop('invalid_amount', 'Enter a numeric amount.', { field });
  const units = Math.round(amount * 100);
  if (!Number.isSafeInteger(units) || units / 100 !== amount) {
    stop('invalid_amount', 'Use a number with at most two decimal places.', { field });
  }
  return units;
}

function key(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

// IDs are opaque. Only use a name when there is no exact ID, and never fuzzy-match
// an account based on a merchant label, institution, or part of a card number.
function entity(items, reference, field, { allowNew = false, retained = [] } = {}) {
  const value = text(reference, field);
  let matches = items.filter((item) => item.id === value);
  if (!matches.length) matches = items.filter((item) => key(item.name) === key(value));
  if (!matches.length && allowNew) return null;
  if (matches.length > 1) {
    stop('ambiguous_reference', 'More than one match. Specify the exact ID.', {
      field,
      candidateIds: matches.slice(0, 10).map((item) => item.id)
    });
  }
  const item = matches[0];
  if (!item?.id || (item.isActive === false && !retained.includes(item.id))) {
    stop('reference_not_found', 'Choose an existing active ' + field + ' by ID or exact name.', {
      field
    });
  }
  return item;
}

function account(workbook, ref, field, retained) {
  const item = entity(workbook.accounts, ref, field, { retained });
  // Match the transaction editor, which includes balance accounts such as
  // Unassigned Cash but excludes the system expense and equity ledgers.
  if (!['asset', 'liability'].includes(item.group)) {
    stop('invalid_account', 'Select an asset or liability account.', { field });
  }
  return item;
}

function existingTarget(workbook, id, touched) {
  if (text(id, 'transactionId') !== id)
    stop('invalid_target', 'Use an exact transaction ID from find_transactions.');
  const matches = workbook.transactions.filter((row) => row.id === id);
  if (matches.length !== 1 || touched.has(id)) {
    stop('invalid_target', 'Choose one existing transaction ID and use it only once per batch.');
  }
  return matches[0];
}

function editTarget(workbook, entry, touched) {
  if ((entry.operation ?? 'create_transaction') === 'create_transaction') {
    if ('transactionId' in entry) stop('invalid_target', 'New transactions cannot specify an ID.');
    return null;
  }
  if (entry.operation !== 'update_transaction') {
    stop('invalid_operation', 'Choose create_transaction or update_transaction.');
  }
  const previous = existingTarget(workbook, entry.transactionId, touched);
  if ('reference' in entry && entry.reference !== previous.reference) {
    stop('immutable_reference', 'A correction cannot replace the original source reference.');
  }
  if (
    !Object.keys(entry).some(
      (name) =>
        ![
          'transactionId',
          'operation',
          'reference',
          'source',
          'allowCurrencyConversion',
          'confirmedDuplicateId',
          'confirmedDuplicateIds',
          'confirmedDuplicateRows',
          'recurringItemId',
          'recurringOccurrenceDate'
        ].includes(name)
    )
  ) {
    stop('empty_update', 'Specify what should change on the selected transaction.');
  }
  return previous;
}

// The manual commands clone the workbook. Retain the original untouched records
// across a large import, including the private Advisor conversations.
function applyPosting(workbook, command, transaction) {
  const id = command.transaction.id;
  let transactions;
  if (transaction) {
    transactions = workbook.transactions.slice();
    if (command.intent.isEdit) transactions[command.intent.existingIndex] = transaction;
    else transactions.push(transaction);
  } else {
    transactions = workbook.transactions.filter((item) => item.id !== id);
  }
  const records = workbook.recurringReconciliations || [];
  const next = command.workbook.recurringReconciliations || [];
  const reconciled =
    records.some((item) => item.transactionId === id) ||
    next.some((item) => item.transactionId === id);
  return {
    ...workbook,
    transactions,
    ...(reconciled ? { recurringReconciliations: next } : {})
  };
}

function linkSummary(workbook, transaction) {
  const matches = (workbook.recurringReconciliations || [])
    .filter((item) => item.transactionId === transaction.id)
    .map(({ recurringItemId, occurrenceDate, decision, allocatedBaseAmount }) => ({
      recurringItemId,
      occurrenceDate,
      decision,
      allocatedBaseAmount
    }));
  return {
    ...(transaction.recurringItemId
      ? {
          recurringItemId: transaction.recurringItemId,
          recurringOccurrenceDate: transaction.recurringOccurrenceDate
        }
      : {}),
    ...(matches.length ? { recurringReconciliations: matches } : {})
  };
}

function postingReceipt(workbook, after, payload, row, operation) {
  return {
    row,
    transactionId: after.id,
    operation,
    date: after.date,
    template: after.template,
    amount: after.amount,
    currency: after.originalCurrency,
    primaryAccountId: payload.primaryAccountId,
    secondaryAccountId: payload.secondaryAccountId,
    categoryId: after.categoryId,
    ...(after.categorySplits?.length ? { categorySplits: after.categorySplits } : {}),
    ...linkSummary(workbook, after),
    primaryAccount: chatLabel(
      workbook.accounts.find((item) => item.id === payload.primaryAccountId)?.name
    ),
    secondaryAccount: chatLabel(
      workbook.accounts.find((item) => item.id === payload.secondaryAccountId)?.name
    ),
    category: chatLabel(workbook.categories.find((item) => item.id === after.categoryId)?.name),
    payee: chatLabel(
      workbook.counterparties?.find((item) => item.id === after.counterpartyId)?.name ||
        chatPayeeSuffix(after)?.name
    )
  };
}

function verifyChange(before, after, removing = false) {
  // Undo must be able to restore a deleted transaction intact. Existing
  // unrelated ledger issues may still be repaired by ordinary corrections.
  if (removing) {
    const check = validateLedgerInvariants(before);
    if (!check.ok) stop(check.errors[0].code, check.errors[0].message);
  }
  if (!introducesBrokenLinks(before, after)) return;
  const prior = new Set(
    validateLedgerInvariants(before).errors.map((issue) => JSON.stringify(issue))
  );
  const issue = validateLedgerInvariants(after).errors.find(
    (item) => !prior.has(JSON.stringify(item))
  );
  if (issue) stop(issue.code, issue.message);
  stop(
    'transaction_dependency',
    'Resolve the dependent records or bill allocations before changing this transaction.'
  );
}

// A replacement is one indivisible correction. It must never be possible to
// restore just the removal or to silently skip one of the replacement rows.
function replacePosting(workbook, transactionId, inputs, services) {
  const command = replaceLedgerTransactionCommand(
    { ...chatRecoveryWorkbook(workbook) },
    transactionId,
    inputs,
    services
  );
  if (!command.ok || command.confirmationPending) {
    const issue = command.errors[0] || command.warnings[0];
    stop(issue.code, issue.message, {
      ...(Number.isInteger(command.replacementIndex) ? { row: command.replacementIndex + 1 } : {}),
      ...(issue.transactionId ? { candidateIds: [issue.transactionId] } : {})
    });
  }
  if (command.idempotent || command.createdTransactions?.length !== inputs.length)
    stop(
      'replacement_conflict',
      'Review the existing replacement before submitting this correction.'
    );
  const after = {
    ...workbook,
    transactions: [
      ...workbook.transactions.filter((row) => row.id !== transactionId),
      ...command.createdTransactions
    ],
    ...(command.workbook.recurringReconciliations?.length
      ? { recurringReconciliations: command.workbook.recurringReconciliations }
      : {})
  };
  verifyChange(workbook, after, true);
  return {
    ok: true,
    workbook: after,
    changes: [{ before: workbook, after, transactionId }],
    result: {
      replacedTransactionId: transactionId,
      transactions: command.createdTransactions.map((transaction, index) =>
        postingReceipt(after, transaction, inputs[index], index + 1, 'create_transaction')
      ),
      skipped: []
    }
  };
}

// Keep removals out of receipt and statement imports. Only exact IDs from an
// explicit deletion request can reach this path. Never delete by description.
export function prepareChatDeletions(workbook, args) {
  let row = 0;
  try {
    assertFields(args, DELETE_FIELDS);
    const { transactionIds } = args;
    if (!Array.isArray(transactionIds) || !transactionIds.length || transactionIds.length > 100)
      stop('invalid_batch', 'Supply between 1 and 100 transaction IDs.');
    const changes = [];
    const result = { transactions: [], skipped: [] };
    const touched = new Set();
    let staged = workbook;
    for (const transactionId of transactionIds) {
      row++;
      const target = existingTarget(staged, transactionId, touched);
      touched.add(transactionId);
      const before = staged;
      const command = deleteLedgerTransactionCommand(
        { ...chatRecoveryWorkbook(before) },
        transactionId
      );
      if (!command.ok || command.transaction?.id !== transactionId)
        stop('delete_failed', 'Cavalry could not verify this removal.');
      staged = applyPosting(before, command, null);
      changes.push({ before, after: staged, transactionId });
      result.transactions.push({
        row,
        transactionId,
        operation: 'delete_transaction',
        removedReconciliations:
          (before.recurringReconciliations?.length || 0) -
          (staged.recurringReconciliations?.length || 0),
        date: target.date,
        template: target.template,
        amount: target.amount,
        currency: target.originalCurrency || target.currency || workbook.currency
      });
    }
    row = 0;
    verifyChange(workbook, staged, true);
    return { ok: true, workbook: staged, changes, result };
  } catch (error) {
    if (!(error instanceof EntryError)) throw error;
    return { ok: false, error: { ...error.issue, ...(row ? { row } : {}) } };
  }
}

function payeeFields(workbook, entry, previous, base) {
  let counterpartyId = base.counterpartyId || '';
  const previousPayee =
    entry.payee !== undefined || entry.note !== undefined ? chatPayeeSuffix(previous) : null;
  let fallback = previousPayee?.name || '';
  let note =
    entry.note === undefined
      ? previousPayee
        ? base.note.slice(0, previousPayee.start)
        : base.note || ''
      : entry.note === ''
        ? ''
        : text(entry.note, 'note', 2000);
  if (entry.payee === '') {
    fallback = '';
    counterpartyId = '';
  } else if (entry.payee !== undefined) {
    const payee = entity(workbook.counterparties || [], entry.payee, 'payee', { allowNew: true });
    counterpartyId = payee?.id || '';
    fallback = payee ? '' : entry.payee.trim();
    if (/[\r\n]/.test(fallback)) stop('invalid_field', 'Supply the payee on a single line.');
  }
  // A new counterparty would be a separate mutation. Keep the generated
  // label independent of freeform note edits and replace it on payee edits.
  if (fallback) {
    const chatSource = !previous || Object.values(DOCUMENT_SOURCES).includes(previous.source);
    const prefix = chatSource && !note ? 'Payee: ' : 'Cavalry payee: ';
    note = [note, prefix + fallback].filter(Boolean).join('\n');
  }
  return { counterpartyId, note };
}

function categoryFields(workbook, entry, previous, template, amount) {
  const noCategory = template === 'transfer' || template === 'opening_balance';
  if (
    (previous?.categorySplits !== undefined && !Array.isArray(previous.categorySplits)) ||
    (entry.categorySplits !== undefined &&
      (!Array.isArray(entry.categorySplits) || entry.categorySplits.length > 100))
  )
    stop(
      'invalid_category_splits',
      'Supply an array of up to 100 purchase categories and amounts.'
    );
  const retained = previous?.categorySplits?.map((split) => split?.categoryId) || [
    previous?.categoryId
  ];
  const categoryId = (value) => entity(workbook.categories, value, 'category', { retained }).id;
  const categorySplits =
    entry.categorySplits?.map((split) => {
      assertFields(split, SPLIT_FIELDS);
      cents(split.amount, 'categorySplits.amount');
      return { categoryId: categoryId(split.category), amount: split.amount };
    }) ?? previous?.categorySplits;
  if (categorySplits?.length && entry.category !== undefined)
    stop(
      'ambiguous_split',
      'Supply categorySplits alone, or use an empty array and one category to remove the split.'
    );
  if (
    previous?.categorySplits?.length &&
    !categorySplits?.length &&
    !noCategory &&
    entry.category === undefined
  )
    stop('category_required', 'Choose one replacement category when removing a split.');
  const issue = getCategorySplitIssue(workbook, { template, amount, categorySplits }, previous);
  if (issue) stop(issue.code, issue.message);
  if (noCategory && entry.category !== undefined)
    stop('unexpected_category', 'Transfers and opening balances have no spending category.');
  return {
    categoryId: noCategory
      ? ''
      : (categorySplits?.[0]?.categoryId ?? categoryId(entry.category ?? previous?.categoryId)),
    ...(categorySplits !== undefined ? { categorySplits } : {})
  };
}

function occurrenceFields(workbook, entry, previous) {
  if (entry.recurringItemId === undefined && entry.recurringOccurrenceDate === undefined) return {};
  if (previous) {
    if (
      entry.recurringItemId !== previous.recurringItemId ||
      entry.recurringOccurrenceDate !== previous.recurringOccurrenceDate
    )
      stop(
        'invalid_bill_link',
        'Use the bill matching actions to change the link on an existing transaction.'
      );
    return {};
  }
  const id = text(entry.recurringItemId, 'recurringItemId');
  const date = dateKey(entry.recurringOccurrenceDate, 'recurringOccurrenceDate');
  const trackers = (workbook.recurringItems || []).filter((item) => item.id === id);
  if (
    trackers.length !== 1 ||
    !getRecurringOccurrenceDatesForMonth(trackers[0], date.slice(0, 7)).includes(date)
  )
    stop(
      'invalid_bill_occurrence',
      'Choose a scheduled occurrence of an active bill or subscription by ID and due date.'
    );
  return { recurringTrackingMode: 'link', recurringItemId: id, recurringOccurrenceDate: date };
}

// Use the same candidate review and payment state as the Bills screen. Exact
// retries are handled as duplicates before this check.
function verifyBillPayment(workbook, payload, today) {
  if (!payload.recurringItemId) return;
  const date = payload.recurringOccurrenceDate;
  const bill = monthRows(workbook, date.slice(0, 7), today || date).find(
    (row) => row.recurringItemId === payload.recurringItemId && row.dueDate === date
  );
  if (!bill)
    stop('invalid_bill_occurrence', 'Choose a scheduled occurrence from the Bills screen.');
  if (bill.status === 'Paid') stop('already_paid', 'This occurrence already has a full payment.');
  if (bill.possibleTransaction)
    stop('review_match', 'Review the possible payment before adding another.', {
      candidateIds: [bill.possibleTransaction.id]
    });
}

function composerInput(workbook, entry, previous, base, today, source) {
  let template = entry.template ?? base.template;
  if (!TEMPLATES.has(template)) stop('invalid_template', 'Provide a supported transaction type.');
  const retained = [base.primaryAccountId, base.secondaryAccountId];
  const primary = account(
    workbook,
    entry.primaryAccount ?? base.primaryAccountId,
    'primaryAccount',
    retained
  );
  if (template === 'expense_paid' && primary.group === 'liability') template = 'expense_charged';
  if (!entry.template && template === 'expense_charged' && primary.group === 'asset')
    template = 'expense_paid';
  const twoAccounts = ['transfer', 'debt_payment', 'liability_payment'].includes(template);
  if (!twoAccounts && entry.secondaryAccount !== undefined)
    stop('unexpected_destination', 'Only transfers and debt payments use a second account.');
  const secondary = twoAccounts
    ? account(
        workbook,
        entry.secondaryAccount ?? base.secondaryAccountId,
        'secondaryAccount',
        retained
      )
    : null;
  const amount = entry.amount ?? base.amount;
  if (cents(amount, 'amount') <= 0) stop('invalid_amount', 'Transaction amounts must be positive.');
  const date = dateKey(entry.date ?? base.date ?? (source === 'manual' ? today : ''), 'date');
  const currency = currencyCode(
    entry.currency ?? base.currency ?? primary.currency ?? workbook.currency
  );
  const fxRateToBase =
    entry.fxRateToBase ?? (currency === base.currency ? base.fxRateToBase : 0) ?? 0;
  if (entry.fxRateToBase !== undefined && !(Number.isFinite(fxRateToBase) && fxRateToBase > 0))
    stop('invalid_rate', 'Provide a positive exchange rate.');
  if (previous && currency !== base.currency && entry.amount === undefined)
    stop('amount_required', 'Supply the amount in the new currency.');
  if (
    entry.allowCurrencyConversion !== undefined &&
    typeof entry.allowCurrencyConversion !== 'boolean'
  )
    stop('invalid_conversion', 'The currency conversion flag must be boolean.');
  if (
    entry.allowCurrencyConversion &&
    (!entry.fxRateToBase ||
      ![primary, secondary].some(
        (item) => item && (item.currency || workbook.currency) !== currency
      ))
  )
    stop(
      'invalid_conversion',
      'Confirm only a cross-currency posting with its exact exchange rate.'
    );
  const useDefault =
    source === 'manual' &&
    (entry.description === '' || (!previous && entry.description === undefined));
  const payload = {
    transactionId: previous?.id || '',
    template,
    amount,
    date,
    currency,
    fxRateToBase,
    allowCurrencyConversion: entry.allowCurrencyConversion === true,
    description: useDefault
      ? ''
      : previous && entry.description === undefined
        ? base.description
        : text(entry.description, 'description', 500),
    primaryAccountId: primary.id,
    secondaryAccountId: secondary?.id || '',
    ...categoryFields(workbook, entry, previous, template, amount),
    ...payeeFields(workbook, entry, previous, base),
    ...occurrenceFields(workbook, entry, previous)
  };
  if (useDefault) {
    // Generate exactly what the native form would post before matching duplicates.
    // This preview has no persistence or ID service and does not mutate the book.
    try {
      payload.description = buildLegacyTransactionFromComposerFields(
        workbook,
        payload,
        previous
      ).description;
    } catch {
      stop(
        'entry_failed',
        'Check the transaction type, accounts, category and currency before posting.'
      );
    }
  }
  return payload;
}

// A category or memo correction to an existing purchase cannot create a second
// posting. This also lets users correct one of two identical purchases by ID.
function samePurchase(base, payload) {
  return (
    ['template', 'date', 'amount', 'currency', 'primaryAccountId', 'secondaryAccountId'].every(
      (field) => base[field] === payload[field]
    ) && key(base.description) === key(payload.description)
  );
}

function hasConfirmation(entry) {
  return (
    entry.confirmedDuplicateId !== undefined ||
    entry.confirmedDuplicateIds !== undefined ||
    entry.confirmedDuplicateRows !== undefined
  );
}

function sameMatches(actual, expected, min, max) {
  if (actual === undefined) return expected.length === 0;
  return (
    Array.isArray(actual) &&
    actual.length >= min &&
    actual.length <= max &&
    actual.length === expected.length &&
    new Set(actual).size === actual.length &&
    actual.every((item) => expected.includes(item))
  );
}

function findDuplicate(
  workbook,
  payload,
  { source, reference, previous, entry, createdRows, replacements }
) {
  const incoming =
    ['income_received', 'merchant_refund'].includes(payload.template) ||
    (payload.template === 'opening_balance' &&
      workbook.accounts.some((a) => a.id === payload.primaryAccountId && a.group === 'asset'));
  const direction = incoming ? 'debit' : 'credit';
  const exact = [];
  const possible = [];
  const payeeOf = (tx) =>
    tx.counterpartyId
      ? workbook.counterparties?.find((c) => c.id === tx.counterpartyId)?.name
      : chatPayeeSuffix(tx)?.name;
  const incomingPayee = key(
    payeeOf({ ...payload, source: previous?.source || DOCUMENT_SOURCES[source] })
  );
  for (const row of workbook.transactions) {
    if (row.id === payload.transactionId) continue;
    if (
      !row.lines?.some(
        (line) => line.accountId === payload.primaryAccountId && line.direction === direction
      )
    )
      continue;
    // The core replacement command gives all rows of a replacement a common
    // audit reference. An edit keeps this value and must not merge those rows.
    const sameReference = !previous && reference && reference === row.reference;
    const samePosting =
      Number(row.amount) === payload.amount &&
      (row.originalCurrency || row.currency || workbook.currency) === payload.currency &&
      (!payload.secondaryAccountId ||
        row.lines.some(
          (line) => line.accountId === payload.secondaryAccountId && line.direction === 'debit'
        )) &&
      (row.template === payload.template ||
        [row.template, payload.template].every((t) =>
          ['liability_payment', 'debt_payment'].includes(t)
        ));
    if (sameReference && !samePosting) {
      stop('reference_conflict', 'The reference already identifies a different posting.', {
        transactionId: row.id
      });
    }
    if (!samePosting) continue;
    const sameDay = row.date === payload.date;
    const sameDescription = key(row.description) === key(payload.description);
    const rowPayee = key(payeeOf(row));
    const sameParty = incomingPayee && incomingPayee === rowPayee;
    const receiptAndStatement =
      (source === 'statement' && row.source === 'chat_receipt') ||
      (source === 'receipt' && row.source === 'chat_statement');
    const documentOverlap = source !== 'manual' && row.source !== DOCUMENT_SOURCES[source];
    const daysApart = Math.abs(Date.parse(row.date) - Date.parse(payload.date)) / 86400000;
    // A statement posting date can lag a purchase. Equal amounts by themselves
    // are not evidence that we may merge two purchases.
    const differentSplit =
      (row.categorySplits?.length || payload.categorySplits?.length) &&
      !sameCategorySplits(row.categorySplits, payload.categorySplits);
    const differentCategory =
      !row.categorySplits?.length &&
      !payload.categorySplits?.length &&
      (row.categoryId || '') !== payload.categoryId;
    const differentBill =
      payload.recurringItemId &&
      (payload.recurringItemId !== row.recurringItemId ||
        payload.recurringOccurrenceDate !== row.recurringOccurrenceDate);
    if (
      sameReference &&
      (differentCategory || differentBill || (differentSplit && payload.categorySplits?.length))
    )
      stop('reference_conflict', 'The reference already identifies a different allocation.', {
        transactionId: row.id
      });
    if (sameReference) exact.push(row);
    else if (sameDay && sameDescription) {
      if (
        differentCategory ||
        differentBill ||
        differentSplit ||
        (reference && row.reference) ||
        (incomingPayee && rowPayee && !sameParty)
      )
        possible.push(row);
      else exact.push(row);
    } else if (
      documentOverlap &&
      daysApart <= 3 &&
      (receiptAndStatement || sameDay || sameDescription || sameParty)
    )
      possible.push(row);
  }
  // Only persisted IDs are stable across retries. Refer to a newly staged
  // sibling by its one-based input position, including in atomic replacements.
  const candidates = [...exact, ...possible];
  const candidateIds = [];
  const candidateRows = [];
  for (const row of candidates) {
    if (createdRows.has(row.id)) candidateRows.push(createdRows.get(row.id));
    else candidateIds.push(row.id);
  }
  replacements?.forEach((prior, index) => {
    if (samePurchase(prior, payload)) candidateRows.push(index + 1);
  });
  const matches = {
    ...(candidateIds.length ? { candidateIds: candidateIds.slice(0, 100) } : {}),
    ...(candidateRows.length ? { candidateRows } : {})
  };
  if (hasConfirmation(entry)) {
    const single = entry.confirmedDuplicateId !== undefined;
    const ids = single ? [entry.confirmedDuplicateId] : entry.confirmedDuplicateIds;
    if (
      (single && entry.confirmedDuplicateIds !== undefined) ||
      !sameMatches(ids, candidateIds, single ? 1 : 2, 100) ||
      !sameMatches(entry.confirmedDuplicateRows, candidateRows, 1, 99) ||
      (reference && candidates.some((row) => row.reference === reference))
    )
      stop(
        'invalid_duplicate_confirmation',
        'Verify all matching IDs and earlier rows. A source reference cannot be reused.',
        matches
      );
    return null;
  }
  if (
    (replacements && (candidateIds.length || candidateRows.length)) ||
    exact.length > 1 ||
    (!exact.length && possible.length) ||
    (exact.length && payload.transactionId)
  ) {
    stop(
      'possible_duplicate',
      'Check the matching transactions before posting this batch.',
      matches
    );
  }
  return exact[0];
}

// Historical journal entries can have more than two lines without a split.
// Description/date/memo fixes must never reinterpret those lines as a purchase.
function legacyCorrection(workbook, previous, entry) {
  const allowed = new Set(['transactionId', 'operation', 'description', 'date', 'payee', 'note']);
  if (Object.keys(entry).some((name) => !allowed.has(name))) {
    stop(
      'template_required',
      'For a structural change to this legacy posting, supply its replacement transaction type and details.'
    );
  }
  const date = dateKey(entry.date ?? previous.date, 'date');
  const transaction = {
    ...previous,
    date,
    monthKey: date.slice(0, 7),
    ...(entry.description !== undefined
      ? { description: text(entry.description, 'description', 500) }
      : {}),
    ...payeeFields(workbook, entry, previous, previous)
  };
  return {
    ok: true,
    transaction,
    workbook,
    intent: { isEdit: true, existingIndex: workbook.transactions.indexOf(previous) }
  };
}

function statementProof(workbook, statement, rows) {
  assertFields(statement, STATEMENT_FIELDS);
  const target = account(workbook, statement.account, 'account');
  const currency = currencyCode(statement.currency);
  if (currency !== (target.currency || workbook.currency)) {
    stop('statement_currency_mismatch', 'The statement currency must match the account.');
  }
  const opening = cents(statement.openingBalance, 'openingBalance');
  const closing = cents(statement.closingBalance, 'closingBalance');
  const closingDate =
    statement.closingDate === undefined ? '' : dateKey(statement.closingDate, 'closingDate');
  let movement = 0;
  for (const row of rows.values()) {
    const lines = row.lines.filter((line) => line.accountId === target.id);
    if (
      lines.length !== 1 ||
      lines[0].currency !== currency ||
      (closingDate && row.date > closingDate)
    ) {
      stop('statement_row_mismatch', 'Each statement row must post in this account and period.', {
        transactionId: row.id
      });
    }
    const line = lines[0];
    const positive = isNaturalDebitGroup(target.group) === (line.direction === 'debit');
    movement += (positive ? 1 : -1) * cents(line.amount, 'amount');
    if (!Number.isSafeInteger(movement)) stop('invalid_amount', 'Statement total is too large.');
  }
  const calculated = opening + movement;
  if (rows.size === 0 || !Number.isSafeInteger(calculated) || calculated !== closing) {
    stop(
      'statement_imbalance',
      'Opening balance plus the unique statement rows does not match closing balance.',
      {
        calculatedClosingBalance: calculated / 100,
        closingBalance: closing / 100
      }
    );
  }
  const proof = {
    accountId: target.id,
    currency,
    openingBalance: opening / 100,
    movement: movement / 100,
    closingBalance: closing / 100,
    rowCount: rows.size,
    matches: true
  };
  if (closingDate) {
    const check = getStatementCheck(workbook, target.id, closingDate, closing / 100);
    if (!check.ok) stop('statement_check_failed', check.message);
    proof.ledgerCheck = check;
  }
  return proof;
}

export function prepareChatEntries(workbook, args, { today, services = {} } = {}) {
  const entries = args?.entries;
  if (!Array.isArray(entries) || !entries.length || entries.length > 100) {
    return {
      ok: false,
      error: { code: 'invalid_batch', message: 'Supply between 1 and 100 entries.' }
    };
  }
  const createId = services.createId || services.transactionBuilderServices?.createId;
  const changes = [];
  const result = { transactions: [], skipped: [] };
  const touched = new Set();
  const createdRows = new Map();
  const statementRows = new Map();
  let staged = workbook;
  let rowNumber = 0;
  try {
    assertFields(args, BATCH_FIELDS);
    const replacements = args.replaceTransactionId !== undefined ? [] : null;
    if (replacements) {
      if (args.statement !== undefined)
        stop('invalid_replacement', 'Keep replacements separate from statement imports.');
      const target = existingTarget(workbook, args.replaceTransactionId, touched);
      // The original will be replaced, so match against surviving records
      // and earlier replacement inputs only.
      staged = { ...workbook, transactions: workbook.transactions.filter((row) => row !== target) };
    }
    for (const entry of entries) {
      rowNumber++;
      assertFields(entry, ENTRY_FIELDS);
      const source = entry.source ?? (args.statement ? 'statement' : 'manual');
      if (typeof source !== 'string' || !Object.hasOwn(DOCUMENT_SOURCES, source))
        stop('invalid_source', 'Unknown entry source.');
      if (
        replacements &&
        (source !== 'manual' ||
          entry.reference !== undefined ||
          entry.operation === 'update_transaction')
      )
        stop(
          'invalid_replacement',
          'Provide new manual entries. Cavalry assigns the replacement reference.'
        );
      const previous = editTarget(staged, entry, touched);
      const legacy =
        previous &&
        !entry.template &&
        (!TEMPLATES.has(previous.template) ||
          (previous.lines?.length !== 2 && !previous.categorySplits?.length));
      const base = previous ? buildTransactionComposerDraft(staged, previous.id) : {};
      const payload = legacy ? base : composerInput(staged, entry, previous, base, today, source);
      const reference =
        entry.reference === undefined
          ? previous?.reference || ''
          : text(entry.reference, 'reference');
      const allowDuplicate = hasConfirmation(entry);
      const duplicate =
        !legacy &&
        (!previous || allowDuplicate || !samePurchase(base, payload)) &&
        findDuplicate(staged, payload, {
          source,
          reference,
          previous,
          entry,
          createdRows,
          replacements
        });
      if (duplicate) {
        result.skipped.push({ row: rowNumber, reason: 'duplicate', transactionId: duplicate.id });
        if (source === 'statement') statementRows.set(duplicate.id, duplicate);
        continue;
      }
      if (!previous) verifyBillPayment(staged, payload, today);
      if (replacements) {
        replacements.push({ ...payload, allowDuplicate });
        continue;
      }
      // The core command initializes its transaction container. Give it its
      // own root object so even a frozen current workbook remains untouched.
      const command = legacy
        ? legacyCorrection(staged, previous, entry)
        : submitManualTransactionCommand({ ...chatRecoveryWorkbook(staged) }, payload, {
            createId,
            now: services.now,
            allowDuplicate,
            transactionBuilderServices: { createId }
          });
      if (!command.ok || !command.transaction) {
        const issue = command.errors[0] || command.warnings[0];
        stop(
          issue?.code || 'entry_failed',
          issue?.message || 'Review this transaction in Cavalry.'
        );
      }
      // The composer can rebuild a posting from scratch. Keep any workbook metadata
      // outside its form (for example, a privacy marker) when editing an existing row.
      const after = { ...previous, ...command.transaction };
      if (previous && entry.note === undefined && entry.payee === undefined)
        after.note = previous.note;
      if (previous && entry.description === undefined) after.description = previous.description;
      if (previous && entry.payee === undefined) after.counterpartyId = previous.counterpartyId;
      if (previous?.categorySplits && !command.transaction.categorySplits)
        delete after.categorySplits;
      if (!previous) {
        after.source = DOCUMENT_SOURCES[source];
        after.reference = reference;
      }
      if (
        !after.id ||
        touched.has(after.id) ||
        (!previous && staged.transactions.some((row) => row.id === after.id))
      ) {
        stop('duplicate_transaction_id', 'Cavalry could not assign a unique transaction ID.');
      }
      if (previous && JSON.stringify(previous) === JSON.stringify(after)) {
        touched.add(previous.id);
        result.skipped.push({ row: rowNumber, reason: 'unchanged', transactionId: after.id });
        if (source === 'statement') statementRows.set(after.id, previous);
        continue;
      }
      const before = staged;
      staged = applyPosting(before, command, after);
      touched.add(after.id);
      if (!previous) createdRows.set(after.id, rowNumber);
      if (source === 'statement') statementRows.set(after.id, after);
      changes.push({ before, after: staged, transactionId: after.id });
      result.transactions.push(
        postingReceipt(
          staged,
          after,
          payload,
          rowNumber,
          previous ? 'update_transaction' : 'create_transaction'
        )
      );
    }
    rowNumber = 0;
    if (replacements)
      return replacePosting(workbook, args.replaceTransactionId, replacements, {
        createId,
        now: services.now
      });
    if (changes.length) verifyChange(workbook, staged);
    if (args.statement !== undefined)
      result.statement = statementProof(staged, args.statement, statementRows);
    return { ok: true, workbook: staged, changes, result };
  } catch (error) {
    if (!(error instanceof EntryError)) throw error;
    return { ok: false, error: { ...error.issue, ...(rowNumber ? { row: rowNumber } : {}) } };
  }
}
