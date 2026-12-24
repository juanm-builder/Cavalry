// Use the same tracker commands as the Bills screen. These never contact a merchant.
import {
  normalizeDateKey,
  buildRecurringCandidates,
  createRecurringItemFromTransactionCommand,
  confirmRecurringReconciliationCommand,
  unlinkRecurringReconciliationCommand
} from '@cavalry/finance-core';
import { getRecurringItemForMonth } from '@cavalry/finance-core/application/recurring/recurring-schedule.js';
import { BILLS_ACTIONS, createBillsController } from '../recurring/bills-controller.js';
import { monthRows } from './cavalry-chat-occurrences.js';
import { prepareChatEntries } from './cavalry-chat-entries.js';
import { postChatNote } from './cavalry-chat-notes.js';
import {
  textField as string,
  shape as schema,
  named,
  fail,
  page,
  currency,
  memo
} from './cavalry-chat-plan-support.js';
import { chatLabel } from './cavalry-chat-reads.js';

const bill = string('Exact tracker ID or unique name.');
const scope = {
  bill,
  scope: string(
    'series for the baseline, month for only one month or from_month for that month onward.',
    { enum: ['series', 'month', 'from_month'] }
  ),
  monthKey: string('YYYY-MM. Required only for month or from_month.')
};
const tracker = {
  name: string('Tracker name.'),
  kind: string('Bill or subscription.', { enum: ['bill', 'subscription'] }),
  category: string('Active expense or debt category ID or exact name.'),
  account: string(
    'Active payment account ID or exact name. For a debt bill, choose the liability. Empty clears an optional account.',
    { minLength: 0 }
  ),
  amount: {
    type: 'number',
    minimum: 0,
    description: 'Expected charge. Use zero only for a free or variable item.'
  },
  currency,
  dueDate: string('First due date, or replacement date for a month, YYYY-MM-DD.'),
  endDate: string('Inclusive end date in YYYY-MM-DD, or empty to remove the end date.', {
    minLength: 0
  }),
  autoRenew: { type: 'boolean' },
  frequency: string('Cadence.', {
    enum: ['Weekly', 'Every 2 Weeks', 'Monthly', 'Quarterly', 'Yearly', 'One-time']
  }),
  note: memo
};
const wrongTarget = () =>
  fail(
    'invalid_arguments',
    'Choose an exact tracker, category or account. Clarify ambiguous matches.'
  );
const invalidDate = (date) => normalizeDateKey(date) !== date;
const normalized = (name) =>
  String(name || '')
    .trim()
    .toLowerCase();
const validScope = (args) =>
  args.scope === 'series'
    ? args.monthKey === undefined
    : /^\d{4}-(0[1-9]|1[0-2])$/.test(args.monthKey);
const billController = (workbook, type, payload, context) =>
  createBillsController(context.services).handleAction(workbook, { type, payload });

function trackerCommand(name) {
  return (workbook, args, context) => {
    const create = name === 'create_bill';
    const restore = name === 'restore_bill';
    const archive = name === 'archive_bill';
    const current = create ? null : named(workbook.recurringItems, args.bill);
    if (
      !create &&
      (!current ||
        !validScope(args) ||
        (current.isActive === false) !== (restore && args.scope === 'series'))
    )
      return wrongTarget();
    if (create) {
      const duplicates = (workbook.recurringItems || []).filter(
        (t) => t.isActive !== false && normalized(t.name) === normalized(args.name)
      );
      if (duplicates.length && !duplicates.some((t) => t.id === args.duplicateOf))
        return fail(
          'confirmation_required',
          'This name already has an active tracker. Ask before creating a separate one and specify its existing ID as duplicateOf.'
        );
      if (args.duplicateOf && !duplicates.length) return wrongTarget();
    }
    const original = args.monthKey
      ? getRecurringItemForMonth(current, args.monthKey, {
          includeOverride: args.scope !== 'from_month'
        })
      : current;
    const payload = {
      recurringItemId: current?.id,
      scope: args.scope || 'series',
      monthKey: args.monthKey
    };
    let type = BILLS_ACTIONS.saveRecurring;
    if (archive) type = BILLS_ACTIONS.archiveRecurring;
    else if (restore && !args.monthKey) type = BILLS_ACTIONS.restoreRecurring;
    else {
      if (
        (args.dueDate && invalidDate(args.dueDate)) ||
        (args.endDate && invalidDate(args.endDate))
      )
        return fail('invalid_date', 'Use a real date in YYYY-MM-DD format.');
      const changedFields = restore
        ? ['isActive']
        : Object.keys(tracker).filter((k) => Object.hasOwn(args, k));
      if (!changedFields.length)
        return fail('invalid_arguments', 'Specify at least one tracker field to change.');
      const account = args.account ? named(workbook.accounts, args.account) : null;
      const category = args.category ? named(workbook.categories, args.category) : null;
      if (
        (args.account && (!account || !['asset', 'liability'].includes(account.group))) ||
        (args.category && !category)
      )
        return wrongTarget();
      Object.assign(payload, {
        ...Object.fromEntries(
          Object.keys(tracker)
            .filter((k) => original && Object.hasOwn(original, k))
            .map((k) => [k, original[k]])
        ),
        ...Object.fromEntries(changedFields.map((k) => [k, args[k]])),
        changedFields,
        isActive: true,
        dueDate: args.dueDate ?? original?.anchorDate ?? original?.dueDate,
        kind: args.kind ?? original?.kind ?? 'bill',
        accountId: args.account === undefined ? original?.accountId : account?.id || '',
        categoryId: category?.id ?? original?.categoryId
      });
    }
    const result = billController(workbook, type, payload, context);
    if (!result.ok) return fail(result.errors[0].code, chatLabel(result.errors[0].message));
    const id = current?.id || result.events[0]?.payload?.recurringItemId;
    const saved = result.workbook.recurringItems.find((t) => t.id === id);
    if (!saved) return fail('action_failed', 'Tracker result could not be verified.');
    return {
      ok: true,
      workbook: result.workbook,
      summary: {
        id,
        label: chatLabel(saved.name),
        tracker_only: true,
        scope: payload.scope,
        month: args.monthKey || null
      }
    };
  };
}

const transactionId = string('Exact transaction ID from a live search.');
const occurrenceDate = string('Scheduled due date YYYY-MM-DD, distinct from the payment date.');
const occurrence = (workbook, item, date, today) =>
  item &&
  !invalidDate(date) &&
  monthRows(workbook, date.slice(0, 7), today).find(
    (r) => r.recurringItemId === item.id && r.dueDate === date
  );
const noOccurrence = () =>
  fail(
    'invalid_bill_occurrence',
    'Use the exact active tracker ID and scheduled date from list_financial_actions for the intended month.'
  );

function payBill(workbook, args, context) {
  const item = named(workbook.recurringItems, args.bill);
  const row = occurrence(workbook, item, args.occurrenceDate, context.today);
  if (!row) return noOccurrence();
  if (row.status === 'Paid')
    return {
      ok: true,
      workbook,
      summary: { id: item.id, already_recorded: true, transaction_id: row.transaction?.id }
    };
  if (row.possibleTransaction)
    return fail(
      'review_match',
      'A possible payment exists. Check the candidate with reconcile_bill before adding a further payment.'
    );
  const debt = row.categoryType === 'debt';
  const account = named(workbook.accounts, args.account || (!debt && row.accountId));
  if (
    !account ||
    !['asset', 'liability'].includes(account.group) ||
    account.isActive === false ||
    (debt && account.group !== 'asset')
  )
    return fail(
      'invalid_account',
      'Choose the funding account. A debt payment must come from an active asset.'
    );
  const entry = {
    template: debt
      ? 'debt_payment'
      : account.group === 'liability'
        ? 'expense_charged'
        : 'expense_paid',
    date: args.date,
    description: args.description || row.name,
    amount: args.amount ?? row.paymentAmount,
    currency: row.nativeCurrency,
    primaryAccount: account.id,
    category: row.categoryId,
    recurringItemId: item.id,
    recurringOccurrenceDate: row.dueDate,
    ...(debt ? { secondaryAccount: row.accountId } : {}),
    ...(row.recurringItem?.counterpartyId ? { payee: row.recurringItem.counterpartyId } : {}),
    ...Object.fromEntries(
      [
        'note',
        'fxRateToBase',
        'allowCurrencyConversion',
        'confirmedDuplicateId',
        'confirmedDuplicateIds'
      ]
        .filter((k) => Object.hasOwn(args, k))
        .map((k) => [k, args[k]])
    )
  };
  const staged = prepareChatEntries(workbook, { entries: [entry] }, context);
  if (!staged.ok) return staged;
  if (!staged.changes.length) {
    return {
      ok: false,
      error: {
        code: 'possible_duplicate',
        message:
          'An existing posting matches this payment. Inspect it before linking or recording another.',
        candidateIds: staged.result.skipped.map((entry) => entry.transactionId)
      }
    };
  }
  const id = staged.changes[0].transactionId;
  if (
    !staged.workbook.recurringReconciliations?.some(
      (r) =>
        r.transactionId === id &&
        r.decision === 'matched' &&
        r.recurringItemId === item.id &&
        r.occurrenceDate === row.dueDate
    )
  )
    return fail('unverified_payment', 'Cavalry could not verify the payment allocation.');
  return {
    ok: true,
    workbook: staged.workbook,
    transactionId: id,
    summary: {
      id: item.id,
      transaction_id: id,
      occurrence_date: row.dueDate,
      amount: entry.amount,
      currency: entry.currency,
      ledger_only: true
    }
  };
}

function reconcile(workbook, args, context) {
  const item = named(workbook.recurringItems, args.bill);
  const tx = workbook.transactions.find((t) => t.id === args.transactionId);
  if (!item || !tx || invalidDate(args.occurrenceDate)) return wrongTarget();
  const payload = {
    recurringItemId: item.id,
    transactionId: tx.id,
    occurrenceDate: args.occurrenceDate
  };
  const records = (workbook.recurringReconciliations || []).filter(
    (r) => r.transactionId === tx.id
  );
  const current = records.find(
    (r) => r.recurringItemId === item.id && r.occurrenceDate === args.occurrenceDate
  );
  const direct =
    tx.recurringItemId === item.id &&
    (!tx.recurringOccurrenceDate || tx.recurringOccurrenceDate === args.occurrenceDate);
  const summary = {
    id: item.id,
    decision: args.decision,
    transaction_id: tx.id,
    occurrence_date: args.occurrenceDate
  };
  const done = (next) => ({ ok: true, workbook: next, transactionId: tx.id, summary });
  if (args.decision === 'unlink') {
    if (!direct && !current) return fail('match_not_found', 'No such stored match or direct link.');
    const unlinked = unlinkRecurringReconciliationCommand(workbook, payload);
    if (!unlinked.ok) return unlinked;
    const next = unlinked.workbook;
    if (direct) {
      const clean = { ...tx, recurringItemId: '' };
      delete clean.recurringOccurrenceDate;
      next.transactions = workbook.transactions.map((t) => (t === tx ? clean : t));
    }
    return done(next);
  }
  const row = occurrence(workbook, item, args.occurrenceDate, context.today);
  if (!row) return noOccurrence();
  if (args.decision === 'link') {
    if (
      (tx.recurringItemId && !direct) ||
      records.some((r) => r.decision === 'matched' && r !== current)
    )
      return fail('linked_transaction', 'Unlink the prior allocation first.');
    if (row.status === 'Paid' && row.transaction?.id !== tx.id && current?.decision !== 'matched')
      return fail('already_paid', 'This occurrence already has a full payment.');
    const linked = confirmRecurringReconciliationCommand(
      workbook,
      { ...payload, method: 'explicit' },
      context.services
    );
    if (!linked.ok) return linked;
    linked.workbook.transactions = workbook.transactions.map((t) =>
      t === tx ? { ...tx, recurringItemId: item.id, recurringOccurrenceDate: row.dueDate } : t
    );
    return done(linked.workbook);
  }
  if (
    args.decision === 'undo' &&
    current?.decision !== 'matched' &&
    row.reconciliation.transaction?.id !== tx.id
  )
    return fail('match_not_found', 'Choose a transaction matched to that occurrence.');
  if (args.decision === 'reject' && row.possibleTransaction?.id !== tx.id)
    return fail(
      'match_not_found',
      'Choose the suggested payment ID or undo a previously matched one.'
    );
  if (
    args.decision === 'confirm' &&
    row.status === 'Paid' &&
    row.transaction?.id !== tx.id &&
    current?.decision !== 'matched'
  )
    return fail('already_paid', 'This occurrence already has a full payment.');
  const action = {
    confirm: BILLS_ACTIONS.confirmMatch,
    reject: BILLS_ACTIONS.rejectMatch,
    undo: BILLS_ACTIONS.undoMatch
  }[args.decision];
  const result = billController(workbook, action, payload, context);
  return result.ok
    ? done(result.workbook)
    : fail(result.errors[0].code, chatLabel(result.errors[0].message));
}

function trackTransaction(workbook, args, context) {
  const tx = workbook.transactions.find((t) => t.id === args.transactionId);
  if (
    !tx ||
    tx.recurringItemId ||
    workbook.recurringReconciliations?.some(
      (r) => r.transactionId === tx.id && r.decision === 'matched'
    )
  )
    return fail('invalid_target', 'Choose an unlinked expense transaction.');
  const next = createRecurringItemFromTransactionCommand(
    { ...workbook },
    tx.id,
    args,
    context.services
  );
  if (!next.ok) return next;
  const item = next.recurringItem;
  if (
    workbook.recurringItems?.some(
      (t) => normalized(t.name) === normalized(item.name) && t.isActive !== false
    )
  )
    return fail(
      'confirmation_required',
      'This tracker already exists. Check its occurrences before linking the payment.'
    );
  return {
    ok: true,
    workbook: next.workbook,
    transactionId: tx.id,
    summary: { id: item.id, label: chatLabel(item.name), transaction_id: tx.id }
  };
}

export const recurringActions = {
  post_note: {
    description:
      'Post one ready Notes draft row as a transaction. Call read_notes first. Use one action per row and reuse the draft revision within a batch.',
    parameters: schema({
      notesRevision: string('Draft revision from read_notes.'),
      entryId: string('Exact unposted entryId from read_notes.')
    }),
    run: postChatNote
  },
  track_transaction: {
    description:
      'Discover recurring charges and turn a specified unlinked expense into a tracker. Creates no new payment.',
    parameters: schema({ transactionId, kind: tracker.kind, frequency: tracker.frequency }, [
      'transactionId'
    ]),
    run: trackTransaction
  },
  pay_bill: {
    description:
      'Record a payment already made or charged in the ledger. Use the scheduled date from discovery. Never initiates payment.',
    parameters: schema(
      {
        bill,
        occurrenceDate,
        date: string('Actual posting date YYYY-MM-DD.'),
        account: string('Funding asset or card. For debt bills supply the paying asset.'),
        amount: {
          type: 'number',
          minimum: 0.01,
          description: 'Actual amount paid. Defaults to remaining scheduled amount.'
        },
        description: string('Posting description.'),
        note: memo,
        fxRateToBase: { type: 'number', exclusiveMinimum: 0, multipleOf: 0.00000001 },
        allowCurrencyConversion: {
          type: 'boolean',
          description: 'Use only with an explicit confirmed conversion rate.'
        },
        confirmedDuplicateId: string(
          'Only for an explicitly confirmed additional payment matching this ID.'
        ),
        confirmedDuplicateIds: {
          type: 'array',
          minItems: 2,
          maxItems: 100,
          uniqueItems: true,
          items: string('Exact matching payment ID.', { minLength: 1, maxLength: 256 }),
          description:
            'All matching IDs, only after explicit confirmation of another separate payment.'
        }
      },
      ['bill', 'occurrenceDate', 'date']
    ),
    run: payBill
  },
  reconcile_bill: {
    description:
      'Match a payment or reject a candidate. Undo marks it rejected, unlink removes a saved link, link explicitly attaches an existing transaction. Never deletes transactions.',
    parameters: schema({
      bill,
      occurrenceDate,
      transactionId,
      decision: string('Exact requested match action.', {
        enum: ['confirm', 'reject', 'undo', 'link', 'unlink']
      })
    }),
    run: reconcile
  },
  create_bill: {
    description:
      'Create a local bill or subscription tracker. No merchant payment or subscription is made.',
    parameters: schema(
      {
        ...tracker,
        duplicateOf: string(
          'Existing ID only when explicitly asked to create another tracker with the same name.'
        )
      },
      ['name', 'category', 'amount', 'dueDate']
    ),
    run: trackerCommand('create_bill')
  },
  update_bill: {
    description:
      'Edit expected charges or a tracker schedule. Do not use this to record a payment.',
    parameters: schema({ ...scope, ...tracker }, ['bill', 'scope']),
    run: trackerCommand('update_bill')
  },
  archive_bill: {
    description:
      'On explicit request, skip one month, stop from a month, or archive the entire tracker. No merchant cancellation or payment deletion.',
    parameters: schema(scope, ['bill', 'scope']),
    run: trackerCommand('archive_bill')
  },
  restore_bill: {
    description: 'Restore an archived tracker, unskip a month, or resume from a month.',
    parameters: schema(scope, ['bill', 'scope']),
    run: trackerCommand('restore_bill')
  }
};

export function recurringDetails(workbook, names, context = {}) {
  const options = { offset: 0, query: '', include_archived: false, ...context };
  const result = {};
  if (names.includes('track_transaction')) {
    const candidates = buildRecurringCandidates(workbook, {
      asOfDate: context.today,
      includeIgnored: options.include_archived
    }).filter((c) => !c.alreadyTracked && !c.existingRecurringItemId);
    result.recurring_candidates = page(candidates, options, (c) => ({
      name: chatLabel(c.name),
      amount: c.amount,
      currency: c.currency,
      frequency: c.suggestedFrequency,
      classification: c.classification,
      accountId: c.accountId,
      categoryId: c.categoryId,
      transactions: c.transactionCount,
      transactionIds: c.transactionIds.slice(-10)
    }));
  }
  if (
    !names.some((name) =>
      ['update_bill', 'archive_bill', 'restore_bill', 'pay_bill', 'reconcile_bill'].includes(name)
    )
  )
    return result;
  const month = context.month || context.today?.slice(0, 7);
  const list = page(
    workbook.recurringItems || [],
    { ...options, include_archived: options.include_archived || names.includes('restore_bill') },
    (t) => t
  );
  result.trackers = list.items.map((t) => ({ id: t.id, name: chatLabel(t.name) }));
  result.omitted_trackers = Math.max(0, list.matched - options.offset - list.items.length);
  result.next_tracker_offset = list.next_offset;
  if (month) {
    result.tracker_month = month;
    result.tracker_details = list.items.map((t) => {
      const item = getRecurringItemForMonth(t, month);
      return {
        id: t.id,
        name: chatLabel(item.name),
        active: item.isActive !== false,
        archived: t.isActive === false,
        amount: item.amount,
        currency: item.currency,
        categoryId: item.categoryId,
        accountId: item.accountId,
        kind: item.kind,
        frequency: item.frequency,
        firstDueDate: item.anchorDate || item.dueDate,
        endDate: item.endDate,
        autoRenew: item.autoRenew
      };
    });
    if (names.includes('pay_bill') || names.includes('reconcile_bill')) {
      const rows = monthRows(workbook, month, context.today || month + '-01');
      result.occurrences = page(
        rows.map((row) => ({ ...row, id: row.recurringItemId })),
        options,
        (row) => ({
          bill: row.recurringItemId,
          name: chatLabel(row.name),
          occurrenceDate: row.dueDate,
          status: row.status,
          amount: row.nativeAmount,
          currency: row.nativeCurrency,
          remaining: row.status === 'Paid' ? 0 : row.paymentAmount,
          accountId: row.accountId,
          categoryId: row.categoryId,
          match: row.reconciliation.source,
          transactionId:
            row.transaction?.id ||
            (row.status === 'Partial' ? row.reconciliation.transaction?.id : undefined),
          candidateId: row.possibleTransaction?.id
        })
      );
    }
  }
  return result;
}
